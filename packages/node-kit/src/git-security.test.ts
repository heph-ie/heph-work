import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { GitError, runGit } from "./git.js"

it("sanitizes successful Git diagnostics and remote URLs while preserving machine records", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "git-security-"))
  try {
    const secret = "git-output-canary"
    const url = `https://user:${secret}@test.example/team/repo.git?token=${secret}`
    await runGit(cwd, ["init", "-q"])
    await runGit(cwd, ["remote", "add", "origin", url])
    const result = await runGit(cwd, ["remote", "get-url", "origin"])
    expect(result.stdout).toContain("test.example/team/repo.git")
    expect(result.stdout).not.toContain(secret)
    const echo = await runGit(cwd, [
      "-c",
      `alias.echo=!echo Authorization: Bearer ${secret} >&2; echo password=${secret}`,
      "echo",
    ])
    expect(JSON.stringify(echo)).not.toContain(secret)
    const raw = await runGit(cwd, ["remote", "get-url", "origin"], {
      rawMachineOutput: true,
    })
    expect(raw.stdout.trim()).toBe(url)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

it("never reflects arbitrary arguments, stderr or stdout in Git failures", async () => {
  const secret = "git-error-canary"
  const error = await runGit(undefined, [
    "-c",
    `alias.broken=!echo ${secret}; echo ${secret} >&2; exit 12`,
    "broken",
  ]).catch((e) => e)
  expect(error).toBeInstanceOf(GitError)
  expect(error.exitCode).toBe(12)
  expect(error.stack + JSON.stringify(error)).not.toContain(secret)
})
