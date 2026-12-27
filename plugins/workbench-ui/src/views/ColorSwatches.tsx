import { isSafeCssTokenValue } from "@heph/plugin-sdk/schema"
export function ColorSwatches({ colors }: { colors?: readonly string[] }) {
  if (!Array.isArray(colors)) return null
  return [...new Set(colors)]
    .filter((color) => typeof color === "string" && isSafeCssTokenValue(color))
    .slice(0, 6)
    .map((color) => (
      <span
        key={color}
        aria-hidden="true"
        className="size-3 rounded-full border border-hairline"
        style={{ backgroundColor: color }}
      />
    ))
}
