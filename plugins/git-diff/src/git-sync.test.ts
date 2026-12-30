import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runGit } from "@heph/node-kit/git"
import { afterEach, expect, it, vi } from "vitest"
import { runSync } from "./git-sync.js"

const dirs: string[] = []
afterEach(() => {
  for (const root of dirs.splice(0))
    rmSync(root, { recursive: true, force: true })
})

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "heph-sync-"))
  dirs.push(root)
  const git = async (...args: string[]) =>
    (await runGit(root, args)).stdout.trim()
  await git("init", "-b", "main")
  await git("config", "user.email", "test@test")
  await git("config", "user.name", "test")
  const tracked = join(root, "tracked")
  writeFileSync(tracked, "base")
  await git("add", "tracked")
  await git("commit", "-m", "initial")
  const run = vi.fn((cwd: string, args: string[]) => runGit(cwd, args))
  const sync = (method: Parameters<typeof runSync>[1], raw: unknown = {}) =>
    runSync({ gitTransport: { run } }, method, root, "ws", raw)
  return { root, git, sync, run, tracked }
}

it("pushes the selected branch, fetches and fast-forwards via the bound transport", async () => {
  const { root, git, sync, run } = await fixture()
  const bare = join(root, ".git", "test-remote")
  await git("init", "--bare", "-b", "main", bare)
  await git("remote", "add", "custom", bare)
  expect(
    await sync("push", {
      remote: "custom",
      branch: "main",
      accountId: "account",
      setUpstream: true,
    }),
  ).toMatchObject({ ok: true, branch: "main", remote: "custom" })
  expect(run).toHaveBeenCalledWith(root, expect.any(Array), {
    operation: "push",
    remote: "custom",
    accountId: "account",
    workspaceId: "ws",
  })
  await git("checkout", "-b", "other")
  await git("commit", "--allow-empty", "-m", "advance")
  await git("push", "custom", "HEAD:main")
  await git("checkout", "main")
  expect(await sync("fetch")).toMatchObject({ ok: true, remote: "custom" })
  expect(await sync("pull", { strategy: "ff-only" })).toMatchObject({
    ok: true,
    remote: "custom",
    branch: "main",
  })
  expect(await git("rev-parse", "HEAD")).toEqual(
    await git("rev-parse", "other"),
  )
  expect(run.mock.calls.map(([, args]) => args[0])).toEqual([
    "push",
    "fetch",
    "pull",
  ])
  await git("checkout", "other")
  await git("commit", "--allow-empty", "-m", "remote")
  await git("push", "custom", "HEAD:main")
  await git("checkout", "main")
  await git("commit", "--allow-empty", "-m", "local")
  const before = await git("rev-parse", "HEAD")
  expect(await sync("pull", { strategy: "ff-only" })).toMatchObject({
    ok: false,
  })
  expect(await git("rev-parse", "HEAD")).toEqual(before)
}, 15000)

it("rejects arbitrary remotes and forced refs, and sanitizes authentication and divergence failures", async () => {
  const { git, sync, run } = await fixture()
  await git("remote", "add", "origin", "https://example.invalid/owner/project")
  await expect(
    sync("fetch", { remote: "https://example.invalid/other" }),
  ).rejects.toThrow()
  await expect(sync("push", { branch: "+main:trunk" })).rejects.toThrow()
  await expect(sync("pull", { strategy: "rebase" })).rejects.toThrow()
  expect(await sync("push", { remote: "/tmp/unconfigured" })).toMatchObject({
    ok: false,
    code: "UNKNOWN_REMOTE",
  })
  expect(run).not.toHaveBeenCalled()
  for (const code of [
    "ACCOUNT_MISSING",
    "SECRET_UNAVAILABLE",
    "ACCOUNT_AMBIGUOUS",
    "AUTH_INVALID",
    "NON_FAST_FORWARD",
    "secret-canary",
  ]) {
    run.mockRejectedValueOnce(
      Object.assign(new Error("secret-canary"), { code }),
    )
    const result = await sync("pull", { strategy: "ff-only" })
    expect(result).toMatchObject({
      ok: false,
      code: code === "secret-canary" ? "GIT_FAILED" : code,
    })
    expect(JSON.stringify(result)).not.toContain("secret-canary")
    if (code === "NON_FAST_FORWARD")
      expect(result).toMatchObject({
        error: expect.stringContaining("diverged"),
      })
  }
})

it("applies by immutable stash OID, defaults to keeping it, then pops the selected entry only", async () => {
  const { root, tracked, sync, git } = await fixture()
  const added = join(root, "added")
  writeFileSync(added, "extra")
  writeFileSync(tracked, "first")
  const first = await sync("stash", {
    message: "first subject",
    includeUntracked: true,
  })
  expect(first).toMatchObject({ ok: true, stashOid: expect.any(String) })
  if (!("stashOid" in first)) throw new Error("Expected stash")
  const { stashOid } = first
  expect(existsSync(added)).toBe(false)
  writeFileSync(tracked, "second")
  await sync("stash")
  expect(await sync("stashList")).toMatchObject([
    {},
    {
      stashOid,
      subject: expect.stringContaining("first subject"),
      timestamp: expect.any(Number),
    },
  ])
  expect(await sync("unstash", { stashOid })).toMatchObject({
    applied: true,
    dropped: false,
  })
  expect(readFileSync(added, "utf8")).toBe("extra")
  expect(readFileSync(tracked, "utf8")).toBe("first")
  expect(await sync("stashList")).toHaveLength(2)
  await git("restore", "tracked")
  rmSync(added)
  expect(await sync("unstash", { stashOid, mode: "pop" })).toMatchObject({
    applied: true,
    dropped: true,
  })
  expect(await sync("stashList")).toHaveLength(1)
  await expect(sync("unstash", { stashOid })).rejects.toThrow(
    "no longer exists",
  )
})

it("keeps the stash on apply conflicts", async () => {
  const { tracked, sync, git } = await fixture()
  writeFileSync(tracked, "one")
  const first = await sync("stash")
  writeFileSync(tracked, "two")
  await git("commit", "-am", "conflict")
  await expect(sync("unstash", { ...first, mode: "pop" })).rejects.toThrow()
  expect(await sync("stashList")).toHaveLength(1)
})

it("merges only the reviewed SHA and rejects dirty targets", async () => {
  const { git, sync, tracked } = await fixture()
  await git("checkout", "-b", "feature")
  await git("commit", "--allow-empty", "-m", "feature")
  const sha = await git("rev-parse", "HEAD")
  await git("checkout", "main")
  const expectedTargetSha = await git("rev-parse", "HEAD")
  expect(
    await sync("mergeBranch", {
      expectedTargetSha,
      expectedSourceSha: sha,
      sourceRef: "feature",
      expectedTargetBranch: "another",
      strategy: "merge",
    }),
  ).toMatchObject({ ok: false, code: "STALE_REVIEW" })
  const merge = (expectedSourceSha: string) =>
    sync("mergeBranch", {
      expectedSourceSha,
      expectedTargetBranch: "main",
      expectedTargetSha,
      sourceRef: "feature",
      strategy: "ff-only",
    })
  expect(await merge(await git("rev-parse", "HEAD"))).toMatchObject({
    ok: false,
    code: "STALE_REVIEW",
    actualSourceSha: sha,
  })
  writeFileSync(tracked, "dirty")
  await expect(merge(sha)).rejects.toThrow("clean")
  await git("restore", "tracked")
  expect(await merge(sha)).toMatchObject({ ok: true, sha })
})

it("requires the reviewed destination and refuses a new HEAD on the same branch", async () => {
  const { git, sync } = await fixture()
  const expectedTargetSha = await git("rev-parse", "main")
  await git("switch", "-c", "feature")
  await git("commit", "--allow-empty", "-m", "feature")
  const input = {
    sourceRef: "refs/heads/feature",
    expectedSourceSha: await git("rev-parse", "HEAD"),
    expectedTargetBranch: "main",
    strategy: "merge",
  }
  await git("switch", "main")
  await expect(sync("mergeBranch", input)).rejects.toThrow("expectedTargetSha")
  await git("commit", "--allow-empty", "-m", "advance main")
  const actualTargetSha = await git("rev-parse", "HEAD")
  expect(
    await sync("mergeBranch", { ...input, expectedTargetSha }),
  ).toMatchObject({
    ok: false,
    code: "STALE_REVIEW",
    actualTargetSha,
  })
  expect(await git("rev-parse", "HEAD")).toBe(actualTargetSha)
})

it.each(["push", "pull"] as const)(
  "rejects a stale %s target before transport dispatch",
  async (operation) => {
    const { git, sync, run } = await fixture()
    await git(
      "remote",
      "add",
      "origin",
      "https://example.invalid/owner/project",
    )
    const review = {
      expectedBranch: "main",
      expectedRemote: "origin",
      expectedHead: await git("rev-parse", "HEAD"),
      strategy: "ff-only",
    }
    const stale = { ok: false, code: "STALE_REVIEW" }
    await git("switch", "-c", "other")
    expect(await sync(operation, review)).toEqual(stale)
    await git("switch", "main")
    await git("commit", "--allow-empty", "-m", "advance")
    expect(await sync(operation, review)).toEqual(stale)
    review.expectedHead = await git("rev-parse", "HEAD")
    await git("remote", "rename", "origin", "renamed")
    expect(await sync(operation, { ...review, remote: "renamed" })).toEqual(
      stale,
    )
    expect(await sync(operation, review)).toEqual(stale)
    expect(run).not.toHaveBeenCalled()
    await git("remote", "rename", "renamed", "origin")
    run.mockRejectedValueOnce({ code: "TIMEOUT" })
    expect(await sync(operation, review)).toMatchObject({ code: "TIMEOUT" })
    expect(run).toHaveBeenCalledTimes(1)
  },
)

it.each([true, false])(
  "leaves a clean tree after a squash (conflict=%s)",
  async (conflict) => {
    const { git, tracked, sync } = await fixture()
    await git("switch", "-c", "feature")
    writeFileSync(tracked, "feature")
    await git("commit", "-am", "feature")
    const expectedSourceSha = await git("rev-parse", "HEAD")
    await git("switch", "main")
    if (conflict) {
      writeFileSync(tracked, "main")
      await git("commit", "-am", "main")
    }
    const before = await git("rev-parse", "HEAD")
    const result = sync("mergeBranch", {
      sourceRef: "feature",
      expectedSourceSha,
      expectedTargetBranch: "main",
      expectedTargetSha: before,
      strategy: "squash",
    })
    if (conflict) {
      await expect(result).rejects.toThrow()
      expect(await git("rev-parse", "HEAD")).toBe(before)
      expect(readFileSync(tracked, "utf8")).toBe("main")
    } else {
      expect(await result).toMatchObject({
        ok: true,
        sourceSha: expectedSourceSha,
      })
      expect(await git("rev-parse", "HEAD^")).toBe(before)
      expect(await git("show", "HEAD:tracked")).toBe("feature")
    }
    expect(await git("status", "--porcelain")).toBe("")
  },
)
