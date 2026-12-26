import { en } from "./en.js"
import { type Dictionary, zhCN } from "./zh-CN.js"

export type Locale = "zh-CN" | "en"

const DICTIONARIES: Record<Locale, Dictionary> = {
  "zh-CN": zhCN,
  en,
}

export type { Dictionary }

export function dictionaryFor(locale: Locale): Dictionary {
  return DICTIONARIES[locale] ?? DICTIONARIES.en
}

export const LOCALE_STORAGE_KEY = "heph.locale"

export function readStoredLocale(): Locale | null {
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    if (raw === "zh-CN" || raw === "en") {
      return raw
    }
  } catch {
    // Storage may be unavailable.
  }
  return null
}

/**
 * Resolves the initial locale: stored user preference first, then
 * `navigator.language` (Chinese browsers get `zh-CN`, everything else `en`).
 */
export function detectLocale(): Locale {
  const stored = readStoredLocale()
  if (stored !== null) {
    return stored
  }
  if (typeof navigator === "undefined") {
    return "en"
  }
  return navigator.language.toLowerCase().startsWith("zh") ? "zh-CN" : "en"
}
