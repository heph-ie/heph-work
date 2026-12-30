interface GitChange {
  path: string
  added: number
  deleted: number
}
export interface WorktreeGitStatus {
  branch: string
  staged: GitChange[]
  unstaged: GitChange[]
  untracked: string[]
}
export interface ParsedDiffFile {
  path: string
  lines: string[]
  added: number
  removed: number
}

function unescapeGitQuotedPath(raw: string): string {
  // Git C-quotes non-ASCII filenames as octal UTF-8 bytes.
  const escapes: Record<string, string> = {
    a: "\u0007",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
  }
  return raw.replace(/(?:\\[0-7]{3})+|\\(.)/g, (part, escaped) => {
    if (escaped) return escapes[escaped] ?? escaped
    const octets = part.slice(1).split("\\")
    return new TextDecoder().decode(
      Uint8Array.from(octets, (byte) => Number.parseInt(byte, 8)),
    )
  })
}

function parseGitDiffHeaderPath(
  line: string,
  paths: ReadonlySet<string>,
): string | null {
  if (!line.startsWith("diff --git ")) {
    return null
  }
  const rest = line.slice("diff --git ".length)
  const quotedPair =
    /^(?:"a\/((?:\\.|[^"\\])*)"|a\/(.+?)) "b\/((?:\\.|[^"\\])*)"$/.exec(rest)
  if (quotedPair) {
    return unescapeGitQuotedPath(quotedPair[3])
  }
  if (rest.startsWith("a/")) {
    const midpoint = (rest.length - 5) / 2
    const source = rest.slice(2, 2 + midpoint)
    if (source && rest === `a/${source} b/${source}`) return source
    let fallback: string | undefined
    for (
      let i = rest.indexOf(" b/");
      i !== -1;
      i = rest.indexOf(" b/", i + 3)
    ) {
      const path = rest.slice(i + 3)
      if (!path) continue
      // Scan longest destination first in case a suffix is also tracked.
      if (paths.has(path)) return path
      fallback ??= path
    }
    return fallback ?? null
  }
  const quotedSource = /^"a\/(?:\\.|[^"\\])*" b\/(.+)$/.exec(rest)
  if (quotedSource) return quotedSource[1]
  return null
}

export function cardKeysForFiles(files: readonly ParsedDiffFile[]): string[] {
  const counts = new Map<string, number>()
  return files.map((file) => {
    const count = counts.get(file.path) ?? 0
    counts.set(file.path, count + 1)
    return count === 0 ? file.path : `${file.path}#${count}`
  })
}

export function parseDiffFiles(
  diff: string,
  paths: ReadonlySet<string> = new Set(),
): ParsedDiffFile[] {
  if (diff.trim() === "") {
    return []
  }
  const rawLines = diff.split("\n")
  const files: ParsedDiffFile[] = []
  let current: ParsedDiffFile | null = null
  let inHunk = false

  for (const line of rawLines) {
    const headerPath = parseGitDiffHeaderPath(line, paths)
    if (headerPath !== null) {
      inHunk = false
      current = {
        path: headerPath,
        lines: [line],
        added: 0,
        removed: 0,
      }
      files.push(current)
      continue
    }
    if (!current) {
      current = {
        path: "diff",
        lines: [],
        added: 0,
        removed: 0,
      }
      files.push(current)
    }
    if (line.startsWith("@@")) {
      inHunk = true
    }
    current.lines.push(line)
    if (line.startsWith("+") && (inHunk || !line.startsWith("+++"))) {
      current.added += 1
    } else if (line.startsWith("-") && (inHunk || !line.startsWith("---"))) {
      current.removed += 1
    }
  }

  return files
}

export function reviewFiles(diff: string, status: WorktreeGitStatus | null) {
  const changes = [...(status?.unstaged ?? []), ...(status?.staged ?? [])]
  const files = parseDiffFiles(
    diff,
    new Set([
      ...(status?.untracked ?? []),
      ...changes.map((change) => change.path),
    ]),
  )
  const paths = new Set(files.map((file) => file.path))
  // The scratch index used by worktree.diff omits oversized files.
  for (const path of status?.untracked ?? []) {
    if (!paths.has(path)) files.push({ path, lines: [], added: 0, removed: 0 })
  }
  for (const change of changes) {
    if (!paths.has(change.path)) {
      files.push({
        path: change.path,
        lines: [],
        added: change.added,
        removed: change.deleted,
      })
      paths.add(change.path)
    }
  }
  return files
}
