export function utf8Prefix(text: string, maxBytes: number): string {
  const limit = Math.floor(maxBytes)
  if (!(limit > 0)) return ""
  if (Buffer.byteLength(text) <= limit) return text
  // Each code unit takes at least one byte. Include a lookahead unit
  // so the slice cannot split a surrogate pair within the budget.
  const bytes = Buffer.from(text.slice(0, limit + 1))
  let end = limit
  while ((bytes[end] & 0xc0) === 0x80) end--
  return bytes.toString("utf8", 0, end)
}

export function utf8Suffix(text: string, maxBytes: number): string {
  const limit = Math.floor(maxBytes)
  if (!(limit > 0)) return ""
  if (Buffer.byteLength(text) <= limit) return text
  const bytes = Buffer.from(text.slice(-limit - 1))
  let start = bytes.length - limit
  while ((bytes[start] & 0xc0) === 0x80) start++
  return bytes.toString("utf8", start)
}

/**
 * Bound serialized JSON including escaping and metadata.
 * If the empty envelope is too large, emit null for 4+ bytes,
 * 0 for 1–3 bytes, or an empty string when no token fits.
 */
export function boundSerializedJson(text: string, maxBytes: number): string {
  const originalBytes = Buffer.byteLength(text)
  if (originalBytes <= maxBytes) return text
  return boundUtf8Envelope(text, maxBytes, (preview) => ({
    truncated: true,
    originalBytes,
    preview,
  }))
}

/** Always wrap the fragment, even for a short final page. */
export function boundUtf8Envelope(
  text: string,
  maxBytes: number,
  envelope: (prefix: string) => unknown,
): string {
  const wrap = (preview: string) => JSON.stringify(envelope(preview))
  // A complete page may drop its continuation metadata. Only partial
  // envelopes need to grow monotonically with the preview.
  if (Buffer.byteLength(text) <= maxBytes) {
    const complete = wrap(text)
    if (Buffer.byteLength(complete) <= maxBytes) return complete
  }
  let best = wrap("")
  if (!(Buffer.byteLength(best) <= maxBytes)) {
    return maxBytes >= 4 ? "null" : maxBytes >= 1 ? "0" : ""
  }
  const points = Array.from(utf8Prefix(text, maxBytes))
  let lo = 0
  let hi = points.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    const candidate = wrap(points.slice(0, mid).join(""))
    if (Buffer.byteLength(candidate) <= maxBytes) {
      best = candidate
      lo = mid
    } else hi = mid - 1
  }
  return best
}
