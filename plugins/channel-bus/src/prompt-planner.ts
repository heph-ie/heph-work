export { escapePromptTags } from "@core/acp-runtime"

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8")
}

export { utf8Prefix as truncateUtf8 } from "@heph/node-kit/utf8"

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
  historyMaxSequence?: number
  handoffId?: string
}

export interface PromptReceipt {
  admittedSegments: PromptSegment[]
  omittedSegments: PromptSegment[]
  admittedHistoryMaxSequence: number
  admittedHandoffIds: string[]
  bytes: number
}

export const PROMPT_BYTE_CAP = 196608
export const HISTORY_BYTE_CAP = 48000

// Admit complete segments in priority order, then restore presentation order.
// Never cut a closing fence or silently truncate a human instruction.
export function planPromptSegments(
  segments: PromptSegment[],
  totalByteBudget: number,
): { text: string; receipt: PromptReceipt } {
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
    accepted.add(segment)
    remaining -= cost
  }
  const admittedSegments = segments.filter((s) => accepted.has(s))
  return {
    text: admittedSegments.map((s) => s.text).join("\n\n"),
    receipt: {
      admittedSegments,
      omittedSegments: segments.filter((s) => s.text && !accepted.has(s)),
      admittedHistoryMaxSequence: admittedSegments.reduce(
        (max, s) => Math.max(max, s.historyMaxSequence ?? 0),
        0,
      ),
      admittedHandoffIds: admittedSegments.flatMap((s) =>
        s.handoffId ? [s.handoffId] : [],
      ),
      bytes: totalByteBudget - remaining,
    },
  }
}
