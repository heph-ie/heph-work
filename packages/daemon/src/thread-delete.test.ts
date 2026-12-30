import { createHash } from "node:crypto"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { defaultProfilesDir } from "@heph/kernel"
import { runGit } from "@heph/node-kit/git"
import { WorktreeSchema } from "@heph/protocol"
import { expect, it, onTestFinished, vi } from "vitest"
import { writeOverlay } from "../../../tests/e2e/fixtures/daemon-harness.js"
import { resolveEnabledPlugins } from "./cli.js"
import { CORE_PLUGIN_IDS, startDaemon } from "./index.js"

async function setup(scenario = "background") {
  const homeDir = mkdtempSync(join(tmpdir(), "heph-delete-home-"))
  const rootPath = mkdtempSync(join(tmpdir(), "heph-delete-repo-"))
  const profilesDir = defaultProfilesDir()
  const profile = "headless"
  const heldPid = join(homeDir, "held")
  const runningPid = join(homeDir, "running")
  const prompted = join(homeDir, "prompts")
  const bridgeLog = join(homeDir, "bridge")
  writeOverlay({
    profile,
    homeDir,
    port: 0,
    // Exercise the daemon's actual scoped bridge on its ephemeral port.
    extraOverlayPlugins: { "@core/channel-bus": { enabled: true } },
    presets: {
      "claude-code": {
        scenario,
        args: ["--pid-log", heldPid, "--mcp-log", bridgeLog],
      },
      codex: {
        scenario: "slow",
        args: [
          "--pid-log",
          runningPid,
          "--prompt-log",
          prompted,
          "--delay",
          "30000",
        ],
      },
    },
  })
  const daemon = await startDaemon({
    profile,
    homeDir,
    profilesDir,
    dbPath: ":memory:",
    token: crypto.randomUUID(),
    baselinePlugins: Object.fromEntries(
      CORE_PLUGIN_IDS.map((id) => [id, { enabled: true }]),
    ),
    ...(await resolveEnabledPlugins(homeDir, profile, profilesDir)),
  })
  onTestFinished(async () => {
    await daemon.stop()
    for (const dir of [homeDir, rootPath])
      rmSync(dir, { recursive: true, force: true })
  })
  await runGit(rootPath, ["init"])
  writeFileSync(join(rootPath, "tracked"), "original")
  await runGit(rootPath, ["add", "tracked"])
  await runGit(rootPath, [
    "-c",
    "user.email=test@example.org",
    "-c",
    "user.name=test",
    "commit",
    "-m",
    "base",
  ])
  const { store, ctx } = daemon
  const { id: workspaceId } = store.workspaces.create({
    name: "test",
    rootPath,
  })
  const agent = (providerId: string) =>
    store.agents.create({
      workspaceId,
      name: providerId,
      providerId,
      permissionPolicy: "ask",
    }).id
  const lead = agent("claude-code")
  const writer = agent("codex")
  const { id: channelId } = store.channels.create({
    workspaceId,
    kind: "channel",
    name: "team",
    leadAgentId: lead,
    memberAgentIds: [lead, writer],
  })
  const create = (parentThreadId?: string, activeAgentProfileId = lead) =>
    store.threads.create({
      workspaceId,
      channelId,
      parentThreadId,
      activeAgentProfileId,
    }).id
  const root = create()
  const call = (method: string, threadId: string) =>
    ctx.rpc.dispatch(method, { threadId })
  const checkout = async (threadId: string) =>
    WorktreeSchema.parse(
      await ctx.rpc.dispatch("worktree.create", {
        threadId,
        workspaceId,
        repoPath: rootPath,
      }),
    )
  const post = (threadId: string) =>
    ctx.rpc.dispatch("channels.postHumanMessage", {
      threadId,
      body: "work",
    })
  return {
    store,
    ctx,
    homeDir,
    workspaceId,
    rootPath,
    root,
    lead,
    writer,
    create,
    checkout,
    call,
    post,
    heldPid,
    runningPid,
    prompted,
    bridgeLog,
  }
}

function readBridge(bridgeLog: string) {
  const servers = JSON.parse(readFileSync(bridgeLog, "utf8")) as {
    name: string
    env: { name: string; value: string }[]
  }[]
  const bridge = servers.find((row) => row.name === "heph-collab")
  if (!bridge) throw new Error("Missing test bridge")
  return Object.fromEntries(bridge.env.map(({ name, value }) => [name, value]))
}

async function requestFeedback(env: Record<string, string>) {
  const response = await fetch(env.HEPH_COLLAB_ENDPOINT, {
    method: "POST",
    headers: { authorization: `Bearer ${env.HEPH_COLLAB_TOKEN}` },
    body: JSON.stringify({
      threadId: env.HEPH_THREAD_ID,
      agentProfileId: env.HEPH_AGENT_PROFILE_ID,
      isSubagent: env.HEPH_IS_SUBAGENT === "1",
      handleId: env.HEPH_COLLAB_HANDLE_ID,
      tool: "check_user_feedback",
    }),
  })
  return response.json()
}

it("keeps the signed bridge live when matching profile defaults reuse a warm CLI", async () => {
  const { bridgeLog, ctx, store, root, lead, post, heldPid } =
    await setup("config")
  store.agents.update(lead, {
    defaultModel: "small",
    defaultConfigOptions: { effort: "low" },
  })
  const acp = Reflect.get(ctx, "acp") as {
    sendPrompt(handleId: string, opts: unknown): Promise<unknown>
  }
  const send = acp.sendPrompt.bind(acp)
  const feedback: unknown[] = []
  const prompts = vi
    .spyOn(acp, "sendPrompt")
    .mockImplementation(async (id, opts) => {
      feedback.push(await requestFeedback(readBridge(bridgeLog)))
      return send(id, opts)
    })
  onTestFinished(() => prompts.mockRestore())
  await post(root)
  const pid = readFileSync(heldPid, "utf8")
  const handle = readBridge(bridgeLog).HEPH_COLLAB_HANDLE_ID
  await post(root)
  expect(readFileSync(heldPid, "utf8")).toBe(pid)
  expect(prompts.mock.calls.map(([id]) => id)).toEqual([handle, handle])
  expect(feedback).toMatchObject([
    { result: { notes: [] } },
    { result: { notes: [] } },
  ])
  expect(
    store.messages
      .listByThread(root)
      .filter((message) => message.body === "small low"),
  ).toHaveLength(2)
})

it("does not let a held MCP bridge fetch a successor turn's notes while it waits for the writer", async () => {
  const { bridgeLog, ctx, store, root, post, call } = await setup()
  await post(root)
  const env = readBridge(bridgeLog)
  const next = post(root).catch((error) => error)
  try {
    const pending = () =>
      store.turns.listByThread(root).find((turn) => turn.status === "running")
    await vi.waitFor(() => expect(pending()).toBeDefined())
    await ctx.rpc.dispatch("channels.postHumanMessage", {
      threadId: root,
      body: "for the new turn only",
      deliveryMode: "note",
      expectedTurnId: pending()?.id,
      requestId: crypto.randomUUID(),
    })
    expect(await requestFeedback(env)).toMatchObject({
      error: { message: expect.stringMatching(/bridge.*turn/i) },
    })
    expect(store.deliveries.list(root).at(-1)?.status).toBe("queued")
  } finally {
    await call("channels.stopThread", root)
    await next
  }
})

it("deletes a detached subtree only after held and running children exit and preserves its edits", async () => {
  const {
    store,
    ctx,
    workspaceId,
    rootPath,
    root,
    lead,
    writer,
    create,
    checkout,
    call,
    post,
    heldPid,
    runningPid,
    prompted,
  } = await setup()
  const { task } = store.delegatedTasks.reserve({
    workspaceId,
    parentThreadId: root,
    targetAgentProfileId: lead,
    title: "detachable",
    prompt: "start",
    permissionPolicy: "ask",
    isolation: "worktree",
    mode: "async",
    completionWake: "none",
    repoPath: rootPath,
  })
  const child = task.childThreadId
  const tree = await checkout(child)
  store.delegatedTasks.update(task.id, {
    status: "starting",
    worktreeId: tree.id,
  })
  store.delegatedTasks.update(task.id, { status: "running" })
  store.delegatedTasks.update(task.id, { status: "completed" })
  await call("thread.detachSubagent", child)
  const descendant = create(child, writer)
  const tracked = join(tree.path, "tracked")
  const draft = join(tree.path, "draft")
  writeFileSync(tracked, "changed")
  writeFileSync(draft, "unsaved")
  await post(child)
  expect(
    await ctx.rpc.dispatch("worktree.inspectRemoval", { worktreeId: tree.id }),
  ).toMatchObject({
    canRemove: false,
    blockers: expect.arrayContaining(["holds", "writer"]),
  })
  const pending = post(descendant).catch((error) => error)
  await vi.waitFor(() => expect(existsSync(prompted)).toBe(true), {
    timeout: 5000,
  })
  const pids = [heldPid, runningPid].map((file) =>
    Number(readFileSync(file, "utf8")),
  )
  const aliveAtDelete: number[] = []
  store.events.subscribe((event) => {
    if (event.type !== "thread.deleted") return
    for (const pid of pids) {
      try {
        process.kill(pid, 0)
        aliveAtDelete.push(pid)
      } catch {
        // Process is gone.
      }
    }
  })
  expect(await call("thread.delete", child)).toMatchObject({
    deletedThreadId: child,
    deletedChildThreadIds: [descendant],
    worktreeIds: [tree.id],
    retainedWorktreeIds: [tree.id],
  })
  expect(aliveAtDelete).toEqual([])
  await pending
  expect(store.threads.get(child)).toBeUndefined()
  expect(store.threads.get(descendant)).toBeUndefined()
  expect(store.threads.get(root)).toBeDefined()
  expect(store.worktrees.get(tree.id)?.status).toBe("active")
  expect(ctx.locks.describe(tree.path)).toBeUndefined()
  expect(readFileSync(tracked, "utf8")).toBe("changed")
  expect(readFileSync(draft, "utf8")).toBe("unsaved")
  expect(await ctx.rpc.dispatch("acp.listActiveHolds", {})).toEqual([])
}, 20000)

it("removes only clean orphans and remembers blockers erased by subtree deletion", async () => {
  const { store, root, create, checkout, call } = await setup()
  const target = create(root)
  const clean = await checkout(target)
  const paused = create(target)
  const blocked = await checkout(paused)
  const modified = await checkout(create(target))
  const file = join(modified.path, "untracked")
  writeFileSync(file, "keep")
  store.deliveries.enqueue(paused, {
    kind: "queue",
    requestId: "r",
    body: "later",
  })
  const result = await call("thread.delete", target)
  expect(result).toMatchObject({
    retainedWorktreeIds: expect.arrayContaining([blocked.id, modified.id]),
  })
  expect(existsSync(clean.path)).toBe(false)
  expect(store.worktrees.get(clean.id)?.status).toBe("removed")
  expect(store.worktrees.get(blocked.id)?.status).toBe("active")
  expect(readFileSync(file, "utf8")).toBe("keep")
}, 20000)

it("keeps preallocated checkout identities private to the store", async () => {
  const { root, ctx, store, workspaceId } = await setup()
  const preallocatedThreadId = crypto.randomUUID()
  const thread = await ctx.rpc.dispatch("thread.create", {
    workspaceId,
    channelId: store.threads.get(root)?.channelId,
    preallocatedThreadId,
  })
  expect(thread).toMatchObject({ id: expect.any(String) })
  expect(store.threads.get(preallocatedThreadId)).toBeUndefined()
})

it("uses the saved branch prefix for fresh checkouts and Git branch collisions", async () => {
  const { root, create, checkout, ctx, rootPath } = await setup()
  await ctx.rpc.dispatch("settings.patch", { worktreeBranchPrefix: "feat/" })
  for (const collision of [false, true]) {
    const id = create(root)
    if (collision) await runGit(rootPath, ["branch", `feat/${id}`])
    const tree = await checkout(id)
    if (collision)
      expect(tree.branch).toMatch(new RegExp(`^feat/${id}-[a-f0-9-]+$`))
    else expect(tree.branch).toBe(`feat/${id}`)
    expect(
      (await runGit(tree.path, ["branch", "--show-current"])).stdout.trim(),
    ).toBe(tree.branch)
  }
})

it("includes a checkout still being provisioned when deletion begins", async () => {
  const { root, rootPath, homeDir, create, checkout, call, ctx, store } =
    await setup()
  const threadId = create(root)
  const canonical = realpathSync(rootPath)
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 12)
  const treePath = join(
    realpathSync(homeDir),
    "worktrees",
    `${basename(canonical)}-${hash}`,
    threadId,
  )
  const release = await ctx.locks.acquire(treePath, "setup")
  const provisioning = checkout(threadId)
  const deletion = call("thread.delete", threadId)
  // Let Stop and ACP disposal finish while the checkout waits for its path.
  await new Promise<void>((resolve) => setImmediate(resolve))
  release()
  const [tree, result] = await Promise.all([provisioning, deletion])
  expect(tree.path).toBe(treePath)
  expect(result).toMatchObject({
    worktreeIds: [tree.id],
    retainedWorktreeIds: [tree.id],
  })
  expect(store.threads.get(threadId)).toBeUndefined()
  expect(store.worktrees.get(tree.id)?.status).toBe("active")
  expect(existsSync(tree.path)).toBe(true)
})

it("preserves the subtree and blocks new admissions when ACP teardown fails", async () => {
  const { store, ctx, root, create, call, post, checkout } = await setup()
  const target = create(root)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const acp = Reflect.get(ctx, "acp") as {
    disposeThread(threadId: string): Promise<void>
  }
  const dispose = vi
    .spyOn(acp, "disposeThread")
    .mockImplementationOnce(async () => {
      expect(store.orchestrator.inTransaction).toBe(false)
      entered.resolve()
      await release.promise
      throw new Error("process still running")
    })
  await expect(call("thread.delete", root)).rejects.toThrow(/main root/)
  expect(dispose).not.toHaveBeenCalled()
  const deletion = call("thread.delete", target)
  await Promise.race([entered.promise, deletion])
  try {
    await expect(post(target)).rejects.toThrow(/delet/i)
    await expect(checkout(target)).rejects.toThrow(/delet/i)
    expect(() => create(target)).toThrow(/delet/i)
  } finally {
    release.resolve()
  }
  await expect(deletion).rejects.toThrow(/process still running/)
  expect(store.threads.get(target)).toBeDefined()
  await call("thread.delete", target)
  expect(store.threads.get(target)).toBeUndefined()
})

it("reports a dirty checkout retained by the managed thread_delete tool", async () => {
  const { store, ctx, root, lead, create, checkout } = await setup()
  const target = create(root)
  const tree = await checkout(target)
  const draft = join(tree.path, "draft")
  writeFileSync(draft, "keep")
  store.agents.update(lead, { permissionPolicy: "full_access" })
  const session = store.memberSessions.upsert({
    threadId: root,
    agentProfileId: lead,
  })
  const turn = store.turns.start({
    threadId: root,
    memberSessionId: session.id,
    agentProfileId: lead,
  })
  await expect(
    ctx.rpc.dispatch("collab.invoke", {
      tool: "thread_delete",
      threadId: root,
      agentProfileId: lead,
      params: { threadIds: [target] },
    }),
  ).resolves.toEqual({
    deletedThreadIds: [target],
    retainedWorktreeIds: [tree.id],
  })
  store.turns.complete({ turnId: turn.id })
  expect(store.threads.get(target)).toBeUndefined()
  expect(store.worktrees.get(tree.id)?.status).toBe("active")
  expect(readFileSync(draft, "utf8")).toBe("keep")
}, 20000)
