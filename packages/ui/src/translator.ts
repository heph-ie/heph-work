export function createTranslator(locale: string) {
  return (en: string, zh: string) => (locale === "zh-CN" ? zh : en)
}
