import type { Dirent } from "node:fs"
import { access, readdir, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const MAX_DIR_RESULTS = 100

export interface DirectoryEntry {
  name: string
  path: string
  isGit: boolean
}

export interface DirectoryListResult {
  currentPath: string
  parentPath: string | null
  exists: boolean
  reason?: string
  truncated?: boolean
  dirs: DirectoryEntry[]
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

function errorCode(error: unknown) {
  return (error as NodeJS.ErrnoException).code ?? "UNKNOWN"
}

export async function listDirectories(
  rawPath?: string,
): Promise<DirectoryListResult> {
  const trimmed = rawPath?.trim() ?? ""
  const target =
    trimmed === "" ? os.homedir() : path.resolve(expandHome(trimmed))

  let exists = false
  let browseDir = target
  let entries: Dirent[]
  try {
    exists = await stat(target).then(
      (info) => info.isDirectory(),
      (error) => {
        if (errorCode(error) === "ENOENT") return false
        throw error
      },
    )
    if (!exists) browseDir = path.dirname(target)
    entries = await readdir(browseDir, { withFileTypes: true })
  } catch (error) {
    return {
      currentPath: browseDir,
      parentPath: getParentPath(browseDir),
      exists,
      dirs: [],
      reason: errorCode(error),
    }
  }

  const prefix = exists ? "" : path.basename(target).toLowerCase()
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
  let truncated = false
  for (const entry of candidates) {
    const entryPath = path.join(browseDir, entry.name)
    const isDir =
      entry.isDirectory() ||
      (entry.isSymbolicLink() &&
        (await stat(entryPath).then(
          (info) => info.isDirectory(),
          () => false,
        )))
    if (isDir) {
      if (selectedDirs.length >= MAX_DIR_RESULTS) {
        truncated = true
        break
      }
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
    parentPath: getParentPath(browseDir),
    ...(truncated && { truncated }),
    exists,
    dirs,
  }
}
