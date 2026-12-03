const { LoginHelper } = ChromeUtils.importESModule("resource://gre/modules/LoginHelper.sys.mjs")
const { setInterval, clearInterval } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs")

// How long the logins in memory are trusted before asking sec whether its stores moved.
const RECHECK_TIME = 3_000

const SYNC_INTERVAL = 60_000

const readOnly = () => {
  throw new Components.Exception("browsersec is read-only", Cr.NS_ERROR_NOT_IMPLEMENTED)
}

const guids = new Map()

// Derived from the entry's path, so a login keeps its guid across restarts.
function guidFor(key) {
  if (!guids.has(key)) {
    const hash = Cc["@mozilla.org/security/hash;1"].createInstance(Ci.nsICryptoHash)
    const bytes = new TextEncoder().encode(key)
    hash.init(hash.SHA256)
    hash.update(bytes, bytes.length)
    const hex = [...hash.finish(false)].map(c => c.charCodeAt(0).toString(16).padStart(2, "0")).join("")
    guids.set(key, `{${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}}`)
  }

  return guids.get(key)
}

export const keyForGuid = guid => [...guids].find(([, g]) => g == guid)?.[0] ?? null

export function hostOf(origin) {
  try {
    return Services.io.newURI(origin).host.replace(/^www\./, "")
  } catch {
    return ""
  }
}

// Firefox keeps logins of its own in the same storage, like the Firefox Accounts credentials Sync runs
// on. Those stay in Firefox's own storage.
const internal = origin => typeof origin == "string" && origin.startsWith("chrome://")

export const matches = (credential, host) => !!host && credential.hosts.some(h => h == host || host.endsWith(`.${h}`))

// A credential from the backend as Firefox's login, for an origin and, for HTTP auth, a realm.
export const toLogin = (credential, origin = credential.origin, httpRealm = null) =>
  LoginHelper.vanillaObjectToLogin({
    origin,
    formActionOrigin: httpRealm == null ? "" : null,
    httpRealm,
    username: credential.username,
    password: credential.password,
    usernameField: "",
    passwordField: "",
    guid: guidFor(credential.key),
    timeCreated: credential.time,
    timeLastUsed: credential.time,
    timePasswordChanged: credential.time,
    timesUsed: 1,
  })

// Firefox's login storage, backed by sec and read-only. Everything is decrypted once and kept in
// memory, following sec's stores by their git history.
export class SecStorage {
  #request
  #log
  #native
  #credentials = new Map()
  #version = null
  #loading = null
  #loaded = false
  #checked = 0
  #syncing = null
  #timer

  // request(message) resolves to the backend's response, or null when it failed. native is the
  // storage Firefox had, for its internal logins.
  constructor(request, log, native) {
    this.#request = request
    this.#log = log
    this.#native = native
    this.#timer = setInterval(() => this.sync(), SYNC_INTERVAL)
  }

  stop() {
    clearInterval(this.#timer)
  }

  get backendName() {
    return "sec"
  }

  get uiBusy() {
    return false
  }

  get isLoggedIn() {
    return true
  }

  load() {
    this.#loading ??= this.#reload().finally(() => {
      this.#loading = null
    })
    return this.#loading
  }

  async #reload() {
    const start = Date.now()
    const response = await this.#request({ type: 'all' })
    if (!response) return

    const before = [...this.#credentials.values()]
    this.#credentials = new Map(response.logins.filter(c => c.origin).map(c => [c.key, c]))
    this.#version = response.version
    this.#checked = Date.now()
    this.#loaded = true

    this.#log(`loaded ${this.#credentials.size} logins in ${Date.now() - start}ms`)

    if (before.length) {
      LoginHelper.notifyStorageChanged("removeAllLogins", before.map(c => toLogin(c)))
      for (const credential of this.#credentials.values()) LoginHelper.notifyStorageChanged("addLogin", toLogin(credential))
    }
  }

  sync() {
    if (!this.#loaded) return this.load()

    this.#syncing ??= this.#applyChanges().finally(() => {
      this.#syncing = null
    })
    return this.#syncing
  }

  async #applyChanges() {
    const response = await this.#request({ type: 'changes', since: this.#version })
    this.#checked = Date.now()
    if (!response) return

    if (response.full) {
      await this.#reload()
      return
    }

    for (const key of response.removed) {
      const old = this.#credentials.get(key)
      if (!old) continue
      this.#credentials.delete(key)
      LoginHelper.notifyStorageChanged("removeLogin", toLogin(old))
    }

    for (const credential of response.logins) {
      const old = this.#credentials.get(credential.key)
      this.#credentials.set(credential.key, credential)
      LoginHelper.notifyStorageChanged(old ? "modifyLogin" : "addLogin", old ? [toLogin(old), toLogin(credential)] : toLogin(credential))
    }

    this.#version = response.version
    if (response.removed.length || response.logins.length) {
      this.#log(`${response.logins.length} logins changed, ${response.removed.length} removed`)
    }
  }

  // The logins in memory. Waits for the first load if it hasn't happened yet, changes after that come in
  // the background.
  async #current() {
    if (!this.#loaded) await this.load()
    if (Date.now() - this.#checked >= RECHECK_TIME) this.sync()
    return [...this.#credentials.values()]
  }

  // Until everything is decrypted, a page asks the backend for its own logins only, so autofill never
  // waits on the first load.
  async #forOrigin(origin) {
    if (this.#loaded) return (await this.#current()).filter(c => matches(c, hostOf(origin)))

    this.load()
    const response = await this.#request({ type: 'logins', origin })
    return response?.logins ?? []
  }

  async searchLoginsAsync(matchData, ...rest) {
    if (internal(matchData.origin)) return this.#native.searchLoginsAsync(matchData, ...rest)

    if (matchData.guid) {
      const found = (await this.#current()).filter(c => guidFor(c.key) == matchData.guid).map(c => toLogin(c))
      return found.length ? found : this.#native.searchLoginsAsync(matchData, ...rest)
    }

    if (!matchData.origin) return (await this.#current()).map(c => toLogin(c))

    const realm = typeof matchData.httpRealm == "string" ? matchData.httpRealm : null
    return (await this.#forOrigin(matchData.origin)).map(c => toLogin(c, matchData.origin, realm))
  }

  async getAllLogins() {
    return (await this.#current()).map(c => toLogin(c))
  }

  async countLoginsAsync(origin, ...rest) {
    if (internal(origin)) return this.#native.countLoginsAsync(origin, ...rest)

    const credentials = await this.#current()
    return origin ? credentials.filter(c => matches(c, hostOf(origin))).length : credentials.length
  }

  // Firefox records which logins get used, sec doesn't keep track of that.
  async recordPasswordUseAsync(login, ...rest) {
    if (internal(login.origin)) return this.#native.recordPasswordUseAsync(login, ...rest)
  }

  async addLoginsAsync(logins, ...rest) {
    if (!logins.every(login => internal(login.origin))) readOnly()
    return this.#native.addLoginsAsync(logins, ...rest)
  }

  async removeLoginAsync(login, ...rest) {
    if (!internal(login.origin)) readOnly()
    return this.#native.removeLoginAsync(login, ...rest)
  }

  async modifyLoginAsync(oldLogin, ...rest) {
    if (!internal(oldLogin.origin)) readOnly()
    return this.#native.modifyLoginAsync(oldLogin, ...rest)
  }

  removeAllLoginsAsync = readOnly
  removeAllUserFacingLoginsAsync = readOnly

  // Sync's bookkeeping stays with Firefox's own storage.
  getSyncID(...args) {
    return this.#native.getSyncID(...args)
  }

  setSyncID(...args) {
    return this.#native.setSyncID(...args)
  }

  getLastSync(...args) {
    return this.#native.getLastSync(...args)
  }

  setLastSync(...args) {
    return this.#native.setLastSync(...args)
  }

  resetSyncCounter(...args) {
    return this.#native.resetSyncCounter(...args)
  }

  loginIsDeletedAsync(...args) {
    return this.#native.loginIsDeletedAsync(...args)
  }

  // Breach alerts have nothing to work with here.

  async addPotentiallyVulnerablePassword() {}

  async isPotentiallyVulnerablePassword() {
    return false
  }

  async arePotentiallyVulnerablePasswords() {
    return []
  }

  async clearAllPotentiallyVulnerablePasswords() {}

  async recordBreachAlertDismissal() {}

  async getBreachAlertDismissalsByLoginGUID() {
    return {}
  }

  async reencryptAllLogins() {}

  testSaveForReplace() {}

  QueryInterface = ChromeUtils.generateQI([])
}
