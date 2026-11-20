const { ContentDOMReference } = ChromeUtils.importESModule("resource://gre/modules/ContentDOMReference.sys.mjs")

const FILLABLE = ["text", "email", "tel", "number", "password"]

// How sites name the field for a one-time code when they don't use autocomplete="one-time-code".
const CODE_HINT = /one.?time|otp|totp|2fa|mfa|two.?factor|verification|security.?code|auth.*code|\bcode\b/i

const fillable = element =>
  element?.localName == "input" &&
  FILLABLE.includes(element.type) &&
  !element.disabled &&
  !element.readOnly &&
  element.checkVisibility()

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

  const inputs = [...document.querySelectorAll("input")].filter(fillable)
  const describe = input => [input.name, input.id, input.placeholder, input.getAttribute("aria-label")].join(" ")

  return inputs.find(input => input.autocomplete == "one-time-code") ?? inputs.find(input => CODE_HINT.test(describe(input))) ?? null
}

// Fills like typing, so pages see the input events they listen for. Codes split over a box
// per digit are spread over the boxes from the first one on.
function fillCode(document, code) {
  const first = codeTarget(document)
  if (!first) return false

  if (first.maxLength == 1) {
    const inputs = [...(first.form ?? document).querySelectorAll("input")].filter(fillable)
    const start = inputs.indexOf(first)
    ;[...code].forEach((digit, i) => inputs[start + i]?.setUserInput(digit))
  } else {
    first.setUserInput(code)
  }

  return true
}

export class BrowsersecFillChild extends JSWindowActorChild {
  receiveMessage(message) {
    switch (message.name) {
      case "target": {
        const element = loginTarget(this.document)
        return element ? ContentDOMReference.get(element) : null
      }
      case "fill-code":
        return fillCode(this.document, message.data.code)
    }

    return null
  }
}
