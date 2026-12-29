export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

/** Keep whitespace intact for shell commands, raw tool output and IDs. */
export function firstNonBlank(...values: unknown[]) {
  return values.find(
    (value): value is string => typeof value === "string" && !!value.trim(),
  )
}

export function firstNonEmpty(...values: unknown[]) {
  return firstNonBlank(...values)?.trim()
}
