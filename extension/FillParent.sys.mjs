export class BrowsersecFillParent extends JSWindowActorParent {
  // Set by the extension: codeFor(origin) resolves to the one-time code to fill on that origin, or null.
  static codeFor = null

  // Which site asks is taken from the page's principal, never from the message, so a page only ever
  // gets the codes of its own site's logins.
  receiveMessage(message) {
    if (message.name != "code") return null

    const principal = this.manager.documentPrincipal
    if (!principal.isContentPrincipal || !BrowsersecFillParent.codeFor) return null

    return BrowsersecFillParent.codeFor(principal.originNoSuffix)
  }
}
