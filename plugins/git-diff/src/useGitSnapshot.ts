import type { GitStatus as NodeGitStatus } from "@heph/node-kit/git"
import type { HephClientContext } from "@heph/plugin-sdk/client"
import { useCallback, useEffect, useState } from "react"

export function activeGitPath(ctx: HephClientContext) {
  const state = ctx.workbench.getSnapshot()
  return (
    state.activeWorktreePath ??
    state.activeThread?.repoPath ??
    state.workspaces?.find(({ id }) => id === state.activeWorkspaceId)?.rootPath
  )
}

export interface GitScope {
  worktreePath: string
  workspaceId?: string
  threadId?: string
}
export type GitStatus = Omit<NodeGitStatus, "entries"> & {
  entries?: NodeGitStatus["entries"]
  activeWriter: boolean
}

export function useGitSnapshot(
  ctx: HephClientContext,
  scope: GitScope,
  turns: string,
) {
  const [status, setStatus] = useState<GitStatus>()
  const [error, setError] = useState<string>()
  const [refreshKey, setKey] = useState(0)
  const refresh = useCallback(() => setKey((n) => n + 1), [])
  const { worktreePath, workspaceId, threadId } = scope
  useEffect(() => {
    void turns
    void refreshKey
    let stale = false
    const target = { worktreePath }
    async function load() {
      try {
        const next = await ctx.rpc.call<GitStatus>("worktree.status", target)
        if (stale) return
        setStatus(next)
        setError(undefined)
      } catch (cause) {
        if (!stale) setError(String(cause))
      }
    }
    void load()
    return () => {
      stale = true
    }
  }, [ctx, worktreePath, refreshKey, turns])

  useEffect(() => {
    let socket: WebSocket | undefined
    function visible() {
      return document.visibilityState !== "hidden"
    }
    function connect() {
      if (!workspaceId || socket || !visible()) return
      try {
        const ws = ctx.ws.open("/api/git/watch", {
          workspaceId,
          ...(threadId ? { threadId } : {}),
        })
        socket = ws
        ws.onmessage = ({ data }) => {
          if (socket !== ws || !visible()) return
          try {
            const event = JSON.parse(data)
            if (
              event.type === "git.changed" &&
              event.workspaceId === workspaceId &&
              event.threadId === threadId
            )
              refresh()
          } catch {
            /* Ignore invalid notifications. */
          }
        }
        ws.onclose = () => {
          if (socket === ws) socket = undefined
        }
      } catch {
        /* Polling also covers disconnected remote daemons. */
      }
    }
    function disconnect() {
      const ws = socket
      socket = undefined
      ws?.close()
    }
    function resume() {
      if (!visible()) return disconnect()
      connect()
      refresh()
    }
    connect()
    const timer = window.setInterval(resume, 60000)
    document.addEventListener("visibilitychange", resume)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", resume)
      disconnect()
    }
  }, [ctx, workspaceId, threadId, refresh])
  return { status, error, refreshKey, refresh }
}
