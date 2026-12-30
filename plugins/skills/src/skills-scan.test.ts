import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { listInstalledSkills, readSkillContent } from "./skills-scan.js"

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

it("reads quoted fields and sorts by skill name", async () => {
  const path = install(
    join(homeDir, ".gemini/config/skills/tool"),
    `name: 'Alpha'
description: "  Run: checks  "`,
  )
  install(join(homeDir, ".gemini/antigravity-cli/skills/a"), "name: Zebra")
  expect(await listInstalledSkills({ homeDir })).toEqual([
    { name: "Alpha", description: "Run: checks", source: "user", path },
    expect.objectContaining({ name: "Zebra" }),
  ])
})

it("prefers workspace skills across case differences", async () => {
  const workspaceRoot = join(homeDir, "project")
  install(join(homeDir, ".agents/skills/a"), "name: test")
  const path = install(join(workspaceRoot, ".claude/skills/b"), "name: Test")
  expect(await listInstalledSkills({ workspaceRoot, homeDir })).toEqual([
    { name: "Test", description: "", source: "workspace", path },
  ])
})

it("discovers Bot Home skills without following links outside the home", async () => {
  const workspaceRoot = join(homeDir, "bots", "alpha")
  const skills = join(workspaceRoot, "skills")
  const path = install(join(skills, "brief"), "name: Brief")
  const other = join(homeDir, "bots", "beta", "skills", "private")
  install(other, "name: Private")
  symlinkSync(other, join(skills, "escape"), "junction")
  const result = await listInstalledSkills({
    workspaceRoot,
    homeDir,
    canonicalPaths: true,
  })
  expect(result).toEqual([
    {
      name: "Brief",
      description: "",
      source: "workspace",
      path: realpathSync(path),
    },
  ])
  expect((await readSkillContent(result[0])).content).toContain("name: Brief")
})

it("uses the linked folder name and limits descriptions", async () => {
  const target = join(homeDir, "target")
  install(target, `description: ${"a".repeat(200)}`)
  const dir = join(homeDir, "extra")
  mkdirSync(dir)
  symlinkSync(target, join(dir, "alias"), "junction")
  expect(
    await listInstalledSkills({
      homeDir,
      extraRoots: [{ dir, source: "user" }],
    }),
  ).toEqual([
    expect.objectContaining({ name: "alias", description: "a".repeat(160) }),
  ])
})

it("skips missing roots and directories without a direct SKILL.md", async () => {
  install(join(homeDir, ".claude/skills/empty/nested"), "name: nested")
  expect(await listInstalledSkills({ homeDir })).toEqual([])
})

it("scans asynchronously and parses bounded YAML blocks and escapes", async () => {
  const root = join(homeDir, ".agents/skills")
  install(join(root, "a"), "description: >\n  one\n  two")
  install(join(root, "b"), "description: |\n  one\n  two")
  install(join(root, "c"), String.raw`description: "a \"quote\""`)
  install(join(root, "d"), `name: hidden\ndescription: ${"x".repeat(8192)}`)
  const scan = listInstalledSkills({ homeDir })
  expect(scan).toBeInstanceOf(Promise)
  expect((await scan).map((s) => [s.name, s.description])).toEqual([
    ["a", "one two"],
    ["b", "one\ntwo"],
    ["c", 'a "quote"'],
    ["d", ""],
  ])
})

it("rejects a skill replaced by a file symlink after discovery without leaking paths", async () => {
  const path = install(join(homeDir, ".agents/skills/example"), "name: Example")
  const [skill] = await listInstalledSkills({ homeDir, canonicalPaths: true })
  const secret = install(join(homeDir, "other"), "name: Secret")
  rmSync(path)
  symlinkSync(secret, path, "file")
  await expect(readSkillContent(skill)).rejects.toThrow(
    /^Unable to read skill$/,
  )
  expect(await listInstalledSkills({ homeDir })).toEqual([])
})
