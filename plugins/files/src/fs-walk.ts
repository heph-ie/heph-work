import { type Dirent, realpathSync } from "node:fs"
import { lstat, readdir, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { GitError, gitDiagnostic, runGit } from "@heph/node-kit/git"
import { containedPath } from "./path-safety.js"

const MAX_WALK_DEPTH = 6
const MAX_WALK_FILES = 2000

export const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".next",
  "target",
  ".turbo",
  ".vite",
  ".worktrees",
])

export interface WorkspaceFileEntry {
  path: string
  name: string
}

function normalizeRelPath(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/^(\.\/)+/, "")
}

function rankMatch(relPath: string, query: string): number {
  const lowerPath = relPath.toLowerCase()
  const lowerBase = path.posix.basename(lowerPath)
  if (lowerBase === query) {
    return 0
  }
  if (lowerBase.startsWith(query)) {
    return 1
  }
  if (lowerBase.includes(query)) {
    return 2
  }
  return 3
}

// Git reports an incomplete repository (e.g. missing HEAD) just like an
// ordinary directory. Do not expose ignored files from such a workspace.
async function hasGitMarker(rootDir: string) {
  let dir = await realpath(rootDir)
  while (true) {
    try {
      await lstat(path.join(dir, ".git"))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true
    }
    const parent = path.dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

async function listGitFiles(rootDir: string): Promise<string[] | null> {
  try {
    const { stdout } = await runGit(rootDir, [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
    ])
    return stdout.split("\0").filter(Boolean)
  } catch (error) {
    // runGit fixes LC_ALL=C. Never walk past .gitignore on index,
    // permission, safe.directory, timeout, or executable lookup failures.
    if (
      error instanceof GitError &&
      error.stderr.startsWith("fatal: not a git repository (or any ") &&
      !(await hasGitMarker(rootDir))
    )
      return null
    throw new Error(gitDiagnostic(error))
  }
}

async function walkDirectory(
  rootDir: string,
  currentDir: string,
  depth: number,
  out: string[],
): Promise<void> {
  if (depth > MAX_WALK_DEPTH || out.length >= MAX_WALK_FILES) {
    return
  }
  let entries: Dirent[]
  try {
    entries = await readdir(currentDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (out.length >= MAX_WALK_FILES) {
      return
    }
    const entryPath = path.join(currentDir, entry.name)
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) {
        continue
      }
      if (depth < MAX_WALK_DEPTH) {
        await walkDirectory(rootDir, entryPath, depth + 1, out)
      }
    } else if (entry.isFile()) {
      out.push(path.relative(rootDir, entryPath))
    }
  }
}

export async function listWorkspaceFiles(
  rootDir: string,
  query?: string,
  limit = 20,
): Promise<WorkspaceFileEntry[]> {
  try {
    const stats = await stat(rootDir)
    if (!stats.isDirectory()) {
      return []
    }
  } catch {
    return []
  }

  const clampedLimit = Math.min(100, Math.max(1, Math.floor(limit)))
  let rawPaths = await listGitFiles(rootDir)
  if (rawPaths === null) {
    rawPaths = []
    await walkDirectory(rootDir, rootDir, 0, rawPaths)
  }

  const uniquePaths = new Set<string>()
  for (const rawPath of rawPaths) {
    const normalized = normalizeRelPath(rawPath)
    if (
      normalized.length > 0 &&
      !normalized
        .split("/")
        .some(
          (part) =>
            IGNORED_DIRS.has(part) ||
            part === ".DS_Store" ||
            part === "Thumbs.db",
        )
    ) {
      uniquePaths.add(normalized)
    }
  }

  const trimmedQuery = (query ?? "").trim().toLowerCase()
  let selected: string[]
  if (trimmedQuery.length > 0) {
    selected = [...uniquePaths]
      .filter((relPath) => relPath.toLowerCase().includes(trimmedQuery))
      .sort((a, b) => {
        const rankDiff = rankMatch(a, trimmedQuery) - rankMatch(b, trimmedQuery)
        if (rankDiff !== 0) {
          return rankDiff
        }
        return a.localeCompare(b)
      })
  } else {
    selected = [...uniquePaths].sort((a, b) => a.localeCompare(b))
  }

  const matches: WorkspaceFileEntry[] = []
  for (const relPath of selected) {
    // Git also reports deleted index entries and symlinks.
    try {
      containedPath(rootDir, relPath)
    } catch {
      continue
    }
    matches.push({ path: relPath, name: path.posix.basename(relPath) })
    if (matches.length === clampedLimit) break
  }
  return matches
}

export async function listWorkspaceDir(rootDir: string, relPath?: string) {
  const input = relPath?.trim() ? relPath : "."
  const realRoot = realpathSync(rootDir)
  const targetDir = containedPath(realRoot, input, true)
  const parent = path.relative(realRoot, targetDir)
  const entries = await readdir(targetDir, { withFileTypes: true })
  if (containedPath(realRoot, input, true) !== targetDir)
    throw new Error("Directory changed")
  const result: Array<{ name: string; path: string; kind: "dir" | "file" }> = []
  for (const entry of entries) {
    const { name } = entry
    if (name === ".git" || name === ".DS_Store" || name === "Thumbs.db")
      continue
    const child = path.join(parent, name)
    if (entry.isDirectory() ? IGNORED_DIRS.has(name) : !entry.isFile()) continue
    result.push({
      name,
      path: child.split(path.sep).join("/"),
      kind: entry.isDirectory() ? "dir" : "file",
    })
  }
  const collator = new Intl.Collator(undefined, {
    sensitivity: "base",
    numeric: true,
  })
  return result.sort((a, b) =>
    a.kind === b.kind
      ? collator.compare(a.name, b.name)
      : a.kind === "dir"
        ? -1
        : 1,
  )
}
