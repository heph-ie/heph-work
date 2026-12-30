import { lstatSync, readlinkSync, realpathSync } from "node:fs"
import path from "node:path"

import { isLexicallyContained } from "@heph/node-kit/fs"
import type { PermissionPolicy } from "@heph/protocol"

export type { PermissionPolicy }
export type AccessLevel = PermissionPolicy

export interface ToolCallPathInspectable {
  locations?: unknown
  content?: unknown
  rawInput?: unknown
}

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]+:/
const MAX_SYMLINK_DEPTH = 40

function resolveDeepestRealPath(inputPath: string, depth = 0): string | null {
  if (depth > MAX_SYMLINK_DEPTH) return null
  const resolved = path.resolve(inputPath)
  const tail: string[] = []
  let current = resolved
  for (;;) {
    try {
      const realAncestor = realpathSync.native(current)
      return tail.length === 0
        ? realAncestor
        : path.join(realAncestor, ...tail.reverse())
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return null
      }
      // Inspect dangling symlinks before walking up so a broken symlink
      // pointing outside the workspace cannot masquerade as an in-root path.
      try {
        const stat = lstatSync(current)
        if (stat.isSymbolicLink()) {
          const linkTarget = readlinkSync(current)
          const resolvedLink = path.resolve(path.dirname(current), linkTarget)
          const realTarget = resolveDeepestRealPath(resolvedLink, depth + 1)
          if (realTarget === null) return null
          return tail.length === 0
            ? realTarget
            : path.join(realTarget, ...tail.reverse())
        }
      } catch {
        // Non-existent segment; continue walking up to deepest existing parent.
      }
      const parent = path.dirname(current)
      if (parent === current) return null
      tail.push(path.basename(current))
      current = parent
    }
  }
}

function resolveTargetWithSymlinkAwareness(
  targetPath: string,
  canonicalRoot: string,
): string | null {
  const isAbs = path.isAbsolute(targetPath)
  const rawUnnormalized = isAbs
    ? targetPath
    : `${canonicalRoot}${path.sep}${targetPath}`

  // Fast path: when the target already exists, let the kernel resolve
  // symlinks and `..` segments in OS order.
  try {
    return realpathSync.native(rawUnnormalized)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return null
    }
  }

  // When `..` is present in a non-existent path, resolve symlinks before
  // every parent traversal so `escape-link/../newfile` cannot collapse back
  // into `canonicalRoot` lexically.
  if (/(^|[/\\])\.\.($|[/\\])/.test(targetPath)) {
    const rootPrefix = isAbs ? path.parse(targetPath).root : canonicalRoot
    const remainder = isAbs ? targetPath.slice(rootPrefix.length) : targetPath
    const segments = remainder.split(
      process.platform === "win32" ? /[/\\]+/ : /\/+/,
    )
    let current = rootPrefix
    for (const seg of segments) {
      if (seg === "" || seg === ".") continue
      if (seg === "..") {
        const realCurrent = resolveDeepestRealPath(current)
        if (realCurrent === null) return null
        current = path.dirname(realCurrent)
      } else {
        current = path.join(current, seg)
      }
    }
    return resolveDeepestRealPath(current)
  }

  const candidate = isAbs
    ? path.resolve(targetPath)
    : path.resolve(canonicalRoot, targetPath)
  return resolveDeepestRealPath(candidate)
}

/**
 * Symlink-aware workspace containment check. Resolves `realpathSync.native`
 * on the deepest existing ancestor (including dangling symlink targets) and
 * checks containment with `path.relative`. Rejects NUL bytes, `~` expansion
 * paths, URL schemes, and traversal escaping `rootDir`.
 */
export function isPathWithinWorkspace(
  targetPath: string,
  rootDir: string,
): boolean {
  if (typeof targetPath !== "string" || typeof rootDir !== "string") {
    return false
  }
  if (targetPath.trim().length === 0 || rootDir.trim().length === 0) {
    return false
  }
  if (targetPath.includes("\0") || rootDir.includes("\0")) {
    return false
  }
  const trimmedTarget = targetPath.trimStart()
  const trimmedRoot = rootDir.trimStart()
  if (trimmedTarget.startsWith("~") || trimmedRoot.startsWith("~")) {
    return false
  }
  if (URL_SCHEME_RE.test(trimmedTarget) || URL_SCHEME_RE.test(trimmedRoot)) {
    return false
  }
  const canonicalRoot = resolveDeepestRealPath(rootDir)
  if (canonicalRoot === null) return false

  const canonicalTarget = resolveTargetWithSymlinkAwareness(
    targetPath,
    canonicalRoot,
  )
  if (canonicalTarget === null) return false

  return isLexicallyContained(canonicalRoot, canonicalTarget)
}

const RAW_INPUT_PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "target_file",
  "TargetFile",
  "AbsolutePath",
] as const

const RAW_INPUT_MOVE_PATH_KEYS = [
  "oldPath",
  "newPath",
  "old_path",
  "new_path",
  "sourcePath",
  "destPath",
  "destination",
] as const

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Extracts candidate file paths from ACP `toolCall.locations`, diff entries
 * in `toolCall.content`, and common path fields in `toolCall.rawInput`.
 * Returns `"unknown"` when path-bearing metadata is malformed or when a
 * non-empty `rawInput` provides no extractable path (fail-closed), and `[]`
 * when no path fields are present on the tool call at all.
 */
export function extractToolCallPaths(
  toolCall: ToolCallPathInspectable | unknown,
): string[] | "unknown" {
  if (toolCall === undefined || toolCall === null) {
    return []
  }
  if (!isPlainRecord(toolCall)) {
    return "unknown"
  }

  const paths: string[] = []
  const seen = new Set<string>()
  const addPath = (candidate: string): void => {
    if (!seen.has(candidate)) {
      seen.add(candidate)
      paths.push(candidate)
    }
  }

  if (toolCall.locations !== undefined) {
    if (!Array.isArray(toolCall.locations)) {
      return "unknown"
    }
    for (const loc of toolCall.locations) {
      if (typeof loc === "string") {
        if (loc.trim().length === 0) return "unknown"
        addPath(loc)
      } else if (isPlainRecord(loc)) {
        if (typeof loc.path === "string" && loc.path.trim().length > 0) {
          addPath(loc.path)
        } else {
          return "unknown"
        }
      } else {
        return "unknown"
      }
    }
  }

  if (toolCall.content !== undefined) {
    if (!Array.isArray(toolCall.content)) {
      return "unknown"
    }
    for (const entry of toolCall.content) {
      if (isPlainRecord(entry) && entry.type === "diff") {
        if (typeof entry.path === "string" && entry.path.trim().length > 0) {
          addPath(entry.path)
        } else {
          return "unknown"
        }
      }
    }
  }

  if (toolCall.rawInput !== undefined && toolCall.rawInput !== null) {
    if (!isPlainRecord(toolCall.rawInput)) {
      return "unknown"
    }
    const rawKeys = Object.keys(toolCall.rawInput)
    let matchedAnyPathKey = false
    for (const key of RAW_INPUT_PATH_KEYS) {
      if (!Object.hasOwn(toolCall.rawInput, key)) continue
      matchedAnyPathKey = true
      const val = toolCall.rawInput[key]
      if (typeof val === "string" && val.trim().length > 0) {
        addPath(val)
      } else {
        return "unknown"
      }
    }
    for (const key of RAW_INPUT_MOVE_PATH_KEYS) {
      if (!Object.hasOwn(toolCall.rawInput, key)) continue
      matchedAnyPathKey = true
      const val = toolCall.rawInput[key]
      if (typeof val === "string" && val.trim().length > 0) {
        addPath(val)
      } else {
        return "unknown"
      }
    }
    if (rawKeys.length > 0 && !matchedAnyPathKey && paths.length === 0) {
      return "unknown"
    }
  }

  return paths
}
