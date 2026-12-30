export function formatCompactCount(
  value: number,
  precision: "compact" | "fixed" = "compact",
): string {
  if (value < 1_000) return String(value)
  const millions = value >= 1_000_000
  const scaled = value / (millions ? 1_000_000 : 1_000)
  const count =
    precision === "fixed"
      ? scaled.toFixed(1)
      : Number(scaled.toFixed(millions ? 2 : 1))
  return `${count}${millions ? "M" : "k"}`
}

export function formatByteSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`
}
