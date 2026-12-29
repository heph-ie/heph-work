export function boundToolResultJson(text: string, maxBytes: number): string {
  const originalBytes = Buffer.byteLength(text, "utf8")
  if (originalBytes <= maxBytes) return text

  // A UTF-8 byte cap bounds UTF-16 code-unit length (each UTF-16 unit
  // encodes to at least 1 UTF-8 byte), avoiding huge allocations.
  let candidate = text.slice(0, maxBytes)
  const lastUnit = candidate.charCodeAt(candidate.length - 1)
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    candidate = candidate.slice(0, -1)
  }
  const codePoints = Array.from(candidate)
  const wrap = (count: number): string =>
    JSON.stringify({
      truncated: true,
      originalBytes,
      preview: codePoints.slice(0, count).join(""),
    })

  if (Buffer.byteLength(wrap(0), "utf8") > maxBytes) {
    return wrap(0)
  }
  let lo = 0
  let hi = codePoints.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(wrap(mid), "utf8") <= maxBytes) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return wrap(lo)
}
