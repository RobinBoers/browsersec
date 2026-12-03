export class BrowsersecAboutLoginsParent extends JSWindowActorParent {
  // Set by the extension: sync() checks sec's stores now.
  static sync = null

  receiveMessage(message) {
    if (message.name == "sync") return BrowsersecAboutLoginsParent.sync?.()
    return null
  }
}
