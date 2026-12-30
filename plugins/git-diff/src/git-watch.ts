import { existsSync, unwatchFile, watch, watchFile } from "node:fs"
import { realpath } from "node:fs/promises"
import type { IncomingMessage } from "node:http"
import { dirname, join } from "node:path"
import type { Duplex } from "node:stream"
import { getGitStatus, resolveGitCommonDir, runGit } from "@heph/node-kit/git"
import type { HephHostContext } from "@heph/plugin-sdk/host"
import { WebSocket, WebSocketServer } from "ws"
import { resolveGitScope } from "./git-scope.js"

type Listener = (removed: boolean) => void
type Dispose = () => void

// A linked checkout has its own index but shares refs with the main checkout.
class WatchPool {
  private entries = new Map<
    string,
    { listeners: Set<Listener>; stop: Dispose }
  >()

  connect(
    key: string,
    listener: Listener,
    start: (notify: Listener) => Dispose,
  ) {
    let entry = this.entries.get(key)
    if (!entry) {
      const listeners = new Set<Listener>([listener])
      const stop = start((removed) => {
        for (const notify of listeners) notify(removed)
      })
      entry = { listeners, stop }
      this.entries.set(key, entry)
    } else entry.listeners.add(listener)
    return () => {
      if (!entry.listeners.delete(listener) || entry.listeners.size) return
      entry.stop()
      this.entries.delete(key)
    }
  }

  dispose() {
    for (const entry of this.entries.values()) {
      entry.listeners.clear()
      entry.stop()
    }
    this.entries.clear()
  }
}

// Avoid overlapping polls and ignore late results after disconnect.
function pollChanges(
  read: () => Promise<string>,
  changed: () => void,
  interval: number,
) {
  let stopped = false
  let fingerprint: string | undefined
  let timer: NodeJS.Timeout | undefined
  async function poll() {
    try {
      const next = await read()
      if (!stopped && fingerprint !== undefined && fingerprint !== next)
        changed()
      fingerprint = next
    } catch {
      // Transient Git failures during checkout should not end a subscription.
    } finally {
      if (!stopped) timer = setTimeout(poll, interval)
    }
  }
  void poll()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

// If native events are unavailable (e.g. sandboxed FSEvents), use directory
// mtimes. refs/ needs a Git read since a nested rename leaves its mtime intact.
function monitor(
  dir: string,
  onChange: (name: string | null) => void,
  recursive = false,
) {
  let stopFallback: Dispose | undefined
  let closed = false
  const invalidate = () => onChange(null)
  function fallback() {
    if (closed || stopFallback) return
    if (recursive) {
      stopFallback = pollChanges(
        async () =>
          (
            await runGit(
              dirname(dir),
              ["for-each-ref", "--format=%(objectname) %(refname)"],
              { env: { GIT_OPTIONAL_LOCKS: "0" } },
            )
          ).stdout,
        invalidate,
        2000,
      )
    } else {
      watchFile(dir, { interval: 1000 }, invalidate)
      stopFallback = () => unwatchFile(dir, invalidate)
    }
  }
  let watcher: ReturnType<typeof watch> | undefined
  try {
    watcher = watch(dir, { recursive }, (_, name) => onChange(name))
    watcher.on("error", fallback)
  } catch {
    fallback()
  }
  return () => {
    closed = true
    watcher?.close()
    stopFallback?.()
  }
}

function watchRefs(common: string, notify: Listener) {
  const packed = monitor(common, (name) => {
    if (!name || /^(packed-refs|config|refs)$/.test(name)) notify(false)
  })
  const loose = monitor(
    join(common, "refs"),
    (name) => {
      if (!name?.endsWith(".lock")) notify(false)
    },
    true,
  )
  return () => {
    loose()
    packed()
  }
}

const operation =
  /^(HEAD|index|.*_HEAD|MERGE_MSG|MERGE_MODE|BISECT_LOG|rebase-apply|rebase-merge|sequencer|config\.worktree)$/

function watchTree(
  root: string,
  gitDir: string,
  common: string,
  shared: WatchPool,
  notify: Listener,
) {
  let quiet: NodeJS.Timeout | undefined
  let deadline: NodeJS.Timeout | undefined
  let stopped = false
  const flush = () => {
    clearTimeout(quiet)
    clearTimeout(deadline)
    deadline = undefined
    if (!stopped) notify(false)
  }
  const changed: Listener = (removed) => {
    if (stopped) return
    if (removed || !existsSync(join(root, ".git")) || !existsSync(gitDir)) {
      notify(true)
      return
    }
    clearTimeout(quiet)
    quiet = setTimeout(flush, 150)
    deadline ??= setTimeout(flush, 1_000)
  }
  const metadata = monitor(gitDir, (name) => {
    if (!name || operation.test(name) || !existsSync(gitDir)) changed(false)
  })
  const release = shared.connect(common, changed, (emit) =>
    watchRefs(common, emit),
  )

  // Ordinary edits need not touch .git. Poll only while a panel is subscribed.
  const stopPoll = pollChanges(
    async () => {
      if (!existsSync(join(root, ".git")) || !existsSync(gitDir)) {
        changed(true)
        return ""
      }
      return (await getGitStatus(root)).snapshotFingerprint
    },
    () => changed(false),
    5000,
  )
  return () => {
    stopped = true
    stopPoll()
    clearTimeout(quiet)
    clearTimeout(deadline)
    metadata()
    release()
  }
}

// Daemon authenticates plugin upgrades before dispatch. One socket owns one
// subscription. Closing it unsubscribes without a second RPC or durable event.
export function registerGitWatch(ctx: Pick<HephHostContext, "http" | "rpc">) {
  const server = new WebSocketServer({ noServer: true, maxPayload: 1024 })
  const trees = new WatchPool()
  const shared = new WatchPool()
  let disposed = false

  async function subscribe(ws: WebSocket, params: URLSearchParams) {
    const workspaceId = params.get("workspaceId")
    const threadId = params.get("threadId") ?? undefined
    if (!workspaceId || threadId === "") throw new Error("Missing scope")
    const scope = { workspaceId, threadId }
    const { rootPath: root } = await resolveGitScope(ctx, scope)
    const [gitDir, common] = await Promise.all([
      runGit(root, ["rev-parse", "--absolute-git-dir"]).then(({ stdout }) =>
        realpath(stdout.replace(/\r?\n$/, "")),
      ),
      resolveGitCommonDir(root),
    ])
    if (disposed || ws.readyState !== WebSocket.OPEN) return
    let retry: NodeJS.Timeout | undefined
    const changed: Listener = (removed) => {
      if (disposed || ws.readyState !== WebSocket.OPEN) return
      if (removed) {
        ws.close(1001, "Worktree unavailable")
        return
      }
      if (retry) return
      if (ws.bufferedAmount) {
        retry = setTimeout(() => {
          retry = undefined
          changed(false)
        }, 100)
        return
      }
      ws.send(JSON.stringify({ type: "git.changed", ...scope }))
    }
    const release = trees.connect(root, changed, (notify) =>
      watchTree(root, gitDir, common, shared, notify),
    )
    ws.once("close", () => {
      clearTimeout(retry)
      release()
    })
    if (ws.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify({ type: "git.ready", ...scope }))
  }

  ctx.http.register({
    kind: "ws",
    path: "/api/git/watch",
    handler(req, socket, head) {
      if (disposed) {
        socket.destroy()
        return
      }
      const { searchParams } = new URL(req.url ?? "/", "http://localhost")
      server.handleUpgrade(
        req as IncomingMessage,
        socket as Duplex,
        Buffer.from(head),
        (ws) => {
          ws.on("error", () => ws.terminate())
          void subscribe(ws, searchParams).catch(() =>
            ws.close(1008, "Invalid Git scope"),
          )
        },
      )
    },
  })
  return () => {
    disposed = true
    for (const client of server.clients) client.terminate()
    server.close()
    trees.dispose()
  }
}
