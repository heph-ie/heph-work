import { constants } from "node:fs"
import { lstat, open, readdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, relative, sep } from "node:path"
import { parse } from "yaml"
import { z } from "zod/v4"

export interface InstalledSkill {
  name: string
  description: string
  source: "workspace" | "user"
  path: string
}

export interface ListSkillsOptions {
  workspaceRoot?: string
  homeDir?: string
  canonicalPaths?: boolean
  /** Optional override list of skill root directories for testing. */
  extraRoots?: Array<{ dir: string; source: "workspace" | "user" }>
}

function inside(root: string, path: string) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)
}

async function readPrefix(path: string, limit: number) {
  const file = await open(
    path,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  )
  try {
    if (!(await file.stat()).isFile() || (await realpath(path)) !== path)
      throw new Error("Invalid skill file")
    const buffer = Buffer.allocUnsafe(limit + 1)
    let count = 0
    while (count < buffer.length) {
      const { bytesRead } = await file.read(
        buffer,
        count,
        buffer.length - count,
      )
      if (!bytesRead) break
      count += bytesRead
    }
    const truncated = count > limit
    // Streaming leaves an incomplete final code point out of a clipped prefix.
    const content = new TextDecoder("utf-8", { fatal: true }).decode(
      buffer.subarray(0, Math.min(count, limit)),
      { stream: truncated },
    )
    return { content, truncated }
  } finally {
    await file.close()
  }
}

export function readSkillContent(skill: InstalledSkill) {
  return readPrefix(skill.path, 24 * 1024).catch(() => {
    throw new Error("Unable to read skill")
  })
}

const frontmatter = z.object({
  name: z.string().trim().catch(""),
  description: z.string().trim().catch(""),
})

function metadata(header: string) {
  const empty = { name: "", description: "" }
  const block = /^---[ \t]*\r?\n([\s\S]*?)\n---[ \t]*(?:\r?\n|$)/.exec(header)
  if (!block) return empty
  try {
    const fields = frontmatter.safeParse(
      parse(block[1], { maxAliasCount: 0, logLevel: "error" }),
    )
    return fields.success ? fields.data : empty
  } catch {
    return empty
  }
}

export async function listInstalledSkills(
  opts: ListSkillsOptions = {},
): Promise<InstalledSkill[]> {
  const home = opts.homeDir ?? homedir()
  const roots: NonNullable<ListSkillsOptions["extraRoots"]> = []
  const workspace = opts.workspaceRoot
    ? await realpath(opts.workspaceRoot).catch(() => undefined)
    : undefined
  if (workspace && opts.workspaceRoot) {
    for (const provider of [".agents", ".claude"]) {
      roots.push({
        dir: join(opts.workspaceRoot, provider, "skills"),
        source: "workspace",
      })
    }
  }
  for (const provider of [
    ".agents",
    ".claude",
    ".gemini/antigravity-cli",
    ".gemini/config",
  ]) {
    roots.push({ dir: join(home, provider, "skills"), source: "user" })
  }
  roots.push(...(opts.extraRoots ?? []))
  const skills = new Map<string, InstalledSkill>()
  for (const { dir, source } of roots) {
    let children: string[]
    try {
      children = await readdir(dir)
    } catch {
      continue
    }
    for (const folder of children) {
      try {
        const child = join(dir, folder)
        const path = join(await realpath(child), "SKILL.md")
        // Workspace checkouts can contain links to other projects or private files.
        if (source === "workspace" && workspace && !inside(workspace, path))
          continue
        if (!(await lstat(path)).isFile()) continue
        const fields = metadata((await readPrefix(path, 8192)).content)
        const name = fields.name || folder
        const key = name.toLowerCase()
        if (
          skills.has(key) &&
          (source === "user" || skills.get(key)?.source === "workspace")
        )
          continue
        skills.set(key, {
          name,
          description: Array.from(fields.description).slice(0, 160).join(""),
          source,
          path: opts.canonicalPaths ? path : join(child, "SKILL.md"),
        })
      } catch {
        // Ignore unreadable entries and broken symlinks.
      }
    }
  }
  return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name))
}
