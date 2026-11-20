// about:logins shows sec's logins read-only, so everything that would change them goes, along with
// the account and menu buttons that lead to Sync, import and export.
const HIDDEN = {
  document: ["fxaccounts-button", "menu-button"],
  "login-list": [".create-login-button-container"],
  "login-item": ["edit-button", "delete-button"],
}

const hide = element => element?.style.setProperty("display", "none", "important")

// login-list resolves a click to its item through the clicked element's shadow host, but a login item
// nests a list-item with a shadow root of its own. Clicks on the item's edge or icon land in there,
// resolve to the inner list-item without a guid, and select nothing. Those get passed on to the item.
function forwardStrayClicks(list) {
  list.shadowRoot.addEventListener("click", event => {
    const target = event.originalTarget
    if (target.localName == "login-list-item" || target.getRootNode().host?.localName == "login-list-item") return

    event.composedPath().find(element => element.localName == "login-list-item")?.click()
  })
}

export class BrowsersecAboutLoginsChild extends JSWindowActorChild {
  async handleEvent() {
    const document = this.document
    if (!document.documentURI.startsWith("about:logins")) return

    HIDDEN.document.forEach(selector => hide(document.querySelector(selector)))

    for (const [host, selectors] of Object.entries(HIDDEN)) {
      if (host == "document") continue

      await this.contentWindow.customElements.whenDefined(host)
      const root = document.querySelector(host)?.shadowRoot
      selectors.forEach(selector => hide(root?.querySelector(selector)))
    }

    const list = document.querySelector("login-list")
    if (list?.shadowRoot) forwardStrayClicks(list)
  }
}
