import { createHash } from "node:crypto"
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
import { createHostContext } from "@heph/kernel"
import { WorktreeSchema } from "@heph/protocol"
import { EffectWorkerPool, openStore } from "@heph/store"
import { afterEach, describe, expect, it } from "vitest"
import {
  type CheckpointOutcome,
  managedWorktreePath,
  PathWriteLock,
  runGit,
  type WorktreeManager,
  WorktreePlugin,
  writeCheckpoint,
} from "./index.js"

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

function writeProfilesDir(profile: string, patch: string): string {
  const dir = tmpDir("heph-profiles-")
  writeFileSync(path.join(dir, `${profile}.cordis.patch.yml`), patch, "utf8")
  return dir
}

/** Resolves once `probe` returns true (polling, bounded by `deadlineMs`). */
async function waitFor(probe: () => boolean, deadlineMs = 2000): Promise<void> {
  const deadline = Date.now() + deadlineMs
  while (!probe()) {
    if (Date.now() > deadline) {
      throw new Error("waitFor deadline exceeded")
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface Harness {
  root: string
  repo: string
  workspaceId: string
  threadId: string
  baseSha: string
  ctx: Awaited<ReturnType<typeof createTestContext>>["ctx"]
  effects: Array<{
    id: string
    lane: string
    kind: string
    payload: unknown
  }>
}

function createTestContext(root: string) {
  const pool = new EffectWorkerPool({ worktreeConcurrency: 1 })
  const managerHolder: { manager?: WorktreeManager } = {}
  const effects: Array<{
    id: string
    lane: string
    kind: string
    payload: unknown
  }> = []
  const store = openStore(":memory:", {
    workerPool: pool,
    effectHandler: async (effect) => {
      effects.push(effect)
      if (effect.kind === "git.worktree.remove") {
        await managerHolder.manager?.cleanupWorktreeDisk(
          effect.payload as { worktreeId: string; path?: string },
        )
      }
    },
  })
  const workspace = store.workspaces.create({
    name: "demo",
    rootPath: root,
  })
  const agent = store.agents.create({
    workspaceId: workspace.id,
    name: "claude",
    providerId: "claude-code",
    permissionPolicy: "ask",
  })
  const channel = store.channels.create({
    workspaceId: workspace.id,
    kind: "channel",
    name: "core",
    leadAgentId: agent.id,
    memberAgentIds: [agent.id],
  })
  const thread = store.threads.create({
    channelId: channel.id,
    workspaceId: workspace.id,
  })
  const ctx = createHostContext({
    store,
    profile: "test",
    homeDir: tmpDir("heph-home-"),
    profilesDir: writeProfilesDir("test", "plugins: {}\n"),
  })
  return { ctx, store, effects, managerHolder, workspace, thread }
}

async function setup(): Promise<Harness> {
  const root = tmpDir("heph-wt-ws-")
  const repo = await initFixtureRepo(root)
  const baseSha = (await git(repo, ["rev-parse", "HEAD"])).trim()
  const built = createTestContext(root)
  await built.ctx.plugin(WorktreePlugin)
  await built.ctx.start()
  built.managerHolder.manager = built.ctx.worktree.manager
  return {
    root,
    repo,
    workspaceId: built.workspace.id,
    threadId: built.thread.id,
    baseSha,
    ctx: built.ctx,
    effects: built.effects,
  }
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("@core/worktree", () => {
  it("creates isolated git worktrees, binds the thread, diffs changes and converges DB-first on removal", async () => {
    const h = await setup()

    const wt = await h.ctx.worktree.createForThread({
      workspaceId: h.workspaceId,
      repoPath: h.repo,
      threadId: h.threadId,
    })
    // B1: the persisted and returned entity is the protocol `Worktree`.
    expect(() => WorktreeSchema.parse(wt)).not.toThrow()
    expect(wt.status).toBe("active")
    expect(wt.repoPath).toBe(realpathSync(h.repo))
    expect(wt.path).toBe(managedWorktreePath(realpathSync(h.root), h.threadId))
    expect(wt.branch).toBe(`heph/${h.threadId}`)
    expect(wt.baseRef).toBe(h.baseSha)
    expect(existsSync(wt.path)).toBe(true)
    // Managed dir is invisible to `git status` without touching tracked files.
    const exclude = readFileSync(
      path.join(h.repo, ".git", "info", "exclude"),
      "utf8",
    )
    expect(exclude).toContain(".heph/")
    // B2: the pre-existing thread is bound to the new worktree.
    const bound = h.ctx.worktree.manager.store.threads.get(h.threadId)
    expect(bound?.worktreeId).toBe(wt.id)
    expect(bound?.repoPath).toBe(wt.path)

    writeFileSync(path.join(wt.path, "src", "app.ts"), "export const v = 42\n")
    tmpFile(wt.path, "notes/new.ts", "export const fresh = true\n")
    const diff = await h.ctx.worktree.getUnifiedDiff(wt.path)
    expect(diff).toContain("@@")
    expect(diff).toContain("b/src/app.ts")
    expect(diff).toContain("b/notes/new.ts")
    expect(diff).toContain("export const v = 42")

    await h.ctx.worktree.removeWorktree(wt.id)
    expect(existsSync(wt.path)).toBe(false)
    const row = h.ctx.worktree.manager.store.worktrees.get(wt.id)
    expect(row?.status).toBe("removed")
    const reparented = h.ctx.worktree.manager.store.threads.get(h.threadId)
    expect(reparented?.worktreeId).toBeUndefined()
    expect(reparented?.originCwd).toBe(wt.path)
    expect(reparented?.repoPath).toBe(h.root)
    const worktreeList = await git(h.repo, ["worktree", "list", "--porcelain"])
    expect(worktreeList).not.toContain(wt.path)
    await waitFor(() =>
      h.effects.some(
        (effect) =>
          effect.lane === "worktree" && effect.kind === "git.worktree.remove",
      ),
    )
    const removal = h.effects.find(
      (effect) => effect.kind === "git.worktree.remove",
    )
    expect(removal?.payload).toMatchObject({
      worktreeId: wt.id,
      path: wt.path,
    })

    // B3: second call is an idempotent no-throw no-op without re-dispatch.
    const dispatched = h.effects.length
    await h.ctx.worktree.removeWorktree(wt.id)
    await waitFor(() => h.effects.length >= dispatched)
    expect(h.effects.length).toBe(dispatched)
  }, 30_000)

  it("preserves replacement files and Git registration on stale cleanup replay", async () => {
    const h = await setup()
    const manager = h.ctx.worktree.manager
    const input = {
      workspaceId: h.workspaceId,
      repoPath: h.repo,
      threadId: h.threadId,
    }
    const old = await manager.createForThread(input)
    await manager.removeWorktree(old.id)
    const replacement = await manager.createForThread(input)
    expect(replacement.id).not.toBe(old.id)
    expect(replacement.path).toBe(old.path)
    const file = tmpFile(replacement.path, "draft.txt", "unsaved")
    await manager.cleanupWorktreeDisk({ worktreeId: old.id, path: old.path })
    expect(readFileSync(file, "utf8")).toBe("unsaved")
    expect(
      (await git(replacement.path, ["branch", "--show-current"])).trim(),
    ).toBe(replacement.branch)
  })

  it("refuses disk cleanup of an active worktree", async () => {
    const h = await setup()
    const manager = h.ctx.worktree.manager
    const wt = await manager.createForThread({
      workspaceId: h.workspaceId,
      repoPath: h.repo,
      threadId: h.threadId,
    })
    await manager.cleanupWorktreeDisk({ worktreeId: wt.id, path: wt.path })
    expect(existsSync(path.join(wt.path, ".git"))).toBe(true)
  })

  it("serializes provisioning before checking the thread binding", async () => {
    const h = await setup()
    const manager = h.ctx.worktree.manager
    const input = {
      workspaceId: h.workspaceId,
      repoPath: h.repo,
      threadId: h.threadId,
    }
    const [first, second] = await Promise.allSettled([
      manager.createForThread(input),
      manager.createForThread(input),
    ])
    expect(first.status).toBe("fulfilled")
    expect(second).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({
        message: expect.stringContaining("already has an active worktree"),
      }),
    })
  })

  it("replays git.worktree.remove effects idempotently for outbox convergence", async () => {
    const h = await setup()
    const staleDir = path.join(h.root, ".heph", "worktrees", "stale")
    mkdirSync(staleDir, { recursive: true })
    writeFileSync(path.join(staleDir, "leftover.txt"), "x")
    await h.ctx.worktree.manager.cleanupWorktreeDisk({
      worktreeId: "wt_stale",
      path: staleDir,
    })
    expect(existsSync(staleDir)).toBe(false)
    // Missing rows and missing paths are equally harmless.
    await h.ctx.worktree.manager.cleanupWorktreeDisk({
      worktreeId: "wt_stale",
      path: staleDir,
    })
    await h.ctx.worktree.manager.cleanupWorktreeDisk({
      worktreeId: "wt_stale",
      path: undefined,
    })
  })

  it("skips .gitignore files and files > 5MB when creating checkpoints and records skippedFiles", async () => {
    const h = await setup()
    const wt = await h.ctx.worktree.createForThread({
      workspaceId: h.workspaceId,
      repoPath: h.repo,
      threadId: h.threadId,
    })

    writeFileSync(path.join(wt.path, ".gitignore"), "dist/\n")
    writeFileSync(path.join(wt.path, "src", "app.ts"), "export const v = 2\n")
    tmpFile(wt.path, "small.txt", "a".repeat(100))
    tmpFile(wt.path, "big-dataset.bin", Buffer.alloc(6 * 1024 * 1024, 7))
    tmpFile(wt.path, "dist/bundle.js", "console.log(1)\n")

    const gitPath = (
      await git(wt.path, ["rev-parse", "--git-path", "index"])
    ).trim()
    const realIndex = path.resolve(wt.path, gitPath)
    const indexBefore = createHash("sha256")
      .update(readFileSync(realIndex))
      .digest("hex")

    const cp: CheckpointOutcome = await h.ctx.worktree.createCheckpoint({
      worktreePath: wt.path,
      workspaceId: h.workspaceId,
      threadId: h.threadId,
    })
    expect(cp.commitSha).toMatch(/^[0-9a-f]{40}$/)

    expect(cp.skippedFiles).toContainEqual({
      path: "big-dataset.bin",
      reason: "oversize",
    })
    expect(cp.skippedFiles.some((f) => f.path.startsWith("dist/"))).toBe(true)

    const tree = await git(h.repo, [
      "ls-tree",
      "-r",
      "--name-only",
      cp.commitSha,
    ])
    expect(tree).toContain("small.txt")
    expect(tree).toContain("src/app.ts")
    expect(tree).not.toContain("big-dataset.bin")
    expect(tree).not.toContain("dist/bundle.js")

    const pinned = (
      await git(h.repo, [
        "rev-parse",
        `refs/heph-work/checkpoints/${cp.checkpointId}`,
      ])
    ).trim()
    expect(pinned).toBe(cp.commitSha)

    const artifacts = h.ctx.artifacts.listByThread(h.threadId)
    const artifact = artifacts.find(
      (a) => a.uri === `git:commit:${cp.commitSha}`,
    )
    expect(artifact?.kind).toBe("git-checkpoint")
    expect(artifact?.metadata).toMatchObject({
      worktreeId: wt.id,
      skippedFiles: cp.skippedFiles,
    })

    // The user's working index is untouched by checkpoint creation.
    const indexAfter = createHash("sha256")
      .update(readFileSync(realIndex))
      .digest("hex")
    expect(indexAfter).toBe(indexBefore)
  }, 30_000)

  it("serializes concurrent writers on the same path (including non-Git directories)", async () => {
    const lock = new PathWriteLock()
    const order: string[] = []
    const release1 = await lock.acquire("/tmp/nongit", "turn_1")
    order.push("start_1")
    const p2 = lock.acquire("/tmp/nongit", "turn_2").then((release2) => {
      order.push("start_2")
      release2()
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(order).toEqual(["start_1"])
    release1()
    await p2
    expect(order).toEqual(["start_1", "start_2"])

    // Path normalization: trailing separators still hit the same queue.
    const releaseA = await lock.acquire("/tmp/x/", "a")
    let entered = false
    const pB = lock.acquire("/tmp/x", "b").then(() => {
      entered = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(entered).toBe(false)
    releaseA()
    await pB

    // Distinct paths never block each other.
    const releaseC = await lock.acquire("/tmp/y", "c")
    const releaseD = await lock.acquire("/tmp/z", "d")
    releaseC()
    releaseD()
  })

  it("refuses to bind a second active worktree for a thread that already has one", async () => {
    const h = await setup()
    const wt = await h.ctx.worktree.createForThread({
      workspaceId: h.workspaceId,
      repoPath: h.repo,
      threadId: h.threadId,
    })
    await expect(
      h.ctx.worktree.createForThread({
        workspaceId: h.workspaceId,
        repoPath: h.repo,
        threadId: h.threadId,
      }),
    ).rejects.toThrow(/already has an active worktree/)
    await h.ctx.worktree.removeWorktree(wt.id)
    // After convergence a new worktree for the same thread is allowed.
    const recreated = await h.ctx.worktree.createForThread({
      workspaceId: h.workspaceId,
      repoPath: h.repo,
      threadId: h.threadId,
    })
    expect(recreated.status).toBe("active")
    await h.ctx.worktree.removeWorktree(recreated.id)
  }, 30_000)

  it("reports clean vs dirty status and activeTurns, guards removeWorktree on running/waiting_gate turns, and exposes worktree.{create,status,remove} RPCs", async () => {
    const h = await setup()
    const store = h.ctx.worktree.manager.store
    const agent = store.agents.listByWorkspace(h.workspaceId)[0]
    if (!agent) throw new Error("seed agent missing")

    expect(h.ctx.rpc.has("worktree.create")).toBe(true)
    expect(h.ctx.rpc.has("worktree.status")).toBe(true)
    expect(h.ctx.rpc.has("worktree.remove")).toBe(true)

    // worktree.create defaults baseRef to HEAD.
    const wt = (await h.ctx.rpc.dispatch("worktree.create", {
      workspaceId: h.workspaceId,
      repoPath: h.repo,
      threadId: h.threadId,
    })) as { id: string; path: string; branch: string; baseRef: string }
    expect(wt.baseRef).toBe(h.baseSha)

    const cleanStatus = (await h.ctx.rpc.dispatch("worktree.status", {
      worktreeId: wt.id,
    })) as {
      worktreeId: string
      path: string
      branch: string
      dirty: boolean
      changedFiles: number
      activeTurns: number
      isGit: boolean
    }
    expect(cleanStatus).toEqual({
      clean: true,
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      untracked: [],
      worktreeId: wt.id,
      path: wt.path,
      branch: wt.branch,
      dirty: false,
      changedFiles: 0,
      activeTurns: 0,
      isGit: true,
    })

    // Dirty: 1 modified tracked file + 2 untracked files (including subdir).
    writeFileSync(path.join(wt.path, "src", "app.ts"), "export const v = 99\n")
    tmpFile(wt.path, "untracked.txt", "hi\n")
    tmpFile(wt.path, "notes/todo.md", "check\n")
    const dirtyStatus = await h.ctx.worktree.getWorktreeStatus(wt.id)
    expect(dirtyStatus.dirty).toBe(true)
    expect(dirtyStatus.changedFiles).toBe(3)
    expect(dirtyStatus.isGit).toBe(true)
    expect(dirtyStatus.activeTurns).toBe(0)

    // Active running turn blocks removal without touching DB or disk.
    const session = store.memberSessions.upsert({
      threadId: h.threadId,
      agentProfileId: agent.id,
    })
    const turn = store.turns.start({
      threadId: h.threadId,
      memberSessionId: session.id,
      agentProfileId: agent.id,
    })
    expect((await h.ctx.worktree.getWorktreeStatus(wt.id)).activeTurns).toBe(1)
    await expect(
      h.ctx.rpc.dispatch("worktree.remove", { worktreeId: wt.id }),
    ).rejects.toThrow(/active turn/i)
    expect(store.worktrees.get(wt.id)?.status).toBe("active")
    expect(store.threads.get(h.threadId)?.worktreeId).toBe(wt.id)
    expect(existsSync(wt.path)).toBe(true)

    // waiting_gate turn also blocks removal without touching DB or disk.
    store
      .sql("UPDATE turns SET status = 'waiting_gate' WHERE id = ?")
      .run(turn.id)
    expect((await h.ctx.worktree.getWorktreeStatus(wt.id)).activeTurns).toBe(1)
    await expect(h.ctx.worktree.removeWorktree(wt.id)).rejects.toThrow(
      /active turn/i,
    )
    expect(store.worktrees.get(wt.id)?.status).toBe("active")
    expect(existsSync(wt.path)).toBe(true)

    // Once cancelled, activeTurns drops to 0 and RPC removal succeeds.
    store.turns.cancel(turn.id)
    expect((await h.ctx.worktree.getWorktreeStatus(wt.id)).activeTurns).toBe(0)
    await h.ctx.rpc.dispatch("worktree.remove", { worktreeId: wt.id })
    expect(store.worktrees.get(wt.id)?.status).toBe("removed")
    expect(existsSync(wt.path)).toBe(false)
  }, 30_000)
})

async function delivery() {
  const { ctx, repo, root } = await setup()
  return {
    repo,
    root,
    call: (name: string, args: Record<string, unknown> = {}) =>
      ctx.rpc.dispatch(`worktree.${name}`, { worktreePath: repo, ...args }),
  }
}

describe("Git delivery", () => {
  it("reports both sides of the index and discards only selected edits", async () => {
    const { repo, root, call } = await delivery()
    const file = "src/app.ts"
    tmpFile(repo, file, "staged\n")
    tmpFile(repo, "other", "keep")
    await call("stage", { paths: [file] })
    tmpFile(repo, file, "working\nextra\n")
    expect(await call("status")).toMatchObject({
      branch: "main",
      clean: false,
      staged: [{ path: file, status: "M", added: 1, deleted: 1 }],
      unstaged: [{ path: file, status: "M", added: 2, deleted: 1 }],
      untracked: ["other"],
    })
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
    expect(await call("status")).toMatchObject({ staged: [] })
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
    expect(await call("status", { worktreePath })).toMatchObject({
      untracked: ["a"],
    })
    await call("unstage", { worktreePath })
    expect(await call("status", { worktreePath })).toMatchObject({
      untracked: ["a", "b"],
    })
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
    expect(await call("status")).toMatchObject({
      upstream: "origin/main",
      ahead: 1,
      behind: 0,
    })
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
  it("restores snapshot, preserving ignored files and a recoverable safety ref", async () => {
    const { repo, call } = await delivery()
    tmpFile(repo, ".gitignore", "node_modules/\n")
    tmpFile(repo, "src/app.ts", "before")
    await writeCheckpoint(repo, { checkpointId: "snapshot" })
    tmpFile(repo, "src/app.ts", "after")
    tmpFile(repo, "node_modules/pkg", "ignored")
    tmpFile(repo, "new", "unsaved")
    for (const checkpointId of ["../HEAD", "missing"])
      await expect(call("revertCheckpoint", { checkpointId })).rejects.toThrow()
    const result = (await call("revertCheckpoint", {
      checkpointId: "snapshot",
    })) as { safetyCheckpointId: string }
    expect(result).toMatchObject({
      restoredCheckpointId: "snapshot",
      safetyCheckpointId: expect.stringMatching(/^cp_pre_revert_/),
    })
    expect(
      await git(repo, [
        "show",
        `refs/heph-work/checkpoints/${result.safetyCheckpointId}:new`,
      ]),
    ).toBe("unsaved")
    expect(existsSync(path.join(repo, "new"))).toBe(false)
    expect(readFileSync(path.join(repo, "node_modules/pkg"), "utf8")).toBe(
      "ignored",
    )
    expect(readFileSync(path.join(repo, "src/app.ts"), "utf8")).toBe("before")
    expect(await git(repo, ["diff"])).toBe("")
  })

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
  it("blocks rollback over an ignored descendant", async () => {
    const { repo, call } = await delivery()
    const cache = tmpFile(repo, "cache", "old")
    await writeCheckpoint(repo, { checkpointId: "old" })
    rmSync(cache)
    tmpFile(repo, ".gitignore", "cache/secret\n")
    tmpFile(repo, "cache/visible", "tracked")
    await call("stage")
    tmpFile(repo, "cache/secret", "protected")
    await expect(
      call("revertCheckpoint", { checkpointId: "old" }),
    ).rejects.toThrow(/ignored/)
    expect(readFileSync(path.join(cache, "secret"), "utf8")).toBe("protected")
  })
  it("refuses to overwrite edits hidden from the safety snapshot", async () => {
    const { repo, call } = await delivery()
    tmpFile(repo, "src/app.ts", "old")
    await writeCheckpoint(repo, { checkpointId: "old" })
    await git(repo, ["update-index", "--assume-unchanged", "src/app.ts"])
    tmpFile(repo, "src/app.ts", "hidden")
    await expect(
      call("revertCheckpoint", { checkpointId: "old" }),
    ).rejects.toThrow()
    expect(readFileSync(path.join(repo, "src/app.ts"), "utf8")).toBe("hidden")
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
