import { maskSensitiveConfig, secretMask } from "./secret-mask.js"

// Terminal colors, cursor moves and OSC links have no place in a plain-text log.
const terminal =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: match the escape sequences themselves
  /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b\]|\x9d)[^\x07\x1b]*(?:\x07|\x1b\\|$)/g
const sensitiveFlag =
  /(--(?:password|passwd|token|api[_-]?key|secret|access[_-]?token|auth[_-]?token)(?:[ \t]+|=))(?:"(?:\\.|[^"\\])*"|'[^']*'|(?:\\.|[^\s\\])+)/gi

export function providerText(value = "") {
  const text = value
    .replace(terminal, "")
    .replace(/(:\/\/)[^\s/?#]+@/g, `$1${secretMask}@`)
    .replace(/(?![\r\n\t])[\p{Cc}\p{Bidi_Control}]/gu, "")
    .replace(sensitiveFlag, `$1"${secretMask}"`)
  return maskSensitiveConfig(text).masked
}
