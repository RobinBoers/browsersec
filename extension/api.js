"use strict"

const { LoginHelper } = ChromeUtils.importESModule("resource://gre/modules/LoginHelper.sys.mjs")
const { LoginManagerParent } = ChromeUtils.importESModule("resource://gre/modules/LoginManagerParent.sys.mjs")
const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs")
const { setTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs")

// Firefox starts without the shell's environment, the backend needs its PATH and GNUPGHOME.
const COMMAND = '. "${XDG_CONFIG_HOME:-$HOME/.config}/env" >&2; exec browsersec'

// Long enough to type a passphrase into pinentry.
const TIMEOUT = 60_000

const LOG = PathUtils.join(
  Services.env.get("XDG_STATE_HOME") || PathUtils.join(Services.dirsvc.get("Home", Ci.nsIFile).path, ".local", "state"),
  "browsersec.log"
)

let logged = Promise.resolve()

function log(message) {
  const line = `${new Date().toTimeString().slice(0, 8)} ${message}\n`
  logged = logged.then(() => IOUtils.writeUTF8(LOG, line, { mode: 'appendOrCreate' })).catch(e => dump(`browsersec: ${e}\n`))
}

class Backend {
  #process = null
  #pending = new Map()
  #id = 0

  #start() {
    const started = Subprocess.call({
      command: "/bin/sh",
      arguments: ["-c", COMMAND],
      environmentAppend: true,
      stderr: 'pipe',
    }).then(process => {
      log(`backend started, pid ${process.pid}`)

      this.#read(process.stdout, line => this.#receive(line)).catch(() => {}).finally(() => {
        log(`backend ${process.pid} stopped`)
        if (this.#process == started) this.#process = null
        for (const resolve of this.#pending.values()) resolve(null)
        this.#pending.clear()
      })
      this.#read(process.stderr, line => log(`backend: ${line}`)).catch(() => {})

      return process
    })

    started.catch(() => {
      if (this.#process == started) this.#process = null
    })

    return started
  }

  async #read(pipe, onLine) {
    let buffer = ""
    let chunk

    while ((chunk = await pipe.readString())) {
      const lines = (buffer + chunk).split("\n")
      buffer = lines.pop()
      lines.filter(Boolean).forEach(onLine)
    }
  }

  #receive(line) {
    let message

    try {
      message = JSON.parse(line)
    } catch {
      log(`backend: unexpected output, ${line.length} characters`)
      return
    }

    const { id, ...response } = message
    this.#pending.get(id)?.(response)
    this.#pending.delete(id)
  }

  // Resolves to null instead of throwing, a broken backend must not break Firefox's own logins.
  async request(message) {
    const id = ++this.#id

    try {
      this.#process ??= this.#start()
      const process = await this.#process

      const response = new Promise(resolve => {
        this.#pending.set(id, resolve)
        setTimeout(() => {
          if (this.#pending.delete(id)) resolve(null)
        }, TIMEOUT)
      })

      await process.stdin.write(JSON.stringify({ id, ...message }) + "\n")
      return await response
    } catch (e) {
      this.#pending.delete(id)
      log(`backend: ${e}`)
      return null
    }
  }

  stop() {
    this.#process?.then(process => process.kill())
    this.#process = null
  }
}

const backend = new Backend()

async function request(message) {
  const response = await backend.request(message)
  if (response?.error) log(`${message.type}: ${response.error}`)
  return response?.error ? null : response
}

const RESOURCE = "browsersec"
const ACTOR = "BrowsersecFill"
const ABOUT_LOGINS_ACTOR = "BrowsersecAboutLogins"

// The dropdown's footer and per-row edit button lead into Firefox's own password management.
const FOOTER_PREF = "signon.showAutoCompleteFooter"

const modules = {}
const originals = {}
let enabled = false
let panel = null
let storage = null

// Dropdown rows

async function patchWindow(window) {
  // Defined lazily, when the window first opens a dropdown.
  const row = await window.customElements.whenDefined("autocomplete-row-item")
  if (!enabled || row.prototype.browsersecOriginal) return

  const original = row.prototype.renderSecondaryActionButton
  row.prototype.browsersecOriginal = original
  row.prototype.renderSecondaryActionButton = function (...args) {
    return this.closest("richlistitem")?.getAttribute("originaltype") == "loginWithOrigin" ? "" : original.apply(this, args)
  }

  // The first dropdown renders in the same tick that defines the element, before this patch.
  for (const element of window.document.querySelectorAll("autocomplete-row-item")) element.requestUpdate()
}

function unpatchWindow(window) {
  const row = window.customElements.get("autocomplete-row-item")
  if (!row?.prototype.browsersecOriginal) return

  row.prototype.renderSecondaryActionButton = row.prototype.browsersecOriginal
  delete row.prototype.browsersecOriginal
  for (const element of window.document.querySelectorAll("autocomplete-row-item")) element.requestUpdate()
}

const windowObserver = {
  observe(window) {
    patchWindow(window)
  },
}

// The frame of the selected tab that has focus, or else the tab's page itself.
function focusedGlobal(window) {
  const browser = window.gBrowser.selectedBrowser
  const focused = Services.focus.focusedContentBrowsingContext
  const context = focused?.top == browser.browsingContext ? focused : browser.browsingContext
  return context.currentWindowGlobal
}

// When each login was last used this session, by the host of the page it was used on: the site in
// the address bar, not the frame it was filled into. Most recent last.
const used = new Map()

// How long after using a login the site's code field gets that login's code.
const CODE_WINDOW = 60_000

const siteOf = browser => modules.hostOf(browser?.currentURI?.spec ?? "")

function use(key, site) {
  if (!site) return
  const here = used.get(site) ?? new Map()
  here.delete(key)
  here.set(key, Date.now())
  used.set(site, here)
}

const lastUse = key => Math.max(0, ...[...used.values()].map(here => here.get(key) ?? 0))

const recentlyUsed = site => [...(used.get(site)?.keys() ?? [])].reverse()

// The code for a code field: from the login used on the site last, or else the site's only login with
// a code. With several and none used, it's anyone's guess, so nothing is filled.
async function codeFor(origin) {
  const host = modules.hostOf(origin)
  const entries = (await request({ type: 'list' }))?.entries ?? []
  const candidates = entries.filter(entry => entry.totp && modules.matches(entry, host))
  const fresh = candidates
    .filter(entry => Date.now() - lastUse(entry.key) < CODE_WINDOW)
    .sort((a, b) => lastUse(b.key) - lastUse(a.key))

  const entry = fresh[0] ?? (candidates.length == 1 ? candidates[0] : null)
  if (!entry) {
    if (candidates.length) log(`code: ${candidates.length} logins with a code for ${host}, none used recently`)
    return null
  }

  return (await request({ type: 'code', key: entry.key }))?.code ?? null
}

// Whether Firefox itself would offer the entry on an origin: the same site, on any subdomain.
const offeredOn = (entry, origin) =>
  modules.originsOf(entry).some(login =>
    LoginHelper.isOriginMatching(login, origin, { schemeUpgrades: LoginHelper.schemeUpgrades, acceptDifferentSubdomains: true })
  )

// The toolbar menu fills any entry anywhere, unlike Firefox's own menus, so filling one where Firefox
// wouldn't offer it is confirmed first. That covers phishing sites and frames of other sites embedded
// in the page.
async function confirmFill(browser, entry, origin) {
  if (offeredOn(entry, origin)) return true

  const prompt = Services.prompt
  const result = await prompt.asyncConfirmEx(
    browser.browsingContext,
    prompt.MODAL_TYPE_TAB,
    "Fill on another site?",
    `${entry.hosts.join(", ") || entry.entry} is not ${origin}.`,
    prompt.BUTTON_POS_0 * prompt.BUTTON_TITLE_IS_STRING + prompt.BUTTON_POS_1 * prompt.BUTTON_TITLE_CANCEL + prompt.BUTTON_POS_1_DEFAULT,
    "Fill anyway",
    null,
    null,
    null,
    false
  )
  return result.get("buttonNumClicked") == 0
}

// Filling from the toolbar menu, into the field our actor picks: a one-time code when that's what
// the page asks for, or else the login, through Firefox's own form filling.
async function fill(window, entry) {
  const browser = window.gBrowser.selectedBrowser
  const global = focusedGlobal(window)
  const target = await global.getActor(ACTOR).sendQuery("target")
  const formOrigin = LoginHelper.getLoginOrigin(global.documentURI.spec)
  const code = target.code && entry.totp

  if (!code && !target.login) {
    log(`fill: no field to fill on ${global.documentURI.spec}`)
    return
  }

  if (!(await confirmFill(browser, entry, formOrigin))) return
  use(entry.key, siteOf(browser))

  if (code) {
    const response = await request({ type: 'code', key: entry.key })
    if (response) await global.getActor(ACTOR).sendQuery("fill-code", { code: response.code })
    return
  }

  const response = await request({ type: 'secret', key: entry.key })
  if (!response) return

  global.getActor("LoginManager").fillForm({
    browser,
    loginFormOrigin: formOrigin,
    login: modules.toLogin(response.login, formOrigin),
    inputElementIdentifier: target.login,
  })
}

async function enable(extension) {
  if (enabled) return
  enabled = true

  // Through moz-extension, content processes can't read the extension's files directly from disk.
  Services.io.getProtocolHandler("resource").QueryInterface(Ci.nsIResProtocolHandler).setSubstitution(RESOURCE, extension.baseURI)

  const { SecStorage, toLogin, originsOf, hostOf, matches, keyForGuid } = ChromeUtils.importESModule(`resource://${RESOURCE}/Storage.sys.mjs`)
  const { Panel } = ChromeUtils.importESModule(`resource://${RESOURCE}/Panel.sys.mjs`)
  const { BrowsersecFillParent } = ChromeUtils.importESModule(`resource://${RESOURCE}/FillParent.sys.mjs`)
  const { BrowsersecAboutLoginsParent } = ChromeUtils.importESModule(`resource://${RESOURCE}/AboutLoginsParent.sys.mjs`)
  Object.assign(modules, { toLogin, originsOf, hostOf, matches, BrowsersecFillParent, BrowsersecAboutLoginsParent })

  // sec takes the place of Firefox's own storage, which comes back when browsersec stops.
  const manager = Services.logins.wrappedJSObject
  await manager.initializationPromise
  storage = new SecStorage(request, log, manager._storage)
  originals.storage = manager._storage
  originals.savingEnabled = manager.getLoginSavingEnabled
  manager._storage = storage
  // Only for websites, Firefox's internal logins like Sync's credentials still get saved.
  manager.getLoginSavingEnabled = origin => origin.startsWith("chrome://") && originals.savingEnabled.call(manager, origin)
  storage.load()

  const defaults = Services.prefs.getDefaultBranch("")
  originals.footer = defaults.getBoolPref(FOOTER_PREF, true)
  defaults.setBoolPref(FOOTER_PREF, false)

  for (const window of Services.wm.getEnumerator("navigator:browser")) patchWindow(window)
  Services.obs.addObserver(windowObserver, "browser-delayed-startup-finished")

  // Picking a login from the dropdown is the only sign of which login gets used, Firefox's own
  // record of use only comes on saving, which is off.
  originals.entrySelected = LoginManagerParent.prototype.onAutoCompleteEntrySelected
  LoginManagerParent.prototype.onAutoCompleteEntrySelected = function (message, data, ...rest) {
    const key = message == "PasswordManager:OnFieldAutoComplete" && keyForGuid(data?.guid)
    if (key) use(key, siteOf(this.browsingContext.top.embedderElement))
    return originals.entrySelected.call(this, message, data, ...rest)
  }

  BrowsersecFillParent.codeFor = codeFor
  ChromeUtils.registerWindowActor(ACTOR, {
    parent: { esModuleURI: `resource://${RESOURCE}/FillParent.sys.mjs` },
    child: {
      esModuleURI: `resource://${RESOURCE}/FillChild.sys.mjs`,
      events: { focusin: {} },
    },
    allFrames: true,
    // The parent takes nothing from the page but a field reference, handed straight back to Firefox's
    // own fill, and requests for a code, answered for the site of the page's principal only.
    safeForUntrustedWebProcess: true,
  })

  BrowsersecAboutLoginsParent.sync = () => storage.sync()
  ChromeUtils.registerWindowActor(ABOUT_LOGINS_ACTOR, {
    parent: { esModuleURI: `resource://${RESOURCE}/AboutLoginsParent.sys.mjs` },
    child: {
      esModuleURI: `resource://${RESOURCE}/AboutLoginsChild.sys.mjs`,
      events: { DOMContentLoaded: {} },
    },
    remoteTypes: ["privilegedabout"],
  })

  panel = new Panel({
    list: () => request({ type: 'list' }).then(response => response?.entries),
    recent: recentlyUsed,
    copy: (window, key, field) => {
      use(key, siteOf(window.gBrowser.selectedBrowser))
      return request({ type: 'copy', key, field })
    },
    fill,
    sync: () => storage.sync(),
  })
  panel.create()
}

function disable() {
  if (!enabled) return
  enabled = false

  panel?.destroy()
  panel = null
  ChromeUtils.unregisterWindowActor(ACTOR)
  if (modules.BrowsersecFillParent) modules.BrowsersecFillParent.codeFor = null
  if (originals.entrySelected) LoginManagerParent.prototype.onAutoCompleteEntrySelected = originals.entrySelected
  ChromeUtils.unregisterWindowActor(ABOUT_LOGINS_ACTOR)
  if (modules.BrowsersecAboutLoginsParent) modules.BrowsersecAboutLoginsParent.sync = null

  Services.obs.removeObserver(windowObserver, "browser-delayed-startup-finished")
  for (const window of Services.wm.getEnumerator("navigator:browser")) unpatchWindow(window)
  Services.prefs.getDefaultBranch("").setBoolPref(FOOTER_PREF, originals.footer)

  storage?.stop()
  storage = null

  const manager = Services.logins.wrappedJSObject
  if (originals.storage) manager._storage = originals.storage
  if (originals.savingEnabled) manager.getLoginSavingEnabled = originals.savingEnabled

  Services.io.getProtocolHandler("resource").QueryInterface(Ci.nsIResProtocolHandler).setSubstitution(RESOURCE, null)
  for (const key of Object.keys(originals)) delete originals[key]
}

this.browsersec = class extends ExtensionAPI {
  getAPI(context) {
    return {
      browsersec: {
        async enable() {
          await enable(context.extension)
        },
      },
    }
  }

  onShutdown() {
    disable()
    backend.stop()
  }
}
