const { ContentDOMReference } = ChromeUtils.importESModule("resource://gre/modules/ContentDOMReference.sys.mjs")

const FILLABLE = ["text", "email", "tel", "number", "password"]

// How sites name the field for a one-time code when they don't use autocomplete="one-time-code".
const CODE_HINT = /one.?time|otp|totp|2fa|mfa|two.?factor|verification|security.?code|auth.*code/i
// A bare "code" is also a promo or postal code, so only counts on a field made for a few digits.
const BARE_CODE_HINT = /\bcode\b/i

const fillable = element =>
  element?.localName == "input" &&
  FILLABLE.includes(element.type) &&
  !element.disabled &&
  !element.readOnly &&
  element.checkVisibility()

const describe = input => [input.name, input.id, input.placeholder, input.getAttribute("aria-label")].join(" ")

const numeric = input =>
  input.inputMode == "numeric" || ["tel", "number"].includes(input.type) || (input.maxLength > 0 && input.maxLength <= 8)

const isCodeField = element =>
  fillable(element) &&
  (element.autocomplete == "one-time-code" ||
    CODE_HINT.test(describe(element)) ||
    (BARE_CODE_HINT.test(describe(element)) && numeric(element)))

// Finds the field to fill a login into: the focused one, or else the username field before
// the first password field, the way Firefox itself pairs them.
function loginTarget(document) {
  if (fillable(document.activeElement)) return document.activeElement

  const password = [...document.querySelectorAll("input[type=password]")].find(fillable)
  if (!password) return null

  const inputs = [...(password.form ?? document).querySelectorAll("input")].filter(fillable)
  const before = inputs.slice(0, inputs.indexOf(password))

  return before.findLast(input => input.type != "password") ?? password
}

function codeTarget(document) {
  if (fillable(document.activeElement)) return document.activeElement

  const inputs = [...document.querySelectorAll("input")].filter(isCodeField)
  return inputs.find(input => input.autocomplete == "one-time-code") ?? inputs[0] ?? null
}

// Fills like typing, so pages see the input events they listen for. Codes split over a box
// per digit are spread over the boxes from the first one on.
function fillCode(first, code) {
  if (first.maxLength == 1) {
    const inputs = [...(first.form ?? first.ownerDocument).querySelectorAll("input")].filter(fillable)
    const start = inputs.indexOf(first)
    ;[...code].forEach((digit, i) => inputs[start + i]?.setUserInput(digit))
  } else {
    first.setUserInput(code)
  }
}

export class BrowsersecFillChild extends JSWindowActorChild {
  #asked = new WeakSet()

  // A code field that gets focus is filled with the code of the login just used on the page's site,
  // the parent decides which one, if any.
  async handleEvent(event) {
    const input = event.originalTarget
    if (!isCodeField(input) || input.value || this.#asked.has(input)) return
    this.#asked.add(input)

    const code = await this.sendQuery("code")
    // Boxes per digit move focus along while being filled, those are filled by then.
    if (code && !input.value) fillCode(input, code)
  }

  receiveMessage(message) {
    switch (message.name) {
      case "target": {
        const login = loginTarget(this.document)
        return {
          code: isCodeField(this.document.activeElement) || (!login && !!codeTarget(this.document)),
          login: login ? ContentDOMReference.get(login) : null,
        }
      }
      case "fill-code": {
        const target = codeTarget(this.document)
        if (target) fillCode(target, message.data.code)
        return !!target
      }
    }

    return null
  }
}
