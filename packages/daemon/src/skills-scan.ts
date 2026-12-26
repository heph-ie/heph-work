import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export interface InstalledSkill {
  name: string
  description: string
  source: "workspace" | "user"
  path: string
}

export interface ListSkillsOptions {
  workspaceRoot?: string
  homeDir?: string
  /** Optional override list of skill root directories for testing. */
  extraRoots?: Array<{ dir: string; source: "workspace" | "user" }>
}

function readHeader(path: string): string {
  const fd = openSync(path, "r")
  try {
    const buffer = Buffer.allocUnsafe(8192)
    const length = readSync(fd, buffer, 0, buffer.length, 0)
    return buffer.toString("utf8", 0, length)
  } finally {
    closeSync(fd)
  }
}

function metadata(header: string) {
  const fields = { name: "", description: "" }
  const lines = header.split(/\r?\n/)
  if (lines[0]?.trim() !== "---") return fields
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") return fields
    const match = /^(name|description):\s*(.*)$/.exec(line)
    if (!match) continue
    const [, key, value] = match
    if (key === "name" || key === "description") {
      fields[key] = (value ?? "")
        .trim()
        .replace(/^(["'])(.*)\1$/, "$2")
        .trim()
    }
  }
  return { name: "", description: "" }
}

export function listInstalledSkills(
  opts: ListSkillsOptions = {},
): InstalledSkill[] {
  const home = opts.homeDir ?? homedir()
  const roots: NonNullable<ListSkillsOptions["extraRoots"]> = []
  if (opts.workspaceRoot) {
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
      children = readdirSync(dir)
    } catch {
      continue
    }
    for (const folder of children) {
      try {
        const child = join(dir, folder)
        if (!statSync(child).isDirectory()) continue
        const path = join(child, "SKILL.md")
        if (!statSync(path).isFile()) continue
        const fields = metadata(readHeader(path))
        const name = fields.name || folder
        const key = name.toLowerCase()
        if (skills.has(key)) continue
        skills.set(key, {
          name,
          description: Array.from(fields.description).slice(0, 160).join(""),
          source,
          path,
        })
      } catch {
        // Ignore unreadable entries and broken symlinks.
      }
    }
  }
  return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name))
}
