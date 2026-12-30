import { EventEmitter, once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runGit } from "@heph/node-kit/git"
import { afterEach, expect, it, vi } from "vitest"
import { WebSocket } from "ws"
import { registerGitWatch } from "./git-watch.js"

const open = new Map<EventEmitter, string>()
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>()
  return {
    ...fs,
    // macOS sandbox may refuse FSEvents. Replay the rename bursts Git
    // generates against actual git-dir and common-dir paths.
    watch: (path: string, _options: unknown, listener: () => void) => {
      const watcher = new EventEmitter()
      watcher.on("change", listener)
      open.set(watcher, path)
      return Object.assign(watcher, { close: () => open.delete(watcher) })
    },
  }
})

function change(path: string, name: string) {
  for (const [listener, dir] of open) {
    if (dir.endsWith(path)) listener.emit("change", "rename", name)
  }
}

const cleanup: (() => void)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0)) stop()
  await vi.waitFor(() => expect(open.size).toBe(0))
})

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "heph-git-watch-"))
  const root = join(dir, "root")
  const linked = join(dir, "linked")
  const server = createServer()
  const dispatch = vi.fn(async (_method: string, raw: unknown) => {
    const { workspaceId, threadId } = raw as {
      workspaceId: string
      threadId?: string
    }
    if (workspaceId !== "project") throw new Error("Unknown workspace")
    return { workspaceId, rootPath: threadId ? linked : root }
  })
  const stop = registerGitWatch({
    rpc: { register: vi.fn(), dispatch },
    http: {
      register(route) {
        if (route.kind !== "ws") throw new Error("Expected WS")
        expect(route.path).toBe("/api/git/watch")
        server.on("upgrade", route.handler)
      },
    },
  })
  cleanup.push(
    stop,
    () => server.close(),
    () => rmSync(dir, { recursive: true, force: true }),
  )
  await runGit(dir, ["init", "-b", "main", root])
  await runGit(root, [
    "-c",
    "user.email=watch@test",
    "-c",
    "user.name=watch",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  ])
  await runGit(root, ["worktree", "add", "-b", "child", linked])
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No address")
  const port = address.port
  function connect(query: string) {
    return new WebSocket(`ws://127.0.0.1:${port}/api/git/watch?${query}`)
  }
  async function subscribe(threadId?: string) {
    const ws = connect(
      `workspaceId=project${threadId ? `&threadId=${threadId}` : ""}`,
    )
    expect(JSON.parse(String((await once(ws, "message"))[0]))).toMatchObject({
      type: "git.ready",
    })
    const events: unknown[] = []
    ws.on("message", (raw) => events.push(JSON.parse(String(raw))))
    return { ws, events }
  }
  return { root, linked, subscribe, connect, dispatch, stop }
}

it("shares refs across linked worktrees, coalesces index replaces, and releases subscriptions", async () => {
  const { root, linked, subscribe, stop } = await fixture()
  expect(open.size).toBe(0)
  const main = await subscribe()
  const child = await subscribe("child")
  const other = await subscribe("child")
  expect(open.size).toBe(4)
  const expected = {
    type: "git.changed",
    workspaceId: "project",
    threadId: "child",
  }
  for (const version of ["one", "two"]) {
    writeFileSync(join(linked, "test.txt"), version)
    await runGit(linked, ["add", "test.txt"])
    for (const name of ["index.lock", "index", "index"])
      change("/worktrees/linked", name)
    await vi.waitFor(() => expect(child.events).toEqual([expected]), {
      timeout: 3000,
    })
    child.events.length = 0
  }
  expect(main.events).toEqual([])
  await vi.waitFor(() => expect(other.events).toEqual([expected, expected]))
  other.ws.close()
  await once(other.ws, "close")
  expect(open.size).toBe(4)
  await runGit(root, ["branch", "shared"])
  change("/.git/refs", "heads/shared")
  await vi.waitFor(
    () => {
      expect(child.events).toEqual([expected])
      expect(main.events).toEqual([
        { type: "git.changed", workspaceId: "project" },
      ])
    },
    { timeout: 3000 },
  )
  const closed = once(child.ws, "close")
  await runGit(root, ["worktree", "remove", "--force", linked])
  change("/worktrees/linked", "HEAD")
  expect((await closed)[0]).toBe(1001)
  await vi.waitFor(() => expect(open.size).toBe(3))
  const shutdown = once(main.ws, "close")
  stop()
  await shutdown
  await vi.waitFor(() => expect(open.size).toBe(0))
}, 15000)

it("rejects path-only and unknown subscriptions and frees the last listener on disconnect", async () => {
  const { root, connect, dispatch, subscribe } = await fixture()
  for (const query of [`worktreePath=${root}`, "workspaceId=unknown"]) {
    expect((await once(connect(query), "close"))[0]).toBe(1008)
  }
  expect(dispatch).toHaveBeenCalledTimes(1)
  expect(open.size).toBe(0)
  const { ws } = await subscribe()
  expect(open.size).toBe(3)
  ws.close()
  await once(ws, "close")
  await vi.waitFor(() => expect(open.size).toBe(0))
})

it("continues invalidating after native watch resource exhaustion", async () => {
  const { linked, subscribe } = await fixture()
  const { events } = await subscribe("child")
  for (const listener of open.keys())
    listener.emit("error", new Error("EMFILE"))
  writeFileSync(join(linked, "a"), "new")
  await runGit(linked, ["add", "a"])
  await vi.waitFor(
    () =>
      expect(events).toContainEqual({
        type: "git.changed",
        workspaceId: "project",
        threadId: "child",
      }),
    { timeout: 4000 },
  )
}, 10000)

it("coalesces changes until the socket drains", async () => {
  const { subscribe } = await fixture()
  const { events } = await subscribe()
  const buffered = vi
    .spyOn(WebSocket.prototype, "bufferedAmount", "get")
    .mockReturnValue(1)
  try {
    change("/.git", "index")
    await vi.waitFor(() =>
      expect(buffered.mock.calls.length).toBeGreaterThanOrEqual(2),
    )
    expect(events).toEqual([])
  } finally {
    buffered.mockRestore()
  }
  await vi.waitFor(() =>
    expect(events).toEqual([{ type: "git.changed", workspaceId: "project" }]),
  )
})

it("destroys upgrades received after disposal", async () => {
  const { connect, stop, dispatch } = await fixture()
  stop()
  const ws = connect("workspaceId=project")
  await once(ws, "error")
  expect(ws.readyState).not.toBe(WebSocket.OPEN)
  expect(dispatch).not.toHaveBeenCalled()
})
