import { createHash } from "node:crypto"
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
import { createHostContext } from "@heph/kernel"
import { ThreadSchema, WorktreeSchema } from "@heph/protocol"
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
  worktreesRoot: string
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
      if (effect.kind === "worktree.remove") {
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
  const homeDir = tmpDir("heph-home-")
  const ctx = createHostContext({
    store,
    profile: "test",
    homeDir,
    profilesDir: writeProfilesDir("test", "plugins: {}\n"),
  })
  return { ctx, store, effects, managerHolder, workspace, thread, homeDir }
}

async function setup(config = {}): Promise<Harness> {
  const root = tmpDir("heph-wt-ws-")
  const repo = await initFixtureRepo(root)
  const baseSha = (await git(repo, ["rev-parse", "HEAD"])).trim()
  const built = createTestContext(root)
  await built.ctx.plugin(WorktreePlugin, config)
  await built.ctx.start()
  built.managerHolder.manager = built.ctx.worktree.manager
  built.ctx.rpc.register({
    method: "workspace.resolveRoot",
    handler: () => ({ rootPath: repo }),
  })
  return {
    root,
    repo,
    worktreesRoot: path.join(realpathSync(built.homeDir), "worktrees"),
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
  it("holds the common Git directory during linked checkout creation and removal", async () => {
    const h = await setup()
    const { locks, rpc, worktree } = h.ctx
    const common = path.join(h.repo, ".git")
    const observed: Array<string | undefined> = []
    rpc.register({
      method: "settings.get",
      handler: () => {
        observed.push(locks.describe(common))
        return {}
      },
    })
    const child = await worktree.createForThread({ ...h, repoPath: h.repo })
    expect(observed).toContain(h.threadId)
    expect(locks.isLocked(common)).toBe(false)
    rpc.register({
      method: "pty.list",
      handler: () => {
        observed.push(locks.describe(common))
        return []
      },
    })
    await worktree.removeWorktree(child.id)
    expect(observed).toContain(child.id)
    expect(locks.isLocked(common)).toBe(false)
    await expect(worktree.getWorktreeStatus(child.id)).rejects.toThrow(
      /not found/,
    )
  })

  it("publishes a new thread only with its prepared checkout and source policy", async () => {
    const { ctx, repo, baseSha, threadId, workspaceId } = await setup()
    const { store, rpc } = ctx
    const channelId = store.threads.get(threadId)?.channelId
    if (!channelId) throw new Error("Missing test channel")
    const source = store.threads.create({
      channelId,
      workspaceId,
      repoPath: repo,
      permissionPolicyCeiling: "readonly",
    })
    const isolate = (baseRef: string) =>
      rpc.dispatch("worktree.isolate", {
        sourceThreadId: source.id,
        title: "Review",
        baseRef,
      })
    rpc.register({
      method: "settings.get",
      handler: () => ({ worktreeBranchPrefix: "feat/" }),
    })
    const before = store.threads.listByChannel(channelId)
    await expect(isolate("f".repeat(40))).rejects.toThrow()
    expect(store.threads.listByChannel(channelId)).toEqual(before)
    expect(store.worktrees.list()).toEqual([])
    const result = (await isolate(baseSha)) as Record<string, unknown>
    const thread = ThreadSchema.parse(result.thread)
    const tree = WorktreeSchema.parse(result.worktree)
    expect(store.threads.get(thread.id)).toMatchObject({
      channelId,
      worktreeId: tree.id,
      repoPath: tree.path,
      title: "Review",
      permissionPolicyCeiling: "readonly",
    })
    expect(thread.id).not.toBe(source.id)
    expect(path.basename(tree.path)).toBe(thread.id)
    expect(tree.branch).toBe(`feat/${thread.id}`)
    expect(store.threads.get(source.id)?.worktreeId).toBeUndefined()
    expect((await git(tree.path, ["rev-parse", "HEAD"])).trim()).toBe(baseSha)
    expect(store.threads.listByChannel(channelId)).toHaveLength(
      before.length + 1,
    )
  })

  it("can isolate a sibling from a managed source independently of its lifetime", async () => {
    const h = await setup()
    const { worktree, rpc, store } = h.ctx
    const source = await worktree.createForThread({ ...h, repoPath: h.repo })
    const result = (await rpc.dispatch("worktree.isolate", {
      sourceThreadId: h.threadId,
      title: "Sibling",
      baseRef: h.baseSha,
    })) as Record<string, unknown>
    const sibling = WorktreeSchema.parse(result.worktree)
    expect(sibling.repoPath).toBe(realpathSync(h.repo))
    expect(sibling.path).not.toBe(source.path)
    expect(store.threads.get(h.threadId)?.worktreeId).toBe(source.id)
    await worktree.removeWorktree(source.id)
    expect((await git(sibling.path, ["rev-parse", "HEAD"])).trim()).toBe(
      h.baseSha,
    )
    await worktree.removeWorktree(sibling.id)
    expect(existsSync(sibling.path)).toBe(false)
  })

  it("probes non-Git workspaces and inspects shared checkout HEAD", async () => {
    const h = await setup()
    const probe = (workspaceId: string) =>
      h.ctx.rpc.dispatch("worktree.inspect", { workspaceId, probe: true })
    expect(await probe(h.workspaceId)).toMatchObject({ isGit: false })
    const ws = h.ctx.store.workspaces.create({ name: "Repo", rootPath: h.repo })
    expect(await probe(ws.id)).toMatchObject({ isGit: true })
    expect(
      await h.ctx.rpc.dispatch("worktree.inspect", { workspaceId: ws.id }),
    ).toMatchObject({ branch: "main", headSha: h.baseSha, isGit: true })
    await expect(
      h.ctx.rpc.dispatch("worktree.inspectRemoval", { workspaceId: ws.id }),
    ).rejects.toThrow()
  })
  it("reports incomplete and missing checkouts as unavailable", async () => {
    const h = await setup()
    const wt = await h.ctx.worktree.createForThread({ ...h, repoPath: h.repo })
    renameSync(wt.path, `${wt.path}-missing`)
    await expect(
      h.ctx.rpc.dispatch("worktree.status", { worktreeId: wt.id }),
    ).rejects.toThrow("unavailable")

    mkdirSync(path.join(h.root, ".git"))
    for (const probe of [true, false]) {
      await expect(
        h.ctx.rpc.dispatch("worktree.inspect", {
          workspaceId: h.workspaceId,
          probe,
        }),
      ).rejects.toThrow("unavailable")
    }
  })

  it("inspects detached commits, queued work and nested checkouts before removal", async () => {
    const h = await setup()
    const wt = await h.ctx.worktree.createForThread({
      workspaceId: h.workspaceId,
      repoPath: h.repo,
      threadId: h.threadId,
    })
    const inspect = () =>
      h.ctx.rpc.dispatch("worktree.inspectRemoval", { worktreeId: wt.id })
    await git(wt.path, ["checkout", "--detach"])
    await git(wt.path, ["commit", "--allow-empty", "-m", "local"])
    const nested = path.join(wt.path, "nested")
    await git(wt.path, ["worktree", "add", "--detach", nested])
    const delivery = h.ctx.store.deliveries.enqueue(h.threadId, {
      kind: "queue",
      requestId: "request",
      body: "follow up",
    })
    expect(await inspect()).toMatchObject({
      isDetached: true,
      branch: null,
      unpushedCount: 1,
      nestedWorktree: true,
      canRemove: false,
      ahead: 1,
      queuedDeliveryIds: [delivery.id],
      blockers: expect.arrayContaining(["nested", "unpushed", "deliveries"]),
    })
    await expect(h.ctx.worktree.removeWorktree(wt.id)).rejects.toThrow()
    expect(existsSync(nested)).toBe(true)
    h.ctx.store.deliveries.apply(h.threadId, { op: "cancel", id: delivery.id })
    await expect(h.ctx.worktree.removeWorktree(wt.id)).rejects.toThrow(/nested/)
    await git(wt.path, ["worktree", "remove", nested])
    await expect(h.ctx.worktree.removeWorktree(wt.id)).rejects.toThrow(
      /unpushed/,
    )
    await h.ctx.worktree.removeWorktree(wt.id, { force: true })
  })

  it("retains a populated submodule even if the parent reports no changes", async () => {
    const h = await setup()
    const child = await initFixtureRepo(tmpDir("heph-local-child-"))
    tmpFile(child, ".gitignore", "private.txt\n")
    await git(child, ["add", ".gitignore"])
    await git(child, ["commit", "-m", "ignore private data"])
    const local = ["-c", "protocol.file.allow=always", "submodule"]
    await git(h.repo, [...local, "add", child, "lib"])
    await git(h.repo, ["commit", "-m", "add local submodule"])
    const { rpc, worktree, store } = h.ctx
    const wt = await worktree.createForThread({ ...h, repoPath: h.repo })
    const inspect = () =>
      rpc.dispatch("worktree.inspectRemoval", { worktreeId: wt.id })
    expect(await inspect()).toMatchObject({ canRemove: true })
    await git(wt.path, [...local, "update", "--init", "lib"])
    const file = tmpFile(wt.path, "lib/private.txt", "keep")
    expect(await git(wt.path, ["status", "--porcelain"])).toBe("")
    expect(await inspect()).toMatchObject({
      canRemove: false,
      blockers: expect.arrayContaining(["nested"]),
    })
    await expect(worktree.removeWorktree(wt.id)).rejects.toThrow(/nested/)
    expect(store.threads.get(h.threadId)?.worktreeId).toBe(wt.id)
    expect(readFileSync(file, "utf8")).toBe("keep")
  })

  it("blocks held writers, pending gates and a delivery added during review", async () => {
    const h = await setup()
    const wt = await h.ctx.worktree.createForThread({ ...h, repoPath: h.repo })
    const { store, rpc } = h.ctx
    const remove = () => rpc.dispatch("worktree.remove", { worktreeId: wt.id })
    const inspect = () =>
      rpc.dispatch("worktree.inspectRemoval", { worktreeId: wt.id })
    const hold = (backgroundTaskCount: number) =>
      store.orchestrator.dispatch({
        type: "acp.hold_changed",
        hold: {
          threadId: h.threadId,
          agentProfileId: store.agents.listByWorkspace(h.workspaceId)[0].id,
          handleId: "writer",
          backgroundTaskCount,
          heldSince: "2026-12-29",
        },
      })
    hold(2)
    expect(await inspect()).toMatchObject({
      activeHoldIds: ["writer"],
      blockers: ["holds"],
      canRemove: false,
    })
    await expect(remove()).rejects.toThrow(/hold/i)
    hold(0)
    const gate = store.gates.raise({
      threadId: h.threadId,
      workspaceId: h.workspaceId,
      kind: "question",
      title: "wait",
      payload: {},
    })
    await expect(remove()).rejects.toThrow(/gate/i)
    store.gates.cancel(gate.id)
    expect(await inspect()).toMatchObject({ canRemove: true })
    const pending = remove()
    store.deliveries.enqueue(h.threadId, {
      requestId: "late",
      kind: "queue",
      body: "work",
    })
    await expect(pending).rejects.toThrow(/delivery/)
    expect(store.threads.get(h.threadId)?.worktreeId).toBe(wt.id)
    expect(existsSync(wt.path)).toBe(true)
  })

  it("re-reads disk after review and never forces an outbox retry", async () => {
    const h = await setup()
    const wt = await h.ctx.worktree.createForThread({ ...h, repoPath: h.repo })
    const { rpc, store } = h.ctx
    expect(
      await rpc.dispatch("worktree.inspectRemoval", { worktreeId: wt.id }),
    ).toMatchObject({ canRemove: true })
    const release = await h.ctx.locks.acquire(wt.path, "editing")
    const removal = h.ctx.worktree.removeWorktree(wt.id)
    const file = tmpFile(wt.path, "draft", "my version")
    release()
    await expect(removal).rejects.toThrow(/writer|untracked/)
    expect(store.worktrees.get(wt.id)?.status).toBe("active")
    store.worktrees.remove(wt.id)
    await expect(
      h.ctx.worktree.manager.handleEffect({
        kind: "worktree.remove",
        payload: { worktreeId: wt.id, path: wt.path },
      }),
    ).rejects.toThrow(/untracked|working tree/i)
    expect(readFileSync(file, "utf8")).toBe("my version")
  })

  it.each(["--assume-unchanged", "--skip-worktree"])(
    "preserves tracked edits hidden by %s during orphan cleanup",
    async (flag) => {
      const h = await setup()
      const wt = await h.ctx.worktree.createForThread({
        ...h,
        repoPath: h.repo,
      })
      const { rpc, store, worktree } = h.ctx
      await git(wt.path, ["update-index", flag, "src/app.ts"])
      const file = tmpFile(wt.path, "src/app.ts", "private draft")
      expect(await git(wt.path, ["status", "--porcelain"])).toBe("")
      expect(
        await rpc.dispatch("worktree.inspectRemoval", { worktreeId: wt.id }),
      ).toMatchObject({ canRemove: false, blockers: ["hiddenIndex"] })
      store.sql("UPDATE threads SET worktree_id=NULL, repo_path=NULL").run()
      await expect(
        worktree.removeWorktree(wt.id, { orphanOnly: true }),
      ).rejects.toThrow(/hiddenIndex/)
      expect(readFileSync(file, "utf8")).toBe("private draft")
      expect(store.worktrees.get(wt.id)?.status).toBe("active")
    },
  )

  it("never removes a replacement checkout of the same repository", async () => {
    const h = await setup()
    const wt = await h.ctx.worktree.createForThread({ ...h, repoPath: h.repo })
    const { rpc, store, worktree } = h.ctx
    const inspect = () =>
      rpc.dispatch("worktree.inspectRemoval", { worktreeId: wt.id })
    expect(await inspect()).toMatchObject({ canRemove: true })
    await git(h.repo, ["worktree", "move", wt.path, path.join(h.root, "old")])
    await git(h.repo, ["worktree", "add", "--detach", wt.path, h.baseSha])
    expect(await inspect()).toMatchObject({
      canRemove: false,
      blockers: ["ownershipChanged"],
    })
    await expect(
      worktree.removeWorktree(wt.id, { force: true }),
    ).rejects.toThrow(/ownership changed/)
    store.worktrees.remove(wt.id)
    await expect(
      worktree.manager.handleEffect({
        kind: "worktree.remove",
        payload: { worktreeId: wt.id, path: wt.path },
      }),
    ).rejects.toThrow(/ownership changed/)
    expect(existsSync(path.join(wt.path, ".git"))).toBe(true)
  })

  it("includes path-only forks and rejects a stale list of bound threads", async () => {
    const h = await setup()
    const wt = await h.ctx.worktree.createForThread({ ...h, repoPath: h.repo })
    const { rpc, store } = h.ctx
    const thread = store.threads.get(h.threadId)
    if (!thread) throw new Error("Missing test thread")
    const fork = store.threads.create({
      channelId: thread.channelId,
      workspaceId: h.workspaceId,
      parentThreadId: thread.id,
      repoPath: wt.path,
    })
    const pending = store.deliveries.enqueue(fork.id, {
      kind: "queue",
      requestId: "fork",
      body: "keep this work",
    })
    const remove = (expectedThreadIds: string[]) =>
      rpc.dispatch("worktree.remove", { worktreeId: wt.id, expectedThreadIds })
    expect(
      await rpc.dispatch("worktree.inspectRemoval", { worktreeId: wt.id }),
    ).toMatchObject({
      threadIds: expect.arrayContaining([thread.id, fork.id]),
      queuedDeliveryIds: [pending.id],
      canRemove: false,
    })
    await expect(remove([thread.id, fork.id])).rejects.toThrow(/delivery/)
    store.deliveries.apply(fork.id, { op: "cancel", id: pending.id })
    await expect(remove([thread.id])).rejects.toThrow(/bindings changed/)
    expect(store.threads.get(fork.id)?.repoPath).toBe(wt.path)
    await remove([thread.id, fork.id])
    expect(store.threads.get(fork.id)).toMatchObject({
      repoPath: h.root,
      originCwd: wt.path,
    })
  })

  it("keeps an orphan reviewable if settle creates an untracked file", async () => {
    const h = await setup()
    const wt = await h.ctx.worktree.createForThread({ ...h, repoPath: h.repo })
    tmpFile(
      h.repo,
      "heph.json",
      JSON.stringify({
        worktree: { settle: "echo preserved > draft" },
      }),
    )
    const { store, worktree, rpc } = h.ctx
    store.sql("UPDATE threads SET worktree_id=NULL, repo_path=NULL").run()
    await expect(
      worktree.removeWorktree(wt.id, { orphanOnly: true }),
    ).rejects.toThrow(/untracked/)
    expect(readFileSync(path.join(wt.path, "draft"), "utf8")).toBe(
      "preserved\n",
    )
    expect(store.worktrees.get(wt.id)?.status).toBe("active")
    expect(
      await rpc.dispatch("worktree.inspectRemoval", { worktreeId: wt.id }),
    ).toMatchObject({ canRemove: false, blockers: ["untracked"] })
  })

  it("keeps the orphan visible when Git refuses a last-moment edit", async () => {
    const h = await setup()
    const { store, worktree, rpc } = h.ctx
    const wt = await worktree.createForThread({ ...h, repoPath: h.repo })
    store.threads.reparentFromWorktree(wt.id, h.workspaceId)
    // Simulate an external editor after the final status read, before Git.
    rpc.register({
      method: "pty.list",
      handler: () => {
        if (store.worktrees.get(wt.id)?.status === "removed")
          tmpFile(wt.path, "draft", "late edit")
        return []
      },
    })
    await expect(
      worktree.removeWorktree(wt.id, { orphanOnly: true }),
    ).rejects.toThrow(/modified|untracked/)
    expect(readFileSync(path.join(wt.path, "draft"), "utf8")).toBe("late edit")
    expect(store.worktrees.get(wt.id)?.status).toBe("active")
    expect(
      await rpc.dispatch("worktree.inspectRemoval", { worktreeId: wt.id }),
    ).toMatchObject({ canRemove: false, blockers: ["untracked"] })
  })

  it("blocks deletion while a terminal is open in a checkout subfolder", async () => {
    const h = await setup()
    const wt = await h.ctx.worktree.createForThread({ ...h, repoPath: h.repo })
    const { rpc, worktree } = h.ctx
    const sessions = [
      { ptyId: "sibling", cwd: h.repo },
      { ptyId: "child", cwd: path.join(wt.path, "src") },
    ]
    rpc.register({ method: "pty.list", handler: () => sessions })
    const inspect = () =>
      rpc.dispatch("worktree.inspectRemoval", { worktreeId: wt.id })
    expect(await inspect()).toMatchObject({
      canRemove: false,
      blockers: ["terminals"],
      activeTerminalIds: ["child"],
    })
    await expect(worktree.removeWorktree(wt.id)).rejects.toThrow(/terminals/)
    sessions.pop()
    expect(await inspect()).toMatchObject({ canRemove: true })
    await worktree.removeWorktree(wt.id)
  })

  it("does not interrupt async checkout setup for an automatic removal", async () => {
    const h = await setup()
    tmpFile(
      h.repo,
      "heph.json",
      JSON.stringify({
        worktree: { setup: "sleep 30", setupPolicy: "async" },
      }),
    )
    await git(h.repo, ["add", "heph.json"])
    await git(h.repo, ["commit", "-m", "configure setup"])
    const { rpc, worktree } = h.ctx
    const wt = await worktree.createForThread({ ...h, repoPath: h.repo })
    try {
      expect(
        await rpc.dispatch("worktree.inspectRemoval", { worktreeId: wt.id }),
      ).toMatchObject({ canRemove: false, blockers: ["setup"] })
      await expect(worktree.removeWorktree(wt.id)).rejects.toThrow(/setup/)
    } finally {
      await worktree.removeWorktree(wt.id, { force: true })
    }
  })

  it("inspects an unborn HEAD and an unavailable base without dropping local changes", async () => {
    const h = await setup()
    const wt = await h.ctx.worktree.createForThread({ ...h, repoPath: h.repo })
    const { store, rpc } = h.ctx
    store.sql("UPDATE worktrees SET base_ref='missing' WHERE id=?").run(wt.id)
    const inspect = (method: string) =>
      rpc.dispatch(method, { worktreeId: wt.id })
    await git(wt.path, ["commit", "--allow-empty", "-m", "keep me"])
    expect(await inspect("worktree.inspectRemoval")).toMatchObject({
      unpushedCount: 2,
      canRemove: false,
    })
    await git(wt.path, ["checkout", "--orphan", "fresh"])
    store
      .sql("UPDATE threads SET repo_path=? WHERE id=?")
      .run(h.repo, h.threadId)
    expect(
      await rpc.dispatch("worktree.inspect", {
        workspaceId: h.workspaceId,
        threadId: h.threadId,
      }),
    ).toMatchObject({
      headSha: "",
      branch: "fresh",
    })
    for (const method of ["worktree.inspect", "worktree.inspectRemoval"]) {
      expect(await inspect(method)).toMatchObject({
        headSha: "",
        branch: "fresh",
        dirtyCount: 1,
        ahead: 0,
        behind: 0,
      })
    }
    await expect(h.ctx.worktree.removeWorktree(wt.id)).rejects.toThrow(/dirty/)
  })
  it("creates isolated git worktrees, binds the thread, tracks changes and converges DB-first on removal", async () => {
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
    expect(wt.path).toBe(
      managedWorktreePath(h.root, h.threadId, h.worktreesRoot),
    )
    expect(wt.branch).toBe(`heph/${h.threadId}`)
    expect(wt.baseRef).toBe(h.baseSha)
    expect(existsSync(wt.path)).toBe(true)
    const inspect = (method: string) =>
      h.ctx.rpc.dispatch(method, { worktreeId: wt.id })
    expect(await inspect("worktree.inspectRemoval")).toMatchObject({
      canRemove: true,
      blockers: [],
      threadIds: [h.threadId],
    })
    expect(existsSync(path.join(h.root, ".heph"))).toBe(false)
    const exclude = readFileSync(
      path.join(h.repo, ".git", "info", "exclude"),
      "utf8",
    )
    expect(exclude).not.toContain(".heph/")
    // B2: the pre-existing thread is bound to the new worktree.
    const bound = h.ctx.worktree.manager.store.threads.get(h.threadId)
    expect(bound?.worktreeId).toBe(wt.id)
    expect(bound?.repoPath).toBe(wt.path)

    writeFileSync(path.join(wt.path, "src", "app.ts"), "export const v = 42\n")
    tmpFile(wt.path, "notes/new.ts", "export const fresh = true\n")
    expect((await h.ctx.worktree.getWorktreeStatus(wt.id)).changedFiles).toBe(2)
    expect(await inspect("worktree.inspect")).toMatchObject({
      branch: wt.branch,
      headSha: h.baseSha,
      isDetached: false,
      dirtyCount: 1,
      untrackedCount: 1,
      ahead: 0,
      behind: 0,
      additions: 1,
      deletions: 1,
    })
    expect(await inspect("worktree.inspectRemoval")).toMatchObject({
      canRemove: false,
      blockers: ["dirty", "untracked"],
      modifiedPaths: ["src/app.ts"],
      untrackedPaths: ["notes/new.ts"],
    })
    await expect(h.ctx.worktree.removeWorktree(wt.id)).rejects.toThrow(/dirty/)
    expect(h.ctx.store.worktrees.get(wt.id)?.status).toBe("active")
    expect(readFileSync(path.join(wt.path, "notes/new.ts"), "utf8")).toContain(
      "fresh",
    )
    await h.ctx.worktree.removeWorktree(wt.id, { force: true })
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
          effect.lane === "worktree" && effect.kind === "worktree.remove",
      ),
    )
    const removal = h.effects.find(
      (effect) => effect.kind === "worktree.remove",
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

  it("preserves common excludes during concurrent linked checkout provisioning", async () => {
    const h = await setup()
    const linked = path.join(h.root, "linked")
    await git(h.repo, ["worktree", "add", "-b", "linked", linked])
    const exclude = path.join(h.repo, ".git", "info", "exclude")
    writeFileSync(exclude, "personal")
    const store = h.ctx.worktree.manager.store
    const { workspaceId, threadId } = h
    const channelId = store.threads.get(threadId)?.channelId
    if (!channelId) throw new Error("missing thread")
    const other = store.threads.create({ channelId, workspaceId })
    await Promise.all(
      [threadId, other.id].map((id) =>
        h.ctx.worktree.createForThread({
          workspaceId,
          threadId: id,
          repoPath: linked,
        }),
      ),
    )
    expect(readFileSync(exclude, "utf8")).toBe("personal")
  })

  it("avoids a registered path whose checkout disappeared", async () => {
    const h = await setup()
    const dir = managedWorktreePath(h.root, h.threadId, h.worktreesRoot)
    await git(h.repo, ["worktree", "add", "-b", "missing", dir])
    rmSync(dir, { recursive: true })
    const wt = await h.ctx.worktree.createForThread({ ...h, repoPath: h.repo })
    expect(wt.path).not.toBe(dir)
  })

  it.each(["dirty", "ahead", "foreign"])(
    "preserves %s provisioning collisions",
    async (mode) => {
      const h = await setup()
      const dir = managedWorktreePath(h.root, h.threadId, h.worktreesRoot)
      if (mode === "foreign") mkdirSync(dir, { recursive: true })
      else
        await git(h.repo, ["worktree", "add", "-b", `heph/${h.threadId}`, dir])
      const file = tmpFile(dir, "draft", "precious")
      if (mode === "ahead") {
        await git(dir, ["add", "draft"])
        await git(dir, ["commit", "-m", "local"])
      }
      const wt = await h.ctx.worktree.createForThread({
        ...h,
        repoPath: h.repo,
      })
      expect(wt.path).not.toBe(dir)
      expect(readFileSync(file, "utf8")).toBe("precious")
    },
  )

  it("uses canonical roots to separate similarly named repositories and rejects traversal", () => {
    const storage = path.join(realpathSync(tmpDir("home-")), "worktrees")
    const repo = () => {
      const dir = path.join(realpathSync(tmpDir("repo-")), "My Project!")
      mkdirSync(dir)
      return dir
    }
    const first = repo()
    const alias = path.join(tmpDir("aliases-"), "other")
    symlinkSync(first, alias)
    const expected = managedWorktreePath(first, "id", storage)
    expect(path.relative(storage, expected)).toMatch(
      /^My-Project-[a-f0-9]{12}[/\\]id$/,
    )
    expect(managedWorktreePath(alias, "id", storage)).toBe(expected)
    expect(managedWorktreePath(repo(), "id", storage)).not.toBe(expected)
    for (const id of ["", ".", "..", "../outside", "a\\b", "/id", "a/b"])
      expect(() => managedWorktreePath(first, id, storage)).toThrow(/managed/)
    expect(() =>
      managedWorktreePath(first, "id", path.parse(storage).root),
    ).toThrow(/managed/)
    expect(() =>
      managedWorktreePath(path.parse(storage).root, "id", storage),
    ).toThrow(/managed/)
    mkdirSync(storage)
    symlinkSync(tmpDir("other-"), path.dirname(expected))
    expect(() => managedWorktreePath(first, "id", storage)).toThrow(/managed/)
  })

  it("rejects symlinked managed roots", async () => {
    const h = await setup()
    symlinkSync(tmpDir("outside-"), h.worktreesRoot)
    await expect(
      h.ctx.worktree.createForThread({ ...h, repoPath: h.repo }),
    ).rejects.toThrow(/managed/)
  })

  it("refuses inspection and forced removal through a replaced project directory", async () => {
    const h = await setup()
    const tree = await h.ctx.worktree.createForThread({
      ...h,
      repoPath: h.repo,
    })
    const project = path.dirname(tree.path)
    const moved = `${project}-moved`
    renameSync(project, moved)
    symlinkSync(moved, project)
    for (const target of [
      { worktreeId: tree.id },
      { workspaceId: h.workspaceId, threadId: h.threadId },
    ])
      await expect(
        h.ctx.rpc.dispatch("worktree.inspect", target),
      ).rejects.toThrow(/managed/)
    await expect(
      h.ctx.worktree.removeWorktree(tree.id, { force: true }),
    ).rejects.toThrow(/managed/)
    expect(h.ctx.store.worktrees.get(tree.id)?.status).toBe("active")
    expect(existsSync(tree.path)).toBe(true)
  })

  it("checks dirty files before executing a concurrent forced removal", async () => {
    const h = await setup()
    const manager = h.ctx.worktree.manager
    const wt = await manager.createForThread({ ...h, repoPath: h.repo })
    tmpFile(wt.path, "src/app.ts", "dirty")
    const safe = manager.removeWorktree(wt.id)
    const forced = manager.removeWorktree(wt.id, { force: true })
    await Promise.all([
      expect(safe).rejects.toThrow(/dirty/),
      expect(forced).resolves.toBeUndefined(),
    ])
    expect(existsSync(wt.path)).toBe(false)
    expect(h.ctx.store.threads.get(h.threadId)?.worktreeId).toBeFalsy()
  })

  it("checks each removal's original thread bindings independently", async () => {
    const h = await setup()
    const manager = h.ctx.worktree.manager
    const wt = await manager.createForThread({ ...h, repoPath: h.repo })
    const expectedThreadIds = ["stale"]
    const stale = manager.removeWorktree(wt.id, { expectedThreadIds })
    expectedThreadIds[0] = h.threadId
    const current = manager.removeWorktree(wt.id, { expectedThreadIds })
    await Promise.all([
      expect(stale).rejects.toThrow(/bindings changed/),
      expect(current).resolves.toBeUndefined(),
    ])
    expect(existsSync(wt.path)).toBe(false)
  })

  it("keeps disk-only replay separate from an explicit removal", async () => {
    const h = await setup()
    const manager = h.ctx.worktree.manager
    const wt = await manager.createForThread({ ...h, repoPath: h.repo })
    const replay = manager.cleanupWorktreeDisk({ worktreeId: wt.id })
    const removal = manager.removeWorktree(wt.id)
    await expect(replay).resolves.toEqual({ kind: "path_reused" })
    await removal
    expect(existsSync(wt.path)).toBe(false)
  })

  it("registers durable removal, shares concurrent attempts and reports locked failures", async () => {
    const root = tmpDir("replay-")
    const repoPath = await initFixtureRepo(root)
    const { ctx, store, workspace, thread } = createTestContext(root)
    await ctx.plugin(WorktreePlugin)
    await ctx.start()
    const manager = ctx.worktree.manager
    const wt = await manager.createForThread({
      repoPath,
      workspaceId: workspace.id,
      threadId: thread.id,
    })
    const payload = { worktreeId: wt.id, path: wt.path }
    expect(await manager.cleanupWorktreeDisk(payload)).toEqual({
      kind: "path_reused",
    })
    store.orchestrator.dispatch({ type: "worktree.remove", worktreeId: wt.id })
    await git(repoPath, ["worktree", "lock", wt.path])
    const attempt = manager.cleanupWorktreeDisk(payload)
    expect(manager.cleanupWorktreeDisk(payload)).toBe(attempt)
    expect(await attempt).toMatchObject({ kind: "failed", retryable: true })
    const kind = "worktree.remove"
    const replay = (id: string) =>
      ctx.effects.dispatch({
        id,
        kind,
        lane: "worktree",
        payload,
      })
    await expect(replay("1")).rejects.toThrow()
    await git(repoPath, ["worktree", "unlock", wt.path])
    await replay("2")
    expect(existsSync(wt.path)).toBe(false)
    expect(await manager.cleanupWorktreeDisk(payload)).toEqual({
      kind: "already_absent",
    })
  })

  it("preserves unverified paths on missing-row replay", async () => {
    const h = await setup()
    const dir = managedWorktreePath(h.root, "unknown", h.worktreesRoot)
    const file = tmpFile(dir, "draft", "keep")
    expect(
      await h.ctx.worktree.manager.cleanupWorktreeDisk({
        worktreeId: "unknown",
        path: dir,
      }),
    ).toMatchObject({ kind: "failed", retryable: false })
    expect(existsSync(file)).toBe(true)
  })

  it("queues checkpoint creation behind writers and enforces plugin limits", async () => {
    const h = await setup({ maxFileBytes: 32 })
    const release = await h.ctx.worktree.acquireWriteLock(h.repo, "writer")
    const checkpoint = h.ctx.worktree.createCheckpoint({
      worktreePath: h.repo,
      maxFileBytes: 100,
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    tmpFile(h.repo, "late", "x".repeat(40))
    release()
    expect((await checkpoint).skippedFiles).toContainEqual({
      path: "late",
      reason: "oversize",
    })
  })

  it("skips .gitignore files and files >= 5 MiB when creating checkpoints and records skippedFiles", async () => {
    const h = await setup()
    const wt = await h.ctx.worktree.createForThread({
      workspaceId: h.workspaceId,
      repoPath: h.repo,
      threadId: h.threadId,
    })

    writeFileSync(path.join(wt.path, ".gitignore"), "dist/\n")
    writeFileSync(path.join(wt.path, "src", "app.ts"), "export const v = 2\n")
    tmpFile(wt.path, "small.txt", "a".repeat(100))
    tmpFile(wt.path, "big-dataset.bin", Buffer.alloc(5 * 1024 * 1024, 7))
    tmpFile(wt.path, "dist/bundle.js", "console.log(1)\n")

    const gitPath = (
      await git(wt.path, ["rev-parse", "--git-path", "index"])
    ).trim()
    const realIndex = path.resolve(wt.path, gitPath)
    const indexBefore = createHash("sha256")
      .update(readFileSync(realIndex))
      .digest("hex")

    const cp: CheckpointOutcome = await h.ctx.worktree.createCheckpoint({
      maxFileBytes: 10 * 1024 * 1024,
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
    const oid = (await git(wt.path, ["hash-object", "big-dataset.bin"])).trim()
    await expect(git(wt.path, ["cat-file", "-e", oid])).rejects.toThrow()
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

    await expect(
      h.ctx.rpc.dispatch("worktree.create", {
        workspaceId: h.workspaceId,
        repoPath: h.root,
        threadId: h.threadId,
      }),
    ).rejects.toThrow("Git root does not match workspace scope")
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
      headSha: h.baseSha,
      unborn: false,
      detached: false,
      conflicts: [],
      snapshotFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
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

    // Once cancelled, dirty files still require explicit consent.
    store.turns.cancel(turn.id)
    expect((await h.ctx.worktree.getWorktreeStatus(wt.id)).activeTurns).toBe(0)
    await expect(
      h.ctx.rpc.dispatch("worktree.remove", { worktreeId: wt.id }),
    ).rejects.toThrow(/dirty/)
    await h.ctx.rpc.dispatch("worktree.remove", {
      worktreeId: wt.id,
      force: true,
    })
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

describe("Worktree status and rollback", () => {
  it("reports both sides of the index", async () => {
    const { repo, call } = await delivery()
    const file = "src/app.ts"
    tmpFile(repo, file, "staged\n")
    tmpFile(repo, "other", "keep")
    await git(repo, ["add", file])
    tmpFile(repo, file, "working\nextra\n")
    expect(await call("status")).toMatchObject({
      branch: "main",
      clean: false,
      staged: [{ path: file, status: "M", added: 1, deleted: 1 }],
      unstaged: [{ path: file, status: "M", added: 2, deleted: 1 }],
      untracked: ["other"],
    })
  })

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

  it("blocks rollback over an ignored descendant", async () => {
    const { repo, call } = await delivery()
    const cache = tmpFile(repo, "cache", "old")
    await writeCheckpoint(repo, { checkpointId: "old" })
    rmSync(cache)
    tmpFile(repo, ".gitignore", "cache/secret\n")
    tmpFile(repo, "cache/visible", "tracked")
    await git(repo, ["add", "-A"])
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
})
