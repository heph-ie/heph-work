export { escapePromptTags } from "@core/acp-runtime"

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8")
}

export function truncateUtf8(text: string, maxBytes: number): string {
  if (!(maxBytes > 0)) return ""
  if (utf8ByteLength(text) <= maxBytes) return text
  const bytes = Buffer.from(text)
  let end = Math.floor(maxBytes)
  while ((bytes[end] & 0xc0) === 0x80) end--
  return bytes.toString("utf8", 0, end)
}

const priority = {
  authority: 0,
  request: 0,
  contract: 1,
  steering: 1,
  handoff: 2,
  history: 3,
}
export interface PromptSegment {
  kind: keyof typeof priority
  text: string
  onAdmitted?: () => void
}

export const PROMPT_BYTE_CAP = 196608
export const HISTORY_BYTE_CAP = 48000

// Admit complete segments in priority order, then restore presentation order.
// Never cut a closing fence or silently truncate a human instruction.
export function planPromptSegments(
  segments: PromptSegment[],
  totalByteBudget: number,
): string {
  const accepted = new Set<PromptSegment>()
  let remaining = totalByteBudget
  for (const segment of segments.toSorted(
    (a, b) => priority[a.kind] - priority[b.kind],
  )) {
    if (!segment.text) continue
    const cost = utf8ByteLength(segment.text) + (accepted.size ? 2 : 0)
    if (cost > remaining) {
      if (priority[segment.kind] <= 1)
        throw new RangeError("Required prompt exceeds byte budget")
      continue
    }
    segment.onAdmitted?.()
    accepted.add(segment)
    remaining -= cost
  }
  return segments
    .filter((s) => accepted.has(s))
    .map((s) => s.text)
    .join("\n\n")
}
