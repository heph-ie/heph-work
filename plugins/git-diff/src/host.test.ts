import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  createSandboxedHostContext,
  type HostContext,
  PathWriteLock,
} from "@heph/kernel"
import { runGit } from "@heph/node-kit/git"
import type { RpcMethodSpec } from "@heph/plugin-sdk/host"
import { afterEach, describe, expect, it, vi } from "vitest"
import register from "./host.js"

const tmpDirs: string[] = []

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

function tmpFile(dir: string, name: string, content: Buffer | string): string {
  const file = path.join(dir, name)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

async function git(cwd: string, args: string[]): Promise<string> {
  return (
    await runGit(cwd, [
      "-c",
      "user.email=heph@test",
      "-c",
      "user.name=heph-test",
      ...args,
    ])
  ).stdout
}

async function initFixtureRepo(root: string): Promise<string> {
  const repo = path.join(root, "repo")
  mkdirSync(path.join(repo, "src"), { recursive: true })
  writeFileSync(path.join(repo, "src", "app.ts"), "export const v = 1\n")
  await git(repo, ["-c", "init.defaultBranch=main", "init"])
  await git(repo, ["config", "user.name", "test"])
  await git(repo, ["config", "user.email", "test@test"])
  await git(repo, ["add", "-A"])
  await git(repo, ["commit", "-m", "init"])
  return repo
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function delivery() {
  const root = tmpDir("heph-delivery-")
  const repo = realpathSync(await initFixtureRepo(root))
  const methods = new Map<string, RpcMethodSpec>()
  const scope = {
    locks: new PathWriteLock(),
    rpc: {
      register(spec: RpcMethodSpec) {
        methods.set(spec.method, spec)
      },
      async dispatch(method: string, params: unknown) {
        const spec = methods.get(method)
        if (!spec) throw new Error(`Missing method ${method}`)
        return spec.handler(
          spec.inputSchema ? spec.inputSchema.parse(params) : params,
        )
      },
    },
  }
  register(
    createSandboxedHostContext(scope as unknown as HostContext, {
      pluginId: "heph.git-diff",
      permissions: new Set(["rpc", "locks"]),
    }),
  )
  return {
    repo,
    root,
    scope,
    call: (name: string, args: Record<string, unknown> = {}) =>
      scope.rpc.dispatch(`worktree.${name}`, { worktreePath: repo, ...args }),
  }
}
describe("Git delivery", () => {
  it.each(["discard", "commit"])(
    "queues %s behind a native writer",
    async (method) => {
      const { repo, scope, call } = await delivery()
      const file = tmpFile(repo, "pending", "edit")
      const release = await scope.locks.acquire(repo, "turn")
      const acquire = vi.spyOn(scope.locks, "acquire")
      const pending = call(
        method,
        method === "discard"
          ? { paths: ["pending"] }
          : { message: "queued", stageAll: true },
      )
      try {
        await vi.waitFor(() =>
          expect(acquire).toHaveBeenCalledWith(repo, `worktree.${method}`),
        )
        expect(scope.locks.describe(repo)).toBe("turn")
        expect(existsSync(file)).toBe(true)
        expect(await git(repo, ["log", "-1", "--format=%s"])).toBe("init\n")
      } finally {
        release()
      }
      await pending
      expect(scope.locks.describe(repo)).toBeUndefined()
      if (method === "discard") expect(existsSync(file)).toBe(false)
      else
        expect(await git(repo, ["log", "-1", "--format=%s"])).toBe("queued\n")
    },
  )
  it("diffs tracked and new files without changing the live index or exposing ignored and oversized files", async () => {
    const { repo, call } = await delivery()
    const index = path.join(repo, ".git", "index")
    const before = readFileSync(index)
    tmpFile(repo, "src/app.ts", "export const v = 42\n")
    tmpFile(repo, "notes/new.ts", "export const fresh = true\n")
    tmpFile(repo, ".gitignore", "dist/\n")
    tmpFile(repo, "dist/bundle.js", "ignored")
    tmpFile(repo, "big.bin", Buffer.alloc(5 * 1024 * 1024, 7))
    const diff = await call("diff")
    expect(diff).toContain("@@")
    expect(diff).toContain("b/src/app.ts")
    expect(diff).toContain("b/notes/new.ts")
    expect(diff).toContain("export const v = 42")
    expect(diff).not.toContain("dist/bundle.js")
    expect(diff).not.toContain("big.bin")
    expect(readFileSync(index)).toEqual(before)
  })
  it("compares managed worktrees to their stored branch point unless overridden", async () => {
    const { repo, root, scope, call } = await delivery()
    const worktreePath = path.join(root, ".heph", "worktrees", "child")
    await git(repo, ["worktree", "add", "-b", "child", worktreePath])
    const baseRef = (await git(repo, ["rev-parse", "HEAD"])).trim()
    scope.rpc.register({
      method: "workspace.list",
      handler: () => [{ id: "ws" }],
    })
    scope.rpc.register({
      method: "worktree.listByWorkspace",
      handler: () => [{ path: worktreePath, status: "active", baseRef }],
    })
    tmpFile(worktreePath, "added", "content")
    await call("commit", { worktreePath, message: "child", stageAll: true })
    expect(await call("diff", { worktreePath })).toContain("b/added")
    expect(await call("diff", { worktreePath, baseRef: "HEAD" })).toBe("")
  })
  it("reports both sides of the index and discards only selected edits", async () => {
    const { repo, root, call } = await delivery()
    const file = "src/app.ts"
    tmpFile(repo, file, "staged\n")
    tmpFile(repo, "other", "keep")
    await call("stage", { paths: [file] })
    tmpFile(repo, file, "working\nextra\n")
    expect(await git(repo, ["show", `:${file}`])).toBe("staged\n")
    symlinkSync(root, path.join(repo, "link"))
    for (const bad of [
      "../outside",
      "src/../other",
      ".git/config",
      path.join(root, "outside"),
      "link/outside",
      ":(glob)**",
      ".",
    ]) {
      for (const method of ["stage", "unstage", "discard"])
        await expect(call(method, { paths: [bad] })).rejects.toThrow()
    }
    await expect(call("discard", { paths: [] })).rejects.toThrow()
    tmpFile(repo, "*", "literal")
    await call("discard", { paths: [file, "*"] })
    expect(readFileSync(path.join(repo, file), "utf8")).toBe("staged\n")
    expect(existsSync(path.join(repo, "*"))).toBe(false)
    expect(existsSync(path.join(repo, "other"))).toBe(true)
    await call("unstage", { paths: [file] })
    expect(await git(repo, ["diff", "--cached"])).toBe("")
  })
  it("unstages on unborn HEAD without deleting files", async () => {
    const { root, call } = await delivery()
    const worktreePath = path.join(root, "new")
    await git(root, ["init", worktreePath])
    tmpFile(worktreePath, "a", "1")
    tmpFile(worktreePath, "b", "2")
    await call("stage", { worktreePath, paths: [] })
    tmpFile(worktreePath, "a", "3")
    await call("unstage", { worktreePath, paths: ["a"] })
    expect(await git(worktreePath, ["ls-files"])).toBe("b\n")
    expect(readFileSync(path.join(worktreePath, "a"), "utf8")).toBe("3")
    await call("unstage", { worktreePath })
    expect(await git(worktreePath, ["ls-files"])).toBe("")
    expect(readFileSync(path.join(worktreePath, "b"), "utf8")).toBe("2")
  })
  it("commits and pushes to a bare origin", async () => {
    const { repo, root, call } = await delivery()
    tmpFile(repo, "a", "1")
    await expect(
      call("commit", { message: " ", stageAll: true }),
    ).rejects.toThrow()
    expect(await call("push")).toMatchObject({ ok: false })
    const remote = path.join(root, "remote")
    await git(root, ["init", "--bare", remote])
    await git(repo, ["remote", "add", "origin", remote])
    expect(
      await call("commit", { message: "  test  ", stageAll: true }),
    ).toMatchObject({
      branch: "main",
      summary: "test",
      sha: expect.any(String),
    })
    expect(await call("push", { setUpstream: true })).toMatchObject({
      ok: true,
      remote: "origin",
    })
    tmpFile(repo, "a", "2")
    await call("commit", { message: "next", stageAll: true })
    expect(await git(repo, ["status", "--branch", "--porcelain"])).toContain(
      "origin/main [ahead 1]",
    )
    expect(await call("push")).toMatchObject({ ok: true })
    expect(await git(remote, ["rev-parse", "main"])).toBe(
      await git(repo, ["rev-parse", "HEAD"]),
    )
  })
  it.each([false, true])(
    "merges and aborts conflicts, squash=%s",
    async (squash) => {
      const { repo, root, call } = await delivery()
      const worktreePath = path.join(root, "child")
      await git(repo, ["worktree", "add", "-b", "child", worktreePath])
      tmpFile(worktreePath, "added", "child")
      await call("commit", { worktreePath, message: "child", stageAll: true })
      expect(await call("merge", { worktreePath, squash })).toMatchObject({
        ok: true,
        targetBranch: "main",
        mergedBranch: "child",
        sha: expect.any(String),
      })
      expect(readFileSync(path.join(repo, "added"), "utf8")).toBe("child")
      for (const dir of [repo, worktreePath]) {
        tmpFile(dir, "src/app.ts", dir)
        await call("commit", {
          worktreePath: dir,
          message: "edit",
          stageAll: true,
        })
      }
      expect(await call("merge", { worktreePath, squash })).toMatchObject({
        ok: false,
        conflicts: ["src/app.ts"],
      })
      expect(await git(repo, ["status", "--porcelain"])).toBe("")
      await expect(
        git(repo, ["rev-parse", "--verify", "MERGE_HEAD"]),
      ).rejects.toThrow()
    },
    15000,
  )
  it("merges to a named local target without moving main", async () => {
    const { repo, root, call } = await delivery()
    const worktreePath = path.join(root, "other")
    await git(repo, ["branch", "release"])
    await git(repo, ["worktree", "add", "-b", "other", worktreePath])
    tmpFile(worktreePath, "new", "content")
    await call("commit", { worktreePath, message: "update", stageAll: true })
    tmpFile(repo, "dirty", "keep")
    expect(
      await call("merge", { worktreePath, targetBranch: "release" }),
    ).toMatchObject({ ok: false })
    rmSync(path.join(repo, "dirty"))
    expect(
      await call("merge", { worktreePath, targetBranch: "release" }),
    ).toMatchObject({ ok: true })
    expect(await git(repo, ["show", "release:new"])).toBe("content")
    expect(await git(repo, ["branch", "--show-current"])).toBe("main\n")
    expect(existsSync(path.join(repo, "new"))).toBe(false)
  })
  it("computes unified diff even when inherited TMPDIR no longer exists", async () => {
    const { repo, root, call } = await delivery()
    tmpFile(repo, "src/app.ts", "updated\n")
    const missingTmp = path.join(root, "deleted-parent", "ephemeral-tmp")
    const prevTmp = process.env.TMPDIR
    process.env.TMPDIR = missingTmp
    try {
      const diff = (await call("diff")) as string
      expect(diff).toContain("+updated")
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = prevTmp
    }
  })
})
