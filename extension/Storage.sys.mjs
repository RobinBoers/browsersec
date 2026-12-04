const { LoginHelper } = ChromeUtils.importESModule("resource://gre/modules/LoginHelper.sys.mjs")
const { setInterval, clearInterval } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs")

// How long the logins in memory are trusted before asking sec whether its stores moved.
const RECHECK_TIME = 3_000

const SYNC_INTERVAL = 60_000

const readOnly = () => {
  throw new Components.Exception("browsersec is read-only", Cr.NS_ERROR_NOT_IMPLEMENTED)
}

// Keys by guid, for the guids handed out.
const keys = new Map()

// Derived from the entry's path and the login's origin, so a login keeps its guid across restarts.
function guidFor(key, origin) {
  const hash = Cc["@mozilla.org/security/hash;1"].createInstance(Ci.nsICryptoHash)
  const bytes = new TextEncoder().encode(`${key}\n${origin}`)
  hash.init(hash.SHA256)
  hash.update(bytes, bytes.length)
  const hex = [...hash.finish(false)].map(c => c.charCodeAt(0).toString(16).padStart(2, "0")).join("")
  const guid = `{${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}}`
  keys.set(guid, key)
  return guid
}

export const keyForGuid = guid => keys.get(guid) ?? null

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

// The origins of a credential's urls, as Firefox writes them.
export const originsOf = credential => credential.origins.map(origin => LoginHelper.getLoginOrigin(origin)).filter(Boolean)

// A credential from the backend as Firefox's login, for one of its origins and, for HTTP auth, a realm.
export const toLogin = (credential, origin, httpRealm = null) =>
  LoginHelper.vanillaObjectToLogin({
    origin,
    formActionOrigin: httpRealm == null ? "" : null,
    httpRealm,
    username: credential.username,
    password: credential.password,
    usernameField: "",
    passwordField: "",
    guid: guidFor(credential.key, origin),
    timeCreated: credential.time,
    timeLastUsed: credential.time,
    timePasswordChanged: credential.time,
    timesUsed: 1,
  })

// A login for every origin of each credential.
const loginsOf = credentials => credentials.flatMap(c => originsOf(c).map(origin => toLogin(c, origin)))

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
    this.#credentials = new Map(response.logins.filter(c => originsOf(c).length).map(c => [c.key, c]))
    this.#version = response.version
    this.#checked = Date.now()
    this.#loaded = true

    this.#log(`loaded ${this.#credentials.size} logins in ${Date.now() - start}ms`)

    if (before.length) {
      LoginHelper.notifyStorageChanged("removeAllLogins", loginsOf(before))
      for (const login of loginsOf([...this.#credentials.values()])) LoginHelper.notifyStorageChanged("addLogin", login)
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
      for (const login of loginsOf([old])) LoginHelper.notifyStorageChanged("removeLogin", login)
    }

    // A changed entry may have other urls than before, so its logins are replaced rather than modified.
    for (const credential of response.logins) {
      const old = this.#credentials.get(credential.key)
      this.#credentials.set(credential.key, credential)
      for (const login of loginsOf(old ? [old] : [])) LoginHelper.notifyStorageChanged("removeLogin", login)
      for (const login of loginsOf([credential])) LoginHelper.notifyStorageChanged("addLogin", login)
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
  // waits on the first load. Those are matched by host, which the caller narrows down to the origin.
  async #forOrigin(origin) {
    if (this.#loaded) return this.#current()

    this.load()
    const response = await this.#request({ type: 'logins', origin })
    return response?.logins ?? []
  }

  async searchLoginsAsync(matchData, ...rest) {
    if (internal(matchData.origin)) return this.#native.searchLoginsAsync(matchData, ...rest)

    if (matchData.guid) {
      const found = loginsOf(await this.#current()).filter(login => login.guid == matchData.guid)
      return found.length ? found : this.#native.searchLoginsAsync(matchData, ...rest)
    }

    if (!matchData.origin) return loginsOf(await this.#current())

    // Matched like Firefox's own storage does, so its rules for subdomains and schemes hold: logins of
    // other subdomains are only offered, never filled by themselves, and https logins stay off http.
    // sec doesn't know realms, so a login answers for any realm of its origin.
    const { schemeUpgrades, acceptDifferentSubdomains, acceptRelatedRealms, relatedRealms } = matchData
    const options = { schemeUpgrades, acceptDifferentSubdomains, acceptRelatedRealms, relatedRealms }
    const realm = typeof matchData.httpRealm == "string" ? matchData.httpRealm : null
    return (await this.#forOrigin(matchData.origin)).flatMap(c =>
      originsOf(c)
        .filter(origin => LoginHelper.isOriginMatching(origin, matchData.origin, options))
        .map(origin => toLogin(c, origin, realm))
    )
  }

  async getAllLogins() {
    return loginsOf(await this.#current())
  }

  async countLoginsAsync(origin, ...rest) {
    if (internal(origin)) return this.#native.countLoginsAsync(origin, ...rest)

    const logins = loginsOf(await this.#current())
    return origin ? logins.filter(login => login.origin == origin).length : logins.length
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
