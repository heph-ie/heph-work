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

/**
 * Detects the initial locale from `navigator.language`; Chinese-language
 * browsers get `zh-CN`, everything else `en` (v1 bilingual contract).
 */
export function detectLocale(): Locale {
  if (typeof navigator === "undefined") {
    return "en"
  }
  return navigator.language.toLowerCase().startsWith("zh") ? "zh-CN" : "en"
}
