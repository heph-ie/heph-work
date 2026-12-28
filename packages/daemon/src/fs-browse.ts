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
