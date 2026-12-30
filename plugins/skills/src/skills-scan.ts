import { readdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { isLexicallyContained, readVerifiedUtf8Prefix } from "@heph/node-kit/fs"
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

export function readSkillContent(skill: InstalledSkill) {
  return readVerifiedUtf8Prefix(skill.path, 24 * 1024).catch(() => {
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
    for (const provider of [".agents", ".claude", ""]) {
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
        if (
          source === "workspace" &&
          workspace &&
          !isLexicallyContained(workspace, path)
        )
          continue
        const fields = metadata(
          (await readVerifiedUtf8Prefix(path, 8192)).content,
        )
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
