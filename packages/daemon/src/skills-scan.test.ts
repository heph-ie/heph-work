import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { listInstalledSkills } from "./skills-scan.js"

let homeDir: string
beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), "skills-scan-"))
})
afterEach(() => {
  rmSync(homeDir, { recursive: true, force: true })
})

function install(dir: string, fields: string) {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, "SKILL.md")
  writeFileSync(path, `---\n${fields}\n---\nname: ignored`)
  return path
}

it("reads quoted fields and sorts by skill name", () => {
  const path = install(
    join(homeDir, ".gemini/config/skills/tool"),
    `name: 'Alpha'
description: "  Run: checks  "`,
  )
  install(join(homeDir, ".gemini/antigravity-cli/skills/a"), "name: Zebra")
  expect(listInstalledSkills({ homeDir })).toEqual([
    { name: "Alpha", description: "Run: checks", source: "user", path },
    expect.objectContaining({ name: "Zebra" }),
  ])
})

it("prefers workspace skills across case differences", () => {
  const workspaceRoot = join(homeDir, "project")
  install(join(homeDir, ".agents/skills/a"), "name: test")
  const path = install(join(workspaceRoot, ".claude/skills/b"), "name: Test")
  expect(listInstalledSkills({ workspaceRoot, homeDir })).toEqual([
    { name: "Test", description: "", source: "workspace", path },
  ])
})

it("uses the linked folder name and limits descriptions", () => {
  const target = join(homeDir, "target")
  install(target, `description: ${"a".repeat(200)}`)
  const dir = join(homeDir, "extra")
  mkdirSync(dir)
  symlinkSync(target, join(dir, "alias"), "junction")
  expect(
    listInstalledSkills({ homeDir, extraRoots: [{ dir, source: "user" }] }),
  ).toEqual([
    expect.objectContaining({ name: "alias", description: "a".repeat(160) }),
  ])
})

it("skips missing roots and directories without a direct SKILL.md", () => {
  install(join(homeDir, ".claude/skills/empty/nested"), "name: nested")
  expect(listInstalledSkills({ homeDir })).toEqual([])
})
