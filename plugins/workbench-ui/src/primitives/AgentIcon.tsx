import { type ComponentType, memo, useId } from "react"
import {
  type BRANDED_PRESET_IDS,
  resolveAgentIdentity,
} from "../lib/agent-identity.js"

/**
 * Official agent brand SVG marks, migrated from
 * `assets/reference/agent-icon.tsx` and re-keyed to the v2 ACP preset
 * IDs (`plugins/acp-runtime/src/presets.ts`): `claude-code`, `codex`,
 * `opencode`, `pi`, `antigravity`.
 *
 * `pi` has no legacy mark (the reference file predates the preset), so
 * a crisp geometric `π` monogram is authored here and documented as
 * such. Any other id (custom profiles) falls back to a neutral
 * initial-letter mark in the Morandi graphite identity color.
 */

interface IconProps {
  size?: string | number
}

const baseSvgStyle = { flex: "none", lineHeight: 1 } as const

const ClaudeCodeColorIcon = memo(function ClaudeCodeColorIcon({
  size = "1em",
}: IconProps) {
  return (
    <svg
      height={size}
      style={baseSvgStyle}
      viewBox="0 0 24 24"
      width={size}
      xmlns="http://www.w3.org/2000/svg"
    >
      <title>Claude Code</title>
      <path
        clipRule="evenodd"
        d="M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949zM6 10.949h1.488V8.102H6v2.847zm10.51 0H18V8.102h-1.49v2.847z"
        fill="#D97757"
        fillRule="evenodd"
      />
    </svg>
  )
})

const CodexColorIcon = memo(function CodexColorIcon({
  size = "1em",
}: IconProps) {
  const gradId = useId()
  return (
    <svg
      height={size}
      style={baseSvgStyle}
      viewBox="2 2 20 20"
      width={size}
      xmlns="http://www.w3.org/2000/svg"
    >
      <title>Codex</title>
      <path
        d="M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z"
        fill={`url(#${gradId})`}
      />
      <defs>
        <linearGradient
          gradientUnits="userSpaceOnUse"
          id={gradId}
          x1="12"
          x2="12"
          y1="3"
          y2="21"
        >
          <stop stopColor="#B1A7FF" />
          <stop offset=".5" stopColor="#7A9DFF" />
          <stop offset="1" stopColor="#3941FF" />
        </linearGradient>
      </defs>
    </svg>
  )
})

const OpenCodeMonoIcon = memo(function OpenCodeMonoIcon({
  size = "1em",
}: IconProps) {
  return (
    <svg
      fill="currentColor"
      fillRule="evenodd"
      height={size}
      style={baseSvgStyle}
      viewBox="0 0 24 24"
      width={size}
      xmlns="http://www.w3.org/2000/svg"
    >
      <title>OpenCode</title>
      <path d="M16 6H8v12h8V6zm4 16H4V2h16v20z" />
    </svg>
  )
})

const AntigravityMonoIcon = memo(function AntigravityMonoIcon({
  size = "1em",
}: IconProps) {
  return (
    <svg
      fill="none"
      height={size}
      style={baseSvgStyle}
      viewBox="0 0 16 16"
      width={size}
      xmlns="http://www.w3.org/2000/svg"
    >
      <title>Google Antigravity</title>
      <path
        d="M14.1452 14.6818C14.9937 15.3182 16.2664 14.894 15.0997 13.7273C11.5998 10.3333 12.3421 1 7.99366 1C3.64518 1 4.3876 10.3333 0.887603 13.7273C-0.385123 15 0.993664 15.3182 1.84215 14.6818C5.13002 12.4545 4.9179 8.5303 7.99366 8.5303C11.0694 8.5303 10.8573 12.4545 14.1452 14.6818Z"
        fill="currentColor"
      />
    </svg>
  )
})

/**
 * `pi` brand mark — authored for v2 (the legacy reference file predates
 * the preset): a geometric `π` in Morandi ink on a neutral squircle.
 */
const PiMonoIcon = memo(function PiMonoIcon({ size = "1em" }: IconProps) {
  return (
    <svg
      height={size}
      style={baseSvgStyle}
      viewBox="0 0 24 24"
      width={size}
      xmlns="http://www.w3.org/2000/svg"
    >
      <title>Pi</title>
      <rect fill="currentColor" height="24" rx="5.3" width="24" />
      <path
        d="M6.6 9V7.4h10.8V9h-4.35v10.6h-2.1V9z"
        fill="var(--bg-surface, #fff)"
        fillRule="evenodd"
      />
    </svg>
  )
})

/** Neutral initial-letter fallback for custom agent profiles. */
function InitialMark({
  label,
  initial,
  size,
}: {
  label: string
  initial: string
  size: string | number
}) {
  return (
    <svg
      height={typeof size === "number" ? size : "1em"}
      style={baseSvgStyle}
      viewBox="0 0 24 24"
      width={typeof size === "number" ? size : "1em"}
      xmlns="http://www.w3.org/2000/svg"
    >
      <title>{label}</title>
      <rect fill="var(--m-graphite, #88878D)" height="24" rx="5.3" width="24" />
      <text
        dominantBaseline="central"
        fill="var(--bg-surface, #fff)"
        fontFamily="var(--font-sans, sans-serif)"
        fontSize="13"
        fontWeight="600"
        textAnchor="middle"
        x="12"
        y="12.5"
      >
        {initial}
      </text>
    </svg>
  )
}

const BRAND_ICONS: Record<
  (typeof BRANDED_PRESET_IDS)[number],
  ComponentType<IconProps>
> = {
  "claude-code": ClaudeCodeColorIcon,
  codex: CodexColorIcon,
  opencode: OpenCodeMonoIcon,
  pi: PiMonoIcon,
  antigravity: AntigravityMonoIcon,
}

/** All v2 preset IDs that ship an official (or authored) brand mark. */
export { BRANDED_PRESET_IDS } from "../lib/agent-identity.js"

export interface AgentIconProps {
  /** v2 ACP preset id (`claude-code` | `codex` | `opencode` | `pi` | `antigravity`) or any custom profile id. */
  agentId: string
  /** Display label used by the initial-letter fallback. */
  label?: string
  className?: string
  /** Rendered size; numbers are px, strings pass through (default `1em`). */
  size?: string | number
}

export function AgentIcon({
  agentId,
  label = agentId,
  className,
  size = "1em",
}: AgentIconProps) {
  const { brandId, fallbackInitial } = resolveAgentIdentity({
    providerId: agentId,
    label,
  })
  const Mark = brandId && BRAND_ICONS[brandId]
  return (
    <span
      className={className}
      style={{ display: "inline-flex", alignItems: "center" }}
    >
      {Mark ? (
        <Mark size={size} />
      ) : (
        <InitialMark initial={fallbackInitial} label={label} size={size} />
      )}
    </span>
  )
}
