export type StreamBlock =
  | { kind: "prose"; speaker: string }
  | { kind: "work" }
  | { kind: "intervention" }

export function streamSpacing(previous: StreamBlock | null, next: StreamBlock) {
  if (!previous) return 0
  if (previous.kind === "intervention" || next.kind === "intervention")
    return 22
  if (previous.kind === "work" && next.kind === "work") return 2
  if (previous.kind === "work" || next.kind === "work") return 8
  if (previous.speaker === next.speaker) return 6
  return 22
}
