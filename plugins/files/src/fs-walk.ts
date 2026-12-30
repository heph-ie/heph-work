import { realpathSync } from "node:fs"
import { lstat, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { GitError, gitDiagnostic, runGit } from "@heph/node-kit/git"
import type { WorkspaceDirEntry } from "@heph/protocol"
import { containedPath } from "./path-safety.js"

const MAX_SEARCH_PATHS = 100_000
const MAX_PATH_CHECKS = 500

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

function subsequence(value: string, query: string) {
  let index = 0
  for (const char of query) {
    const next = value.indexOf(char, index)
    if (next < 0) return false
    index = next + char.length
  }
  return true
}

function rankMatch(relPath: string, query: string, fuzzy: string) {
  if (!query) return 0
  const lowerPath = relPath.toLowerCase()
  const name = path.posix.basename(lowerPath)
  if (name === query) return 0
  if (name.startsWith(query)) return 1
  if (name.includes(query)) return 2
  if (fuzzy && subsequence(name, fuzzy)) return 3
  if (lowerPath.includes(query)) return 4
  if (fuzzy && subsequence(lowerPath, fuzzy)) return 5
  return -1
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

async function listGitFiles(rootDir: string): Promise<string[]> {
  const args = [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--exclude=node_modules/",
  ]
  const timeoutMs = 5000
  try {
    const { stdout } = await runGit(rootDir, args, { timeoutMs })
    return stdout.split("\0", MAX_SEARCH_PATHS)
  } catch (error) {
    // runGit fixes LC_ALL=C. Never walk past .gitignore on index,
    // permission, safe.directory, timeout, or executable lookup failures.
    if (
      !(error instanceof GitError) ||
      !error.stderr.startsWith("fatal: not a git repository (or any ") ||
      (await hasGitMarker(rootDir))
    )
      throw new Error(gitDiagnostic(error))
  }

  // For plain folders, use Git's own nested ignore rules without writing
  // a repository or index into the workspace.
  const gitDir = await mkdtemp(path.join(tmpdir(), "heph-files-"))
  try {
    await runGit(gitDir, ["init", "--bare", "--template=", "-q"], { timeoutMs })
    const { stdout } = await runGit(rootDir, args, {
      timeoutMs,
      env: { GIT_DIR: gitDir, GIT_WORK_TREE: rootDir },
    })
    return stdout.split("\0", MAX_SEARCH_PATHS)
  } catch (error) {
    throw new Error(gitDiagnostic(error))
  } finally {
    await rm(gitDir, { recursive: true, force: true })
  }
}

export async function listWorkspaceFiles(
  rootDir: string,
  query?: string,
  limit = 20,
  mode: "substring" | "fuzzy" = "substring",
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
  const trimmedQuery = (query ?? "").trim().toLowerCase()
  const fuzzy = mode === "fuzzy" ? trimmedQuery.replace(/\s+/g, "") : ""
  const selected: { relPath: string; rank: number }[] = []
  for (const relPath of new Set(await listGitFiles(rootDir))) {
    if (!relPath || relPath.includes("\\")) continue
    const rank = rankMatch(relPath, trimmedQuery, fuzzy)
    if (
      rank < 0 ||
      relPath
        .split("/")
        .some(
          (part) =>
            IGNORED_DIRS.has(part) ||
            part === ".DS_Store" ||
            part === "Thumbs.db",
        )
    )
      continue
    selected.push({ relPath, rank })
  }
  selected.sort((a, b) => a.rank - b.rank || a.relPath.localeCompare(b.relPath))

  const matches: WorkspaceFileEntry[] = []
  for (const { relPath } of selected.slice(0, MAX_PATH_CHECKS)) {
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
  const result: WorkspaceDirEntry[] = []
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
