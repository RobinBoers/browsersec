import { matches } from "./Storage.sys.mjs"

const { CustomizableUI } = ChromeUtils.importESModule("moz-src:///browser/components/customizableui/CustomizableUI.sys.mjs")
const { LoginHelper } = ChromeUtils.importESModule("resource://gre/modules/LoginHelper.sys.mjs")

const WIDGET = "browsersec-button"
const MAIN = "browsersec-view"
const ICON = "chrome://browser/skin/login.svg"
const COPY_ICON = "chrome://global/skin/icons/edit-copy.svg"
const PASSWORD_ICON = "chrome://browser/skin/login.svg"
const CODE_ICON = "chrome://browser/skin/history.svg"

// Rendering every entry of a large store makes the panel sluggish, searching narrows it down anyway.
const LIMIT = 50

const RECENT_LIMIT = 3

const XHTML = "http://www.w3.org/1999/xhtml"

const nameOf = entry => entry.hosts[0] ?? entry.entry

function currentHost(window) {
  try {
    return window.gBrowser.currentURI.host.replace(/^www\./, "")
  } catch {
    return ""
  }
}

// Every word has to appear somewhere in the entry, in any order.
function search(entries, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  return entries.filter(entry => {
    const text = `${nameOf(entry)} ${entry.entry} ${entry.username} ${entry.store}`.toLowerCase()
    return words.every(word => text.includes(word))
  })
}

export class Panel {
  #actions
  #entries = []

  // actions: { list(), recent(host), copy(window, key, field), fill(window, entry), sync() }, recent(host)
  // gives the keys of the logins used on that host, most recent first.
  constructor(actions) {
    this.#actions = actions
  }

  create() {
    CustomizableUI.createWidget({
      id: WIDGET,
      type: 'view',
      viewId: MAIN,
      label: "sec",
      tooltiptext: "Search passwords",
      defaultArea: CustomizableUI.AREA_NAVBAR,
      onBeforeCreated: document => this.#addViews(document),
      onCreated: node => {
        node.style.listStyleImage = `url("${ICON}")`
      },
      onViewShowing: event => this.#showMain(event.target),
    })

    this.#actions.list().then(entries => {
      this.#entries = entries ?? this.#entries
    })
  }

  destroy() {
    CustomizableUI.destroyWidget(WIDGET)

    for (const window of CustomizableUI.windows) {
      window.document.getElementById(MAIN)?.remove()
    }
  }

  #addViews(document) {
    if (document.getElementById(MAIN)) return

    const main = document.createXULElement("panelview")
    main.id = MAIN

    const style = document.createElementNS(XHTML, "link")
    style.setAttribute("rel", "stylesheet")
    style.setAttribute("href", new URL("panel.css", import.meta.url).href)
    main.append(style)

    // Enough room around it for the focus ring.
    const header = document.createXULElement("hbox")
    header.className = "browsersec-header"

    const input = document.createElementNS(XHTML, "moz-input-search")
    input.setAttribute("placeholder", "Search passwords")
    input.addEventListener("input", () => this.#render(main))
    input.addEventListener("keydown", event => {
      if (event.key != "Enter") return
      event.preventDefault()
      main.querySelector(".panel-subview-body toolbarbutton")?.doCommand()
    })
    const sync = document.createElementNS(XHTML, "moz-button")
    sync.setAttribute("type", "icon ghost")
    sync.setAttribute("iconsrc", "chrome://global/skin/icons/reload.svg")
    sync.setAttribute("title", "Reload passwords")
    sync.addEventListener("click", async () => {
      sync.disabled = true
      await this.#actions.sync()
      this.#entries = (await this.#actions.list()) ?? this.#entries
      main.entries = this.#entries
      this.#render(main)
      sync.disabled = false
    })

    header.append(input, sync)

    const list = document.createXULElement("vbox")
    list.className = "panel-subview-body"
    // Scrolls instead of growing to the height of the screen.
    list.style.maxHeight = "32em"

    // Outside the list, so it stays put while the list scrolls.
    const footer = document.createXULElement("vbox")
    footer.className = "browsersec-footer"
    const manage = document.createXULElement("toolbarbutton")
    manage.className = "subviewbutton"
    manage.setAttribute("label", "Manage passwords")
    manage.addEventListener("command", () => {
      main.closest("panel").hidePopup()
      LoginHelper.openPasswordManager(document.defaultView, { filterString: input.value ?? "" })
    })
    footer.append(manage)

    main.append(header, list, document.createXULElement("toolbarseparator"), footer)

    document.getElementById("appMenu-viewCache").append(main)
  }

  async #showMain(view) {
    const input = view.querySelector("moz-input-search")
    input.value = ""
    view.entries = this.#entries
    this.#render(view)
    input.focus()

    this.#entries = (await this.#actions.list()) ?? this.#entries
    view.entries = this.#entries
    this.#render(view)
  }

  #render(view) {
    const document = view.ownerDocument
    const host = currentHost(document.defaultView)
    const query = view.querySelector("moz-input-search").value ?? ""
    const list = view.querySelector(".panel-subview-body")

    const found = search(view.entries ?? [], query)
    const recent = this.#actions
      .recent(host)
      .map(key => found.find(entry => entry.key == key))
      .filter(Boolean)
      .slice(0, RECENT_LIMIT)
    const others = found.filter(entry => !recent.includes(entry))
    const here = others.filter(entry => matches(entry, host))
    const rest = others.filter(entry => !here.includes(entry)).sort((a, b) => nameOf(a).localeCompare(nameOf(b)))

    const copy = (entry, field, icon, label) => {
      const element = document.createXULElement("toolbarbutton")
      element.className = "subviewbutton subviewbutton-iconic browsersec-copy"
      element.setAttribute("image", icon)
      element.setAttribute("tooltiptext", label)
      element.addEventListener("command", () => {
        view.closest("panel").hidePopup()
        this.#actions.copy(document.defaultView, entry.key, field)
      })
      return element
    }

    const row = entry => {
      const item = document.createXULElement("toolbaritem")
      item.className = "toolbaritem-combined-buttons browsersec-row"

      const element = document.createXULElement("toolbarbutton")
      element.className = "subviewbutton subviewbutton-iconic browsersec-entry"
      element.setAttribute("flex", "1")
      element.addEventListener("command", () => {
        view.closest("panel").hidePopup()
        this.#actions.fill(document.defaultView, entry)
      })

      const icon = document.createXULElement("image")
      icon.className = "toolbarbutton-icon"
      if (entry.hosts.length) icon.setAttribute("src", `page-icon:https://${entry.hosts[0]}`)

      const labels = document.createXULElement("vbox")
      labels.className = "browsersec-labels"
      const name = document.createXULElement("label")
      name.className = "browsersec-name"
      name.setAttribute("crop", "end")
      name.setAttribute("value", nameOf(entry))
      labels.append(name)

      if (entry.username) {
        const username = document.createXULElement("label")
        username.className = "browsersec-username"
        username.setAttribute("crop", "end")
        username.setAttribute("value", entry.username)
        labels.append(username)
      }

      element.append(icon, labels)

      item.append(element)
      if (entry.username) item.append(copy(entry, 'user', COPY_ICON, "Copy username"))
      item.append(copy(entry, 'pass', PASSWORD_ICON, "Copy password"))
      if (entry.totp) item.append(copy(entry, 'totp', CODE_ICON, "Copy one-time code"))
      return item
    }

    let room = LIMIT
    const children = [recent, here, rest]
      .map(section => {
        const shown = section.slice(0, room)
        room -= shown.length
        return shown
      })
      .filter(shown => shown.length)
      .flatMap((shown, i) => [...(i ? [document.createXULElement("toolbarseparator")] : []), ...shown.map(row)])

    list.replaceChildren(...children)
  }
}
