import type { MessageDelivery } from "./delivery.js"
import type { AgentProfile } from "./entities.js"

/**
 * Deterministic Markdown code-blanker and code-safe `@Name` mention
 * extraction (Task 9, Review Focus #2).
 *
 * `@Name` occurring inside fenced code blocks (``` / ~~~) or inline code
 * spans is prose-shaped DATA, never an intent to hand off — both humans
 * pasting code and agents quoting commands must not trigger wakes. The
 * blanker masks code content with spaces (offsets preserved) so mention
 * scanning sees only real prose.
 */

interface OpenFence {
  marker: "`" | "~"
  length: number
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const FENCE_CLOSE = /^(`{3,}|~{3,})$/

/**
 * Masks fenced code blocks and inline code spans with spaces. A fence
 * opens at a line starting (after up to three spaces) with a run of at
 * least three backticks or tildes, and closes at a line containing only a
 * run of the same marker at least as long as the opening run; an unclosed
 * fence masks to the end of the input. Inline spans open at a run of N
 * backticks and close at the next run of exactly N backticks; an
 * unmatched run is left as-is. Masking errs toward masking: ambiguous
 * spans hide more prose, which can only suppress false handoffs.
 */
export function blankMarkdownCode(markdown: string): string {
  const lines = markdown.split("\n")
  const out: string[] = []
  let fence: OpenFence | undefined
  for (const line of lines) {
    if (fence) {
      const trimmed = line.trimStart()
      const close = FENCE_CLOSE.exec(trimmed)
      if (
        close &&
        close[1][0] === fence.marker &&
        close[1].length >= fence.length
      ) {
        fence = undefined
      }
      out.push(" ".repeat(line.length))
      continue
    }
    const open = FENCE_OPEN.exec(line)
    if (open) {
      fence = { marker: open[1][0] === "`" ? "`" : "~", length: open[1].length }
      out.push(" ".repeat(line.length))
      continue
    }
    out.push(blankInlineCode(line))
  }
  return out.join("\n")
}

/** Masks inline code spans (backtick runs closed by equal-length runs). */
function blankInlineCode(line: string): string {
  const chars = line.split("")
  let i = 0
  while (i < chars.length) {
    if (chars[i] !== "`") {
      i += 1
      continue
    }
    let runEnd = i
    while (runEnd < chars.length && chars[runEnd] === "`") runEnd += 1
    const runLength = runEnd - i
    let closer = -1
    let k = runEnd
    while (k < chars.length) {
      if (chars[k] !== "`") {
        k += 1
        continue
      }
      let runEnd2 = k
      while (runEnd2 < chars.length && chars[runEnd2] === "`") runEnd2 += 1
      if (runEnd2 - k === runLength) {
        closer = k
        break
      }
      k = runEnd2
    }
    if (closer === -1) {
      i = runEnd
      continue
    }
    for (let p = i; p < closer + runLength; p += 1) chars[p] = " "
    i = closer + runLength
  }
  return chars.join("")
}

/**
 * Extracts `@Name` mentions from Markdown, ignoring any occurrence inside
 * fenced code blocks or inline code spans. Names are matched against
 * `validNames` (channel member agent names) longest-first, so
 * `@code-reviewer` wins over `@code` and a name that is a prefix of a
 * longer member name never matches partially. Mentions are deduplicated
 * in first-mention order.
 */
export function extractMentions(
  markdown: string,
  validNames: Set<string>,
  ignoreCase = false,
): string[] {
  if (validNames.size === 0) return []
  const blanked = blankMarkdownCode(markdown)
  const alternation = [...validNames]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|")
  const pattern = new RegExp(
    `(?<![\\w@])@(?:${alternation})(?![\\w-])`,
    ignoreCase ? "gi" : "g",
  )
  const mentions: string[] = []
  const seen = new Set<string>()
  for (const match of blanked.matchAll(pattern)) {
    const name = match[0].slice(1)
    if (!seen.has(name)) {
      seen.add(name)
      mentions.push(name)
    }
  }
  return mentions
}

type NamedAgent = Pick<AgentProfile, "id" | "name">

/** Only the caller can decide which profiles belong in the current scope. */
export function resolveAgentReference<T extends NamedAgent>(
  reference: string,
  profiles: readonly T[],
  explicitIds?: readonly string[],
): T | undefined {
  const byId = profiles.find((profile) => profile.id === reference)
  if (byId) return byId
  const name = reference.toLowerCase()
  const matches = profiles.filter(
    (profile) => profile.name.toLowerCase() === name,
  )
  if (matches.length < 2) return matches[0]
  const selected = matches.filter((profile) =>
    explicitIds?.includes(profile.id),
  )
  if (selected.length === 1) return selected[0]
  throw new Error(`Ambiguous agent name "${reference}". Use an agent ID.`)
}

export function resolveMentions<T extends NamedAgent>(
  markdown: string,
  profiles: readonly T[],
  explicitIds: readonly string[] = [],
  previous?: Pick<MessageDelivery, "body" | "mentionedAgentIds">,
  delegationLabels: string[] = [],
): T[] {
  const selected = new Map<string, T>()
  const byId = new Map(profiles.map((agent) => [agent.id, agent]))
  for (const id of explicitIds) {
    const agent = byId.get(id)
    if (agent) selected.set(id, agent)
  }
  const names = new Set(profiles.flatMap(({ name, id }) => [name, id]))
  // Longest match first, so an engine chip @Claude Code cannot also
  // select a member named Claude. Explicit member IDs still take priority.
  const delegated = new Set(
    delegationLabels.map((label) => label.toLowerCase()),
  )
  for (const label of delegationLabels) names.add(label)
  const priorRefs = previous
    ? new Set(
        extractMentions(previous.body, names, true).map((ref) =>
          ref.toLowerCase(),
        ),
      )
    : undefined
  for (const ref of extractMentions(markdown, names, true)) {
    if (delegated.has(ref.toLowerCase())) continue
    const agent = resolveAgentReference(ref, profiles, explicitIds)
    if (!agent) continue
    // Editing other prose must not assign an unchanged @name to a namesake.
    if (
      priorRefs?.has(ref.toLowerCase()) &&
      !previous?.mentionedAgentIds?.includes(agent.id)
    )
      throw new Error(
        `Delivery recipient changed for @${ref}. Use an agent ID.`,
      )
    selected.set(agent.id, agent)
  }
  return [...selected.values()]
}
