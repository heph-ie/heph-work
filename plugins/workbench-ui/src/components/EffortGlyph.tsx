const GLYPH_HEIGHT_SM = 14
const GLYPH_HEIGHT_XS = 12
const BASELINE_INSET = 2
const MAX_BARS = 7

const NAMED_LEVELS = new Set([
  "ultracode",
  "max",
  "default",
  "auto",
  "ultra",
  "persistent",
])
const OFF_LEVELS = new Set(["off", "none"])

export interface EffortOption {
  readonly value: string
  readonly label: string
}

export interface ResolvedEffortGlyph {
  count: number
  filled: number
  special: string | null
  label: string
}

/**
 * Maps a reasoning/effort select to rising signal bars (one per ordinary level,
 * filled up to the current one). Special levels like Max/Ultra/Default keep
 * their short word label.
 */
export function resolveEffortGlyph(
  options: readonly EffortOption[],
  currentValue: string | null | undefined,
): ResolvedEffortGlyph | null {
  if (!currentValue) return null
  const normalized = (value: string) => value.trim().toLowerCase()
  const listed = options.filter(
    (opt) => !NAMED_LEVELS.has(normalized(opt.value)),
  )
  if (listed.length < 2 || listed.length > MAX_BARS) return null
  const last = listed.at(-1)
  const levels =
    last && OFF_LEVELS.has(normalized(last.value))
      ? [...listed].reverse()
      : listed
  const startsAtOff =
    levels[0] !== undefined && OFF_LEVELS.has(normalized(levels[0].value))
  const count = startsAtOff ? levels.length - 1 : levels.length
  if (count < 1) return null

  const currentNorm = normalized(currentValue)
  if (NAMED_LEVELS.has(currentNorm)) {
    const found = options.find((opt) => opt.value === currentValue)
    const label = found?.label ?? currentValue
    return { count, filled: count, special: label, label }
  }
  const index = levels.findIndex((opt) => opt.value === currentValue)
  if (index < 0) return null
  return {
    count,
    filled: startsAtOff ? index : index + 1,
    special: null,
    label: levels[index]?.label ?? currentValue,
  }
}

function effortBarHeights(count: number, maxBar: number): number[] {
  const step = Math.max(1, Math.round(maxBar / 2 / Math.max(count - 1, 1)))
  return Array.from(
    { length: count },
    (_, index) => maxBar - (count - 1 - index) * step,
  )
}

export function EffortGlyph({
  count,
  filled,
  size = "sm",
}: {
  count: number
  filled: number
  size?: "sm" | "xs"
}) {
  const height = size === "xs" ? GLYPH_HEIGHT_XS : GLYPH_HEIGHT_SM
  const step = 4
  const width = step * count - 2
  const maxBar = height - BASELINE_INSET
  return (
    <svg
      aria-hidden="true"
      className="shrink-0 text-current"
      data-composer-effort-glyph="true"
      height={height}
      style={{ width, height }}
      viewBox={`0 0 ${width} ${height}`}
      width={width}
    >
      {effortBarHeights(count, maxBar).map((barHeight, index) => {
        const x = index * step
        return (
          <rect
            fill="currentColor"
            height={barHeight}
            key={x}
            opacity={index < filled ? 1 : 0.35}
            rx={0.5}
            width={2}
            x={x}
            y={maxBar - barHeight}
          />
        )
      })}
    </svg>
  )
}
