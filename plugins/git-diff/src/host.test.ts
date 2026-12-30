import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  createPluginStorage,
  createSandboxedHostContext,
  type HostContext,
  PathWriteLock,
} from "@heph/kernel"
import { getGitStatus, runGit } from "@heph/node-kit/git"
import type {
  AgentToolCallerContext,
  AgentToolSpec,
  RpcMethodSpec,
} from "@heph/plugin-sdk/host"
import { afterEach, describe, expect, it, vi } from "vitest"
import manifest from "../heph-plugin.json" with { type: "json" }
import type { Annotation } from "./annotations-store.js"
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

function createHost(root: string) {
  const tools = new Map<string, AgentToolSpec>()
  const methods = new Map<string, RpcMethodSpec>()
  const scope = {
    storageFor: (id: string) => createPluginStorage(root, id),
    agentTools: {
      register(spec: AgentToolSpec) {
        tools.set(spec.name, spec)
      },
    },
    locks: new PathWriteLock(),
    http: { register: vi.fn() },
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
  const sandbox = createSandboxedHostContext(scope as unknown as HostContext, {
    pluginId: manifest.id,
    permissions: new Set(manifest.permissions),
  })
  sandbox.gitTransport = { run: runGit }
  register(sandbox)
  return { scope, tools }
}

async function delivery() {
  const root = tmpDir("heph-delivery-")
  const repo = realpathSync(await initFixtureRepo(root))
  const { scope } = createHost(root)
  scope.rpc.register({
    method: "workspace.resolveRoot",
    handler: (params) => ({
      workspaceId: "ws",
      rootPath: (params as { worktreePath: string }).worktreePath,
    }),
  })
  const call = (name: string, args: Record<string, unknown> = {}) =>
    scope.rpc.dispatch(`worktree.${name}`, { worktreePath: repo, ...args })
  return {
    repo,
    root,
    scope,
    call,
    async reviewed(paths: string[], worktreePath = repo) {
      const { discardReviews } = (await call("diff", { worktreePath })) as {
        discardReviews: { path: string; reviewToken: string }[]
      }
      expect(discardReviews).toEqual(
        expect.arrayContaining(
          paths.map((path) => ({ path, reviewToken: expect.any(String) })),
        ),
      )
      return discardReviews.filter((file) => paths.includes(file.path))
    },
  }
}
async function commitInput(
  worktreePath: string,
  message: string,
  mode: "staged" | "tracked" = "staged",
) {
  const { snapshotFingerprint } = await getGitStatus(worktreePath)
  return { worktreePath, message, mode, expectedSnapshot: snapshotFingerprint }
}
describe("Git delivery", () => {
  it.each(["pull", "push"])(
    "revalidates %s after waiting for the checkout lock",
    async (method) => {
      const { repo, scope, call } = await delivery()
      const release = await scope.locks.acquire(repo, "writer")
      const acquire = vi.spyOn(scope.locks, "withWriteLocks")
      const pending = call(method, {
        expectedBranch: "main",
        strategy: "ff-only",
      })
      try {
        await vi.waitFor(() =>
          expect(acquire).toHaveBeenCalledWith(
            expect.arrayContaining([repo]),
            `worktree.${method}`,
            expect.any(Function),
          ),
        )
        await git(repo, ["switch", "-c", "moved"])
      } finally {
        release()
      }
      expect(await pending).toEqual({ ok: false, code: "STALE_REVIEW" })
    },
  )
  it("revalidates the merge destination after a queued write advances HEAD", async () => {
    const { repo, scope, call } = await delivery()
    const base = (await git(repo, ["rev-parse", "HEAD"])).trim()
    await git(repo, ["branch", "feature"])
    const release = await scope.locks.acquire(repo, "writer")
    const acquire = vi.spyOn(scope.locks, "withWriteLocks")
    const pending = call("mergeBranch", {
      sourceRef: "refs/heads/feature",
      expectedSourceSha: base,
      expectedTargetBranch: "main",
      expectedTargetSha: base,
      strategy: "merge",
    })
    try {
      await vi.waitFor(() =>
        expect(acquire).toHaveBeenCalledWith(
          expect.arrayContaining([repo]),
          "worktree.mergeBranch",
          expect.any(Function),
        ),
      )
      await git(repo, ["commit", "--allow-empty", "-m", "advance main"])
    } finally {
      release()
    }
    expect(await pending).toMatchObject({
      ok: false,
      code: "STALE_REVIEW",
      actualTargetSha: (await git(repo, ["rev-parse", "HEAD"])).trim(),
    })
  })
  it("loads historical file counts independently from the immutable patch", async () => {
    const { repo, call } = await delivery()
    const sha = (await git(repo, ["rev-parse", "HEAD"])).trim()
    const path = "src/app.ts"
    tmpFile(repo, path, "working copy")
    await expect(
      call("commitDiff", { sha, summaryOnly: true }),
    ).resolves.toEqual({
      sha,
      files: [{ path, added: 1, deleted: 0 }],
    })
    await expect(call("commitDiff", { sha, path })).resolves.toMatchObject({
      sha,
      diff: expect.stringContaining("+export const v = 1"),
    })
    await expect(call("commitDiff", { summaryOnly: true })).rejects.toThrow(
      /SHA/,
    )
  })
  it("rejects committing during an active writer turn", async () => {
    const { repo, scope, call } = await delivery()
    tmpFile(repo, "src/app.ts", "changed")
    const params = await commitInput(repo, "queued", "tracked")
    const release = await scope.locks.acquire(repo, "turn")
    try {
      await expect(call("commit", params)).rejects.toThrow(
        /active|busy|writer|lock/i,
      )
      expect(scope.locks.describe(repo)).toBe("turn")
      expect(await git(repo, ["log", "-1", "--format=%s"])).toBe("init\n")
    } finally {
      release()
    }
  })
  it("revalidates the active writer and workspace scope under the commit lock", async () => {
    const { repo, call, scope } = await delivery()
    tmpFile(repo, "src/app.ts", "changed")
    const input = await commitInput(repo, "message", "tracked")
    const root = { workspaceId: "ws", rootPath: repo }
    scope.rpc.register({
      method: "workspace.resolveRoot",
      handler: vi
        .fn()
        .mockResolvedValueOnce(root)
        .mockResolvedValue({ ...root, activeWriter: true }),
    })
    await expect(call("commit", input)).rejects.toThrow(/active writer/i)
    scope.rpc.register({ method: "workspace.resolveRoot", handler: () => null })
    await expect(call("commit", input)).rejects.toThrow()
    expect(await git(repo, ["log", "-1", "--format=%s"])).toBe("init\n")
  })
  it("rejects edits with identical porcelain and counts after review", async () => {
    const { repo, call } = await delivery()
    const file = "src/app.ts"
    tmpFile(repo, file, "first\n")
    const input = await commitInput(repo, "reviewed", "tracked")
    tmpFile(repo, file, "other\n")
    expect(await call("commit", input)).toMatchObject({
      ok: false,
      code: "STALE_REVIEW",
    })
    expect(await git(repo, ["diff", "--cached"])).toBe("")
    expect(await git(repo, ["log", "-1", "--format=%s"])).toBe("init\n")
  })
  it("rechecks the staged index after waiting for the shared Git lock", async () => {
    const { repo, scope, call } = await delivery()
    const file = "src/app.ts"
    tmpFile(repo, file, "reviewed")
    await call("stage", { paths: [file] })
    const input = await commitInput(repo, "staged snapshot")
    const common = path.join(repo, ".git")
    const release = await scope.locks.acquire(common, "linked writer")
    const pending = call("commit", input)
    try {
      await vi.waitFor(() =>
        expect(scope.locks.describe(repo)).toBe("worktree.commit"),
      )
      tmpFile(repo, file, "modified")
      await git(repo, ["add", file])
    } finally {
      release()
    }
    expect(await pending).toMatchObject({ ok: false, code: "STALE_REVIEW" })
    expect(await git(repo, ["show", ":src/app.ts"])).toBe("modified")
    expect(await git(repo, ["log", "-1", "--format=%s"])).toBe("init\n")
  })
  it("commits tracked deletions while leaving new files untracked", async () => {
    const { repo, call } = await delivery()
    rmSync(path.join(repo, "src/app.ts"))
    tmpFile(repo, "other", "untracked")
    expect(
      await call("commit", await commitInput(repo, "delete", "tracked")),
    ).toMatchObject({ ok: true })
    expect(await git(repo, ["ls-files"])).toBe("")
    expect(await git(repo, ["status", "--porcelain"])).toBe("?? other\n")
  })
  it("preserves partial staging and leaves untracked files out of both commit modes", async () => {
    const { repo, call } = await delivery()
    const file = "src/app.ts"
    tmpFile(repo, file, "index\n")
    await call("stage", { paths: [file] })
    tmpFile(repo, file, "worktree\n")
    tmpFile(repo, "private", "keep")
    await expect(
      call("commit", await commitInput(repo, "ambiguous", "tracked")),
    ).rejects.toThrow(/staged/)
    await call("commit", await commitInput(repo, "index"))
    expect(await git(repo, ["show", "HEAD:src/app.ts"])).toBe("index\n")
    await call("commit", await commitInput(repo, "tracked", "tracked"))
    expect(await git(repo, ["show", "HEAD:src/app.ts"])).toBe("worktree\n")
    expect(await git(repo, ["status", "--porcelain"])).toBe("?? private\n")
    await expect(
      call("commit", await commitInput(repo, "empty", "tracked")),
    ).rejects.toThrow(/No selected/)
    await expect(
      call("commit", { message: "implicit", mode: "tracked" }),
    ).rejects.toThrow()
  })
  it("preserves unresolved index stages when asked to commit tracked changes", async () => {
    const { repo, call } = await delivery()
    await git(repo, ["switch", "-c", "other"])
    for (const branch of ["other", "main"]) {
      await git(repo, ["switch", branch])
      tmpFile(repo, "src/app.ts", branch)
      await git(repo, ["commit", "-am", branch])
    }
    await expect(git(repo, ["merge", "other"])).rejects.toThrow()
    const conflicts = await git(repo, ["ls-files", "-u"])
    expect(conflicts).toContain("src/app.ts")
    await expect(
      call("commit", await commitInput(repo, "conflicted", "tracked")),
    ).rejects.toThrow(/conflict/)
    expect(await git(repo, ["ls-files", "-u"])).toBe(conflicts)
  })
  it.each(["tracked", "untracked", "index", "category"])(
    "preserves the entire selection after a queued %s change",
    async (change) => {
      const { repo, scope, call, reviewed } = await delivery()
      const tracked = "src/app.ts"
      const before = tmpFile(repo, tracked, "staged\n")
      await git(repo, ["add", tracked])
      tmpFile(repo, tracked, "review\n")
      const extra = tmpFile(repo, "other", "review\n")
      const files = await reviewed([tracked, "other"])
      const release = await scope.locks.acquire(repo, "writer")
      const acquire = vi.spyOn(scope.locks, "withWriteLocks")
      const pending = call("discard", { files })
      try {
        await vi.waitFor(() =>
          expect(acquire).toHaveBeenCalledWith(
            expect.arrayContaining([repo]),
            "worktree.discard",
            expect.any(Function),
          ),
        )
        if (change === "tracked") tmpFile(repo, tracked, "latest\n")
        if (change === "untracked") tmpFile(repo, "other", "latest\n")
        if (change === "category")
          await git(repo, ["rm", "-f", "--cached", tracked])
        if (change === "index") {
          tmpFile(repo, tracked, "staged again\n")
          await git(repo, ["add", tracked])
          tmpFile(repo, tracked, "review\n")
        }
      } finally {
        release()
      }
      expect(await pending).toMatchObject({ ok: false, code: "STALE_REVIEW" })
      expect(readFileSync(before, "utf8")).toBe(
        change === "tracked" ? "latest\n" : "review\n",
      )
      expect(readFileSync(extra, "utf8")).toBe(
        change === "untracked" ? "latest\n" : "review\n",
      )
      if (change === "index")
        expect(await git(repo, ["show", `:${tracked}`])).toBe("staged again\n")
      expect(scope.locks.describe(repo)).toBeUndefined()
    },
  )
  it("rejects a path-only request and a token copied to an identical file", async () => {
    const { repo, call, reviewed } = await delivery()
    tmpFile(repo, "a", "same")
    const b = tmpFile(repo, "b", "same")
    await expect(call("discard", { paths: ["b"] })).rejects.toThrow()
    const [a] = await reviewed(["a"])
    expect(
      await call("discard", { files: [{ ...a, path: "b" }] }),
    ).toMatchObject({
      ok: false,
      code: "STALE_REVIEW",
    })
    expect(readFileSync(b, "utf8")).toBe("same")
  })
  it("cannot follow a checkout alias rebound while waiting for its lock", async () => {
    const { repo, root, scope, call, reviewed } = await delivery()
    const alias = path.join(root, "alias")
    const second = path.join(root, "other")
    await git(repo, ["worktree", "add", "-b", "other", second])
    symlinkSync(repo, alias, "dir")
    const original = tmpFile(repo, "new", "same")
    const replacement = tmpFile(second, "new", "same")
    const files = await reviewed(["new"], alias)
    const release = await scope.locks.acquire(repo, "writer")
    const acquire = vi.spyOn(scope.locks, "withWriteLocks")
    const pending = call("discard", { worktreePath: alias, files })
    try {
      await vi.waitFor(() =>
        expect(acquire).toHaveBeenCalledWith(
          expect.arrayContaining([repo]),
          "worktree.discard",
          expect.any(Function),
        ),
      )
      rmSync(alias)
      symlinkSync(second, alias, "dir")
    } finally {
      release()
    }
    expect(await pending).toMatchObject({ ok: false, code: "STALE_REVIEW" })
    expect(
      await call("discard", { worktreePath: second, files }),
    ).toMatchObject({
      ok: false,
      code: "STALE_REVIEW",
    })
    for (const file of [original, replacement])
      expect(readFileSync(file, "utf8")).toBe("same")
  })
  it("rejects a reviewed parent directory replaced by a symlink", async () => {
    const { repo, root, call, reviewed } = await delivery()
    tmpFile(repo, "src/app.ts", "reviewed")
    const files = await reviewed(["src/app.ts"])
    const moved = path.join(root, "moved")
    renameSync(path.join(repo, "src"), moved)
    symlinkSync(moved, path.join(repo, "src"), "dir")
    expect(await call("discard", { files })).toMatchObject({
      ok: false,
      code: "STALE_REVIEW",
    })
    expect(readFileSync(path.join(moved, "app.ts"), "utf8")).toBe("reviewed")
  })
  it("returns STALE_REVIEW when the entire reviewed checkout moved away", async () => {
    const { repo, root, call, reviewed } = await delivery()
    tmpFile(repo, "draft", "keep")
    const files = await reviewed(["draft"])
    const moved = path.join(root, "moved")
    renameSync(repo, moved)
    expect(await call("discard", { files })).toMatchObject({
      ok: false,
      code: "STALE_REVIEW",
    })
    expect(readFileSync(path.join(moved, "draft"), "utf8")).toBe("keep")
  })
  it("does not authorize a change hidden by an oversized base blob", async () => {
    const { repo, call } = await delivery()
    tmpFile(repo, "large", Buffer.alloc(5 * 1024 * 1024))
    await git(repo, ["add", "large"])
    await git(repo, ["commit", "-m", "large base"])
    tmpFile(repo, "large", "tiny")
    expect(await call("diff")).toMatchObject({ diff: "", discardReviews: [] })
  })
  it("diffs tracked and new files without changing the live index or exposing ignored and oversized files", async () => {
    const { repo, call } = await delivery()
    const index = path.join(repo, ".git", "index")
    const before = readFileSync(index)
    tmpFile(repo, "src/app.ts", "export const v = 42\n")
    tmpFile(repo, "notes/new.ts", "export const fresh = true\n")
    tmpFile(repo, ".gitignore", "dist/\n")
    tmpFile(repo, "dist/bundle.js", "ignored")
    tmpFile(repo, "big.bin", Buffer.alloc(5 * 1024 * 1024, 7))
    const { diff, headSha } = (await call("diff")) as {
      diff: string
      headSha: string
    }
    expect(headSha).toBe((await git(repo, ["rev-parse", "HEAD"])).trim())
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
    const worktreePath = path.join(
      root,
      "worktrees",
      "repo-0123456789ab",
      "child",
    )
    await git(repo, ["worktree", "add", "-b", "child", worktreePath])
    const baseRef = (await git(repo, ["rev-parse", "HEAD"])).trim()
    const resolveRoot = vi.fn(() => ({
      workspaceId: "ws",
      rootPath: worktreePath,
      worktreeId: "wt",
      baseRef,
    }))
    scope.rpc.register({
      method: "workspace.resolveRoot",
      handler: resolveRoot,
    })
    tmpFile(worktreePath, "added", "content")
    await call("stage", { worktreePath, paths: ["added"] })
    await call("commit", await commitInput(worktreePath, "child"))
    await git(repo, ["commit", "--allow-empty", "-m", "advance main"])
    const headSha = (await git(worktreePath, ["rev-parse", "HEAD"])).trim()
    const targetSha = (await git(repo, ["rev-parse", "HEAD"])).trim()
    expect(await call("diff", { worktreePath })).toMatchObject({
      diff: expect.stringContaining("b/added"),
      headSha,
      sourceSha: headSha,
      targetBranch: "main",
      targetSha,
    })
    expect(resolveRoot).toHaveBeenCalledWith({
      worktreePath: realpathSync(worktreePath),
    })
    const scopeInput = { workspaceId: "ws", threadId: "th" }
    expect(await call("diff", { worktreePath, ...scopeInput })).toMatchObject({
      diff: expect.stringContaining("b/added"),
    })
    expect(resolveRoot).toHaveBeenCalledWith(scopeInput)
    await expect(call("diff", scopeInput)).rejects.toThrow(
      "Git root does not match",
    )
    expect(await call("diff", { worktreePath, baseRef: "HEAD" })).toMatchObject(
      { diff: "", headSha, targetSha },
    )
  })
  it("reports both sides of the index and discards only selected edits", async () => {
    const { repo, root, call, reviewed } = await delivery()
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
      for (const method of ["stage", "unstage"])
        await expect(call(method, { paths: [bad] })).rejects.toThrow()
      const discard = call("discard", {
        files: [{ path: bad, reviewToken: "0".repeat(64) }],
      })
      if (bad === "link/outside")
        expect(await discard).toMatchObject({ ok: false, code: "STALE_REVIEW" })
      else await expect(discard).rejects.toThrow()
    }
    await expect(call("discard", { files: [] })).rejects.toThrow()
    tmpFile(repo, "*", "literal")
    const files = await reviewed([file, "*"])
    expect(await call("discard", { files })).toEqual({ ok: true })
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
    await call("stage", { paths: ["a"] })
    await expect(call("commit", await commitInput(repo, " "))).rejects.toThrow()
    expect(await call("push")).toMatchObject({ ok: false })
    const remote = path.join(root, "remote")
    await git(root, ["init", "--bare", remote])
    await git(repo, ["remote", "add", "origin", remote])
    expect(
      await call("commit", await commitInput(repo, "  test  ")),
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
    await call("commit", await commitInput(repo, "next", "tracked"))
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
      await call("stage", { worktreePath, paths: ["added"] })
      await call("commit", await commitInput(worktreePath, "child"))
      const apply = async () => {
        const { sourceSha, targetBranch, targetSha } = (await call("diff", {
          worktreePath,
        })) as {
          sourceSha: string
          targetBranch: string
          targetSha: string
        }
        return call("merge", {
          worktreePath,
          squash,
          targetBranch,
          expectedSourceSha: sourceSha,
          expectedTargetSha: targetSha,
        })
      }
      expect(await apply()).toMatchObject({
        ok: true,
        targetBranch: "main",
        mergedBranch: "child",
        sha: expect.any(String),
      })
      expect(readFileSync(path.join(repo, "added"), "utf8")).toBe("child")
      for (const dir of [repo, worktreePath]) {
        tmpFile(dir, "src/app.ts", dir)
        await call("commit", await commitInput(dir, "edit", "tracked"))
      }
      expect(await apply()).toMatchObject({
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
    await call("stage", { worktreePath, paths: ["new"] })
    await call("commit", await commitInput(worktreePath, "update"))
    const review = {
      worktreePath,
      targetBranch: "release",
      expectedSourceSha: (
        await git(worktreePath, ["rev-parse", "HEAD"])
      ).trim(),
      expectedTargetSha: (await git(repo, ["rev-parse", "release"])).trim(),
    }
    tmpFile(repo, "dirty", "keep")
    expect(await call("merge", review)).toMatchObject({ ok: false })
    rmSync(path.join(repo, "dirty"))
    expect(await call("merge", review)).toMatchObject({ ok: true })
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
      const { diff } = (await call("diff")) as { diff: string }
      expect(diff).toContain("+updated")
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = prevTmp
    }
  })
})

const comment = {
  filePath: "src/app.ts",
  side: "deletions",
  startLine: 4,
  endLine: 6,
  codeExcerpt: "- old code",
  body: "Please restore this",
}

function review(root = tmpDir("heph-review-")) {
  const repo = path.join(realpathSync(root), "repo")
  mkdirSync(repo, { recursive: true })
  const { scope, tools } = createHost(root)
  const resolveRoot = vi.fn(() => ({ rootPath: repo }))
  scope.rpc.register({ method: "workspace.resolveRoot", handler: resolveRoot })
  const caller: AgentToolCallerContext = {
    workspaceId: "ws",
    channelId: "channel",
    threadId: "thread",
    agentProfileId: "reviewer",
    isSubagent: true,
    permissionPolicy: "accept_edits",
    signal: new AbortController().signal,
    worktreePath: repo,
  }
  return {
    root,
    repo,
    tools,
    resolveRoot,
    call: (method: string, args: Record<string, unknown> = {}) =>
      scope.rpc.dispatch(`diff.annotations.${method}`, {
        worktreePath: repo,
        ...args,
      }) as Promise<Annotation[]>,
    async invoke(
      name: string,
      input: unknown,
      overrides: Partial<AgentToolCallerContext> = {},
    ) {
      const spec = tools.get(name)
      if (!spec?.parseInput) throw new Error(`Missing tool or parser: ${name}`)
      return spec.handler(spec.parseInput(input), { ...caller, ...overrides })
    },
  }
}

describe("Diff annotations", () => {
  it("preserves pinned revisions and excerpts after resolution and restart", async () => {
    const { root, call } = review()
    const pinned = {
      ...comment,
      comparisonKind: "commit",
      leftFingerprint: "old",
      rightFingerprint: "new",
    }
    const [note] = await call("add", pinned)
    await call("setStatus", { id: note.id, status: "resolved" })
    expect(await review(root).call("list")).toMatchObject([
      { ...pinned, status: "resolved" },
    ])
  })
  it("persists across hosts, canonicalizes aliases and isolates worktrees", async () => {
    const { root, repo, call } = review()
    const alias = path.join(root, "alias")
    symlinkSync(repo, alias, "dir")
    const saved = await call("add", { ...comment, worktreePath: alias })
    expect(saved).toEqual([
      {
        ...comment,
        id: expect.any(String),
        revision: 1,
        status: "open",
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
      },
    ])
    const reloaded = review(root)
    expect(await reloaded.call("list")).toEqual(saved)
    expect(await reloaded.call("list", { worktreePath: root })).toEqual([])
    await expect(call("add", { ...comment, id: saved[0].id })).rejects.toThrow()
    await expect(call("add", { ...comment, startLine: 8 })).rejects.toThrow()
    await expect(
      call("update", { id: saved[0].id, body: " " }),
    ).rejects.toThrow()
    expect(await call("list")).toEqual(saved)
  })

  it("rejects stale sends atomically and checks revision and status on edits", async () => {
    const { call } = review()
    await call("add", { ...comment, id: "a" })
    await call("add", { ...comment, id: "b" })
    const edited = await call("update", {
      id: "b",
      body: "new",
      expectedRevision: 1,
      expectedStatus: "open",
    })
    expect(edited[1]).toMatchObject({ revision: 2, status: "open" })
    const conflict = { conflict: true, annotations: edited }
    expect(
      await call("markSent", { ids: ["a", "b"], revisions: { a: 1, b: 1 } }),
    ).toEqual(conflict)
    expect(
      await call("markSent", { ids: ["a", "b"], revisions: { a: 1 } }),
    ).toEqual(conflict)
    expect(
      await call("update", { id: "b", body: "lost", expectedRevision: 1 }),
    ).toEqual(conflict)
    expect(
      await call("setStatus", {
        id: "b",
        status: "resolved",
        expectedRevision: 2,
        expectedStatus: "sent",
      }),
    ).toEqual(conflict)
    expect(await call("list")).toEqual(edited)
    const sent = await call("markSent", {
      ids: ["a", "b"],
      revisions: { a: 1, b: 2 },
    })
    expect(sent).toMatchObject([
      { status: "sent", revision: 2 },
      { status: "sent", revision: 3 },
    ])
    expect(await call("markSent", { ids: ["b"], revisions: { b: 3 } })).toEqual(
      { conflict: true, annotations: sent },
    )
    expect(
      await call("setStatus", {
        id: "b",
        status: "open",
        expectedRevision: 3,
        expectedStatus: "sent",
      }),
    ).toMatchObject([{}, { revision: 4, status: "open" }])
  })

  it("preserves the first resolver's attribution across competing resolutions", async () => {
    const { call, invoke } = review()
    const [{ id }] = await call("add", comment)
    const resolve = "diff_resolve_annotation"
    await call("update", { id, body: "changed" })
    expect(await invoke(resolve, { id, expectedRevision: 1 })).toMatchObject({
      conflict: true,
    })
    const results = await Promise.all(
      ["one", "two"].map((agentProfileId) =>
        invoke(
          resolve,
          {
            id,
            expectedRevision: 2,
            expectedStatus: "open",
            resolutionNote: agentProfileId,
          },
          { agentProfileId },
        ),
      ),
    )
    const [winner] = await call("list")
    expect(winner).toMatchObject({
      revision: 3,
      status: "resolved",
      resolutionNote: winner.resolvedByAgentId,
    })
    expect(results).toContainEqual(winner)
    expect(results).toContainEqual(expect.objectContaining({ conflict: true }))
    expect(
      await invoke(resolve, { id }, { agentProfileId: "third" }),
    ).toMatchObject({ conflict: true })
    expect(await call("list")).toEqual([winner])
  })

  it("marks only open notes sent, reopens edits and clears selectively", async () => {
    const { call, root } = review()
    const [{ id }] = await call("add", comment)
    const [, { id: other }] = await call("add", {
      ...comment,
      side: "additions",
    })
    const resolution = {
      status: "resolved",
      resolutionNote: "Fixed",
      resolvedByAgentId: "human",
    }
    await call("setStatus", { id, ...resolution })
    expect(await call("markSent", { ids: [id, other] })).toMatchObject([
      { id, ...resolution },
      { id: other, status: "sent" },
    ])
    const [edited] = await call("update", { id, body: " New request " })
    expect(edited).toMatchObject({ id, body: "New request", status: "open" })
    expect(edited.resolutionNote).toBeUndefined()
    expect(edited.resolvedByAgentId).toBeUndefined()
    await call("setStatus", { id: other, status: "resolved" })
    expect(await call("clear", { onlyResolved: true })).toEqual([edited])
    expect(await call("remove", { id })).toEqual([])
    await call("add", comment)
    await call("clear")
    expect(await review(root).call("list")).toEqual([])
  })

  it("only exposes list and resolve, filters by status and persists caller attribution", async () => {
    const { root, repo, tools, call, invoke, resolveRoot } = review()
    const list = "diff_list_annotations"
    const resolve = "diff_resolve_annotation"
    expect([...tools.keys()].sort()).toEqual([list, resolve])
    expect(tools.get(list)).toMatchObject({
      risk: "read",
      roleScope: "all",
      inputJsonSchema: { type: "object" },
    })
    expect(tools.get(resolve)).toMatchObject({
      risk: "write",
      roleScope: "all",
      inputJsonSchema: { type: "object" },
    })
    const [first] = await call("add", comment)
    const [, second] = await call("add", comment)
    await call("add", comment)
    const [, sent, open] = await call("markSent", { ids: [second.id] })
    const resolutionNote = "Restored the original behavior."
    const resolved = await invoke(resolve, { id: first.id, resolutionNote })
    expect(resolved).toMatchObject({
      id: first.id,
      status: "resolved",
      resolutionNote,
      resolvedByAgentId: "reviewer",
    })
    expect(await invoke(list, {})).toEqual({
      _untrustedData: true,
      worktreePath: repo,
      annotations: [sent, open],
    })
    expect(resolveRoot).not.toHaveBeenCalled()
    expect(
      await invoke(list, { status: "resolved" }, { worktreePath: undefined }),
    ).toMatchObject({ annotations: [resolved] })
    expect(resolveRoot).toHaveBeenCalledWith({
      workspaceId: "ws",
      threadId: "thread",
    })
    const all = [resolved, sent, open]
    expect(await invoke(list, { status: "all" })).toMatchObject({
      annotations: all,
    })
    await expect(invoke(list, { worktreePath: root })).rejects.toThrow()
    await expect(
      invoke(resolve, { id: first.id, resolvedByAgentId: "spoof" }),
    ).rejects.toThrow()
    await expect(invoke(list, { status: "bogus" })).rejects.toThrow()
    await expect(
      invoke(resolve, { id: "missing" }, { worktreePath: undefined }),
    ).rejects.toThrow(/not found|unknown/i)
    expect(resolveRoot).toHaveBeenCalledTimes(2)
    expect(await review(root).call("list")).toEqual(all)
  })

  it("retains concurrent agent resolutions and UI additions via different aliases", async () => {
    const { repo, root, call, invoke } = review()
    const alias = path.join(root, "alias")
    symlinkSync(repo, alias, "dir")
    const [{ id }] = await call("add", comment)
    const bodies = Array.from({ length: 12 }, (_, i) => `Comment ${i}`)
    await Promise.all([
      ...bodies.map((body) =>
        call("add", { ...comment, body, worktreePath: alias }),
      ),
      invoke("diff_resolve_annotation", { id }),
      call("markSent", { ids: [id], worktreePath: alias }),
    ])
    const [first, ...rest] = await review(root).call("list")
    expect(first).toMatchObject({
      id,
      status: "resolved",
      resolvedByAgentId: "reviewer",
    })
    expect(rest.map((a) => a.body).sort()).toEqual(bodies.sort())
  })
})
