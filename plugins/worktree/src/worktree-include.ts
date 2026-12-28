import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  opendirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitError, runGit } from "@heph/node-kit/git"
import { readProjectFile } from "./project-config.js"

const MAX_ENTRIES = 50_000
const MAX_BYTES = 2 * 1024 ** 3

function normalize(raw: string) {
  if (/^[\\/]|^[a-z]:|\0/i.test(raw)) return
  const parts = raw
    .replaceAll("\\", "/")
    .split("/")
    .filter((p) => p && p !== ".")
  if (!parts.length || parts.some((p) => p === ".." || /^\.git[. ]*$/i.test(p)))
    return
  const path = parts.join("/")
  if (/^\.heph(?:\/worktrees(?:\/|$)|$)/i.test(path)) return
  return path
}

export function readWorktreeInclude(root: string) {
  const { present, text, warnings } = readProjectFile(root, ".worktreeinclude")
  const patterns = new Set<string>()
  for (const line of text?.split(/\r?\n/) ?? []) {
    const raw = line.trim()
    if (!raw || raw.startsWith("#")) continue
    const negative = raw.startsWith("!")
    const path = normalize(negative ? raw.slice(1) : raw)
    if (!path) {
      if (warnings.length < 20)
        warnings.push(`Unsafe .worktreeinclude path: ${raw.slice(0, 120)}`)
      continue
    }
    const pattern =
      (negative ? "!" : "") + path + (raw.endsWith("/") ? "/" : "")
    // The last matching Git pattern wins, even across repeated rules.
    patterns.delete(pattern)
    patterns.add(pattern)
  }
  return { present, patterns: [...patterns], warnings }
}

function entry(path: string) {
  return lstatSync(path, { throwIfNoEntry: false })
}

// Validate each component before descending. Never follow a checkout symlink,
// including one pointing into a previously shared directory.
function directory(
  root: string,
  path: string,
  create?: (path: string) => void,
) {
  if (!entry(root)?.isDirectory()) return false
  let current = root
  for (const part of path.split("/")) {
    if (!part) continue
    current = join(current, part)
    if (create && !entry(current)) create(current)
    if (!entry(current)?.isDirectory() || entry(join(current, ".git")))
      return false
  }
  return true
}

function vacant(
  root: string,
  path: string,
  create: (path: string) => void = mkdirSync,
) {
  return (
    directory(root, path.split("/").slice(0, -1).join("/"), create) &&
    !entry(join(root, path))
  )
}

// NUL framing keeps unusual filenames literal. Git returns 1 for zero matches.
async function ignored(root: string, paths: string[], isolated = false) {
  if (!paths.length) return new Set<string>()
  const opts = isolated ? ["-c", "core.excludesFile="] : []
  try {
    const { stdout } = await runGit(
      root,
      [...opts, "check-ignore", "--stdin", "-z"],
      {
        stdin: paths.map((path) => `./${path}\0`).join(""),
        timeoutMs: 30000,
      },
    )
    return new Set(
      stdout
        .split("\0")
        .filter(Boolean)
        .map((path) => path.slice(2)),
    )
  } catch (error) {
    if (error instanceof GitError && !error.stderr && !error.stdout)
      return new Set<string>()
    throw error
  }
}

export async function applySharedDirectories(
  primaryRoot: string,
  worktreePath: string,
  dirs: readonly string[],
) {
  const warnings: string[] = []
  const paths = new Set<string>()
  for (const raw of dirs) {
    const path = normalize(raw)
    if (!path) {
      if (warnings.length < 20)
        warnings.push(`Unsafe shared directory: ${raw.slice(0, 120)}`)
    } else {
      try {
        if (directory(primaryRoot, path)) paths.add(path)
        else if (warnings.length < 20)
          warnings.push(`Unavailable shared directory: ${path}`)
      } catch {
        if (warnings.length < 20) warnings.push(`Cannot inspect ${path}`)
      }
    }
  }
  for (const path of await ignored(primaryRoot, [...paths])) {
    try {
      if (directory(primaryRoot, path) && vacant(worktreePath, path))
        symlinkSync(
          join(primaryRoot, path),
          join(worktreePath, path),
          process.platform === "win32" ? "junction" : "dir",
        )
    } catch {
      if (warnings.length < 20) warnings.push(`Cannot share ${path}`)
    }
  }
  return { warnings }
}

function candidates(
  root: string,
  literals: Set<string>,
  globs: string[],
  warnings: string[],
) {
  const files = new Set<string>()
  const dependencies = globs.some((pattern) =>
    pattern.split("/").includes("node_modules"),
  )
  let remaining = MAX_ENTRIES
  function visit(path: string, depth: number, literal = false) {
    if (--remaining < 0 || depth > 128) return
    const src = join(root, path)
    const stat = entry(src)
    if (stat?.isFile()) {
      files.add(path)
      return
    }
    if (!stat?.isDirectory() || (path && entry(join(src, ".git")))) return
    const dir = opendirSync(src)
    try {
      while (remaining >= 0) {
        const child = dir.readSync()
        if (!child) break
        if (!literal && !dependencies && child.name === "node_modules") continue
        const rel = path ? `${path}/${child.name}` : child.name
        if (normalize(rel) === rel) visit(rel, depth + 1, literal)
      }
    } finally {
      dir.closeSync()
    }
  }
  for (const path of literals) {
    if (remaining < 0) break
    if (directory(root, path.split("/").slice(0, -1).join("/")))
      visit(path, 0, true)
  }
  if (globs.length && remaining >= 0) visit("", 0)
  if (remaining < 0)
    warnings.push(".worktreeinclude scan reached 50,000 entries")
  return [...files]
}

// Match in an empty repo so the primary checkout's ignore rules and the
// include patterns remain independent. Git handles **, negation and dotfiles.
async function matchPatterns(paths: string[], patterns: string[]) {
  const temp = mkdtempSync(join(tmpdir(), "heph-include-"))
  try {
    await runGit(temp, ["init", "--quiet", "--template="])
    writeFileSync(join(temp, ".gitignore"), `${patterns.join("\n")}\n`)
    return await ignored(temp, paths, true)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function copy(src: string, dst: string) {
  try {
    copyFileSync(src, dst, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  } catch (error) {
    if (
      !["EXDEV", "ENOTSUP", "ENOSYS"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      throw error
    copyFileSync(src, dst, constants.COPYFILE_EXCL)
  }
}

export async function applyWorktreeInclude(
  primaryRoot: string,
  worktreePath: string,
) {
  const { patterns, warnings } = readWorktreeInclude(primaryRoot)
  const copied: string[] = []
  const literals = new Set<string>()
  const globs: string[] = []
  for (const pattern of patterns) {
    if (pattern.startsWith("!") || /[*?[]/.test(pattern)) globs.push(pattern)
    else literals.add(pattern.replace(/\/$/, ""))
  }
  const files = candidates(primaryRoot, literals, globs, warnings)
  const eligible = [...(await ignored(primaryRoot, files))]
  const matches = globs.length
    ? await matchPatterns(eligible, globs)
    : new Set<string>()
  let entries = MAX_ENTRIES
  function createParent(path: string) {
    if (entries <= 1) throw new Error("Entry limit reached")
    mkdirSync(path)
    entries--
  }
  let remaining = MAX_BYTES
  for (const path of eligible) {
    const parts = path.split("/")
    if (
      !matches.has(path) &&
      !parts.some((_, i) => literals.has(parts.slice(0, i + 1).join("/")))
    )
      continue
    try {
      const src = join(primaryRoot, path)
      if (!directory(primaryRoot, parts.slice(0, -1).join("/"))) continue
      const stat = entry(src)
      if (!stat?.isFile()) continue
      if (stat.size > remaining) {
        if (warnings.length < 20)
          warnings.push(`Skipping ${path}: 2 GiB copy limit`)
        continue
      }
      if (entries <= 0) break
      if (!vacant(worktreePath, path, createParent)) continue
      entries--
      copy(src, join(worktreePath, path))
      remaining -= stat.size
      copied.push(path)
    } catch {
      if (warnings.length < 20) warnings.push(`Cannot copy ${path}`)
    }
  }
  return { copied, warnings }
}
