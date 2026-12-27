import { execFile } from "node:child_process"
import type { Dirent } from "node:fs"
import { access, readdir, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

const MAX_GIT_BUFFER_BYTES = 4 * 1024 * 1024
const MAX_WALK_DEPTH = 6
const MAX_WALK_FILES = 2000
const MAX_DIR_RESULTS = 100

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

export interface DirectoryEntry {
  name: string
  path: string
  isGit: boolean
}

export interface DirectoryListResult {
  currentPath: string
  parentPath: string | null
  exists: boolean
  dirs: DirectoryEntry[]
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

async function listGitFiles(rootDir: string): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard"],
      {
        cwd: rootDir,
        maxBuffer: MAX_GIT_BUFFER_BYTES,
      },
    )
    return stdout.split(/\r?\n/).filter((line) => line.length > 0)
  } catch {
    return null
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
    if (normalized.length > 0) {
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

  return selected.slice(0, clampedLimit).map((relPath) => ({
    path: relPath,
    name: path.posix.basename(relPath),
  }))
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") {
    return os.homedir()
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2))
  }
  return rawPath
}

function getParentPath(dir: string): string | null {
  const parent = path.dirname(dir)
  return parent === dir ? null : parent
}

async function isDirectoryPath(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory()
  } catch {
    return false
  }
}

export async function listDirectories(
  rawPath?: string,
): Promise<DirectoryListResult> {
  const trimmed = rawPath?.trim() ?? ""
  const target =
    trimmed === "" ? os.homedir() : path.resolve(expandHome(trimmed))

  let browseDir: string
  let prefix: string
  let exists: boolean
  if (await isDirectoryPath(target)) {
    browseDir = target
    prefix = ""
    exists = true
  } else {
    browseDir = path.dirname(target)
    prefix = path.basename(target).toLowerCase()
    exists = false
    if (!(await isDirectoryPath(browseDir))) {
      return {
        currentPath: browseDir,
        parentPath: getParentPath(browseDir),
        exists: false,
        dirs: [],
      }
    }
  }

  const parentPath = getParentPath(browseDir)
  let entries: Dirent[]
  try {
    entries = await readdir(browseDir, { withFileTypes: true })
  } catch {
    return {
      currentPath: browseDir,
      parentPath,
      exists,
      dirs: [],
    }
  }

  const candidates = entries
    .filter((entry) => {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        return false
      }
      if (entry.name.startsWith(".") && !prefix.startsWith(".")) {
        return false
      }
      if (prefix !== "" && !entry.name.toLowerCase().includes(prefix)) {
        return false
      }
      return true
    })
    .sort((a, b) => {
      if (prefix !== "") {
        const aStarts = a.name.toLowerCase().startsWith(prefix) ? 0 : 1
        const bStarts = b.name.toLowerCase().startsWith(prefix) ? 0 : 1
        if (aStarts !== bStarts) {
          return aStarts - bStarts
        }
      }
      return a.name.localeCompare(b.name)
    })

  const selectedDirs: Array<{ name: string; path: string }> = []
  for (const entry of candidates) {
    if (selectedDirs.length >= MAX_DIR_RESULTS) {
      break
    }
    const entryPath = path.join(browseDir, entry.name)
    const isDir =
      entry.isDirectory() ||
      (entry.isSymbolicLink() && (await isDirectoryPath(entryPath)))
    if (isDir) {
      selectedDirs.push({ name: entry.name, path: entryPath })
    }
  }

  const dirs: DirectoryEntry[] = await Promise.all(
    selectedDirs.map(async (entry) => ({
      name: entry.name,
      path: entry.path,
      isGit: await access(path.join(entry.path, ".git")).then(
        () => true,
        () => false,
      ),
    })),
  )

  return {
    currentPath: browseDir,
    parentPath,
    exists,
    dirs,
  }
}
