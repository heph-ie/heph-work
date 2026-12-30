import { diffLines, parsePatch } from "diff"
import { providerText } from "./provider-text.js"
import { secretMask } from "./secret-mask.js"

export interface ToolDiff {
  added: number
  removed: number
  lines: string[]
}

const MAX_INPUT = 256_000
const MAX_LINES = 8

function previewLine(line: string) {
  return providerText(line).slice(0, 300)
}

function lineChanges(before: string, after: string): ToolDiff | undefined {
  if (before.length + after.length > MAX_INPUT) return
  const changes = diffLines(before, after, {
    maxEditLength: 2048,
    timeout: 30,
    stripTrailingCr: true,
  })
  if (!changes) return
  const diff: ToolDiff = { added: 0, removed: 0, lines: [] }
  for (const change of changes) {
    if (!change.added && !change.removed) continue
    if (change.added) diff.added += change.count
    else diff.removed += change.count
    const left = MAX_LINES - diff.lines.length
    for (const line of change.value.split(
      /\r?\n/,
      Math.min(left, change.count),
    ))
      diff.lines.push((change.added ? "+" : "-") + previewLine(line))
  }
  return diff
}

export function unifiedEdit(value: unknown) {
  if (
    typeof value !== "string" ||
    value.length > MAX_INPUT ||
    !value.includes("@@")
  )
    return
  try {
    const files = parsePatch(value)
    if (files.length !== 1 || !files[0].hunks.length) return
    const { oldFileName, newFileName, hunks } = files[0]
    const deleted = newFileName === "/dev/null"
    const path = (deleted ? oldFileName : newFileName)?.replace(/^[ab]\//, "")
    const diff: ToolDiff = { added: 0, removed: 0, lines: [] }
    for (const { lines } of hunks) {
      for (const line of lines) {
        if (line.startsWith("+")) diff.added++
        else if (line.startsWith("-")) diff.removed++
        else continue
        if (diff.lines.length < MAX_LINES) diff.lines.push(previewLine(line))
      }
    }
    return { path, deleted, diff }
  } catch {
    // Truncated or malformed hunks are insufficient evidence of a line count.
    return
  }
}

export function editDiff(
  source: Record<string, unknown>,
  result: Record<string, unknown>,
) {
  const before = source.oldText ?? source.old_string ?? source.oldString
  const after = source.newText ?? source.new_string ?? source.newString
  // In an ACP diff, omitting oldText means the file was created.
  if (
    typeof after === "string" &&
    (typeof before === "string" || (before == null && source.type === "diff"))
  ) {
    return lineChanges(before ?? "", after)
  }
  const { additions, deletions } = result
  if (
    typeof additions === "number" &&
    Number.isSafeInteger(additions) &&
    additions >= 0 &&
    typeof deletions === "number" &&
    Number.isSafeInteger(deletions) &&
    deletions >= 0
  ) {
    return { added: additions, removed: deletions, lines: [] }
  }
}

export function relativePath(value: string | undefined, root?: string) {
  if (!value || value.includes(secretMask)) return
  let path = value.replaceAll("\\", "/")
  const base = root?.replaceAll("\\", "/").replace(/\/+$/, "")
  if (base && path.startsWith(`${base}/`)) path = path.slice(base.length + 1)
  if (/^(?:\/|[a-z][\w+.-]*:)/i.test(path) || path.split("/").includes(".."))
    return
  return path.replace(/^\.\//, "")
}
