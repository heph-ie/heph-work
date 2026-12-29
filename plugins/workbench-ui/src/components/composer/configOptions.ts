interface AcpConfigOptionValue {
  value: string
  name?: string
  description?: string | null
}

interface AcpConfigOptionGroup {
  group?: string
  options?: AcpConfigOptionValue[]
}

export interface AcpConfigOption {
  id: string
  name?: string
  category?: string | null
  currentValue?: string
  options?: Array<AcpConfigOptionValue | AcpConfigOptionGroup>
}

export function flattenConfigOptions(
  raw: AcpConfigOption["options"],
): Array<{ value: string; label: string }> {
  if (!Array.isArray(raw)) return []
  const result: Array<{ value: string; label: string }> = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const options =
      "options" in item && Array.isArray(item.options) ? item.options : [item]
    for (const option of options) {
      if (
        !option ||
        typeof option !== "object" ||
        !("value" in option) ||
        typeof option.value !== "string"
      )
        continue
      const name = typeof option.name === "string" && option.name.trim()
      result.push({ value: option.value, label: name || option.value })
    }
  }
  return result
}
