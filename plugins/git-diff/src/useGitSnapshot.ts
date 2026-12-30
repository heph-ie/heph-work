import type { GitStatus as NodeGitStatus } from "@heph/node-kit/git"
import type { HephClientContext } from "@heph/plugin-sdk/client"
import { formatErrorMessage, useAsyncResource } from "@heph/ui"
import { useCallback, useEffect, useRef, useState } from "react"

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
  const { worktreePath, workspaceId, threadId } = scope
  // Review all can start before a refresh settles. Share the request so
  // the new diff is never paired with the previous overview's status.
  const latest = useRef<Promise<GitStatus | null>>(Promise.resolve(null))
  const status = useAsyncResource(
    () => {
      const request = ctx.rpc.call<GitStatus>("worktree.status", {
        worktreePath,
      })
      latest.current = request
      return request
    },
    { key: worktreePath },
  )
  const [refreshKey, setKey] = useState(0)
  const refresh = useCallback(() => {
    setKey((n) => n + 1)
    void status.refresh()
  }, [status.refresh])
  const revision = JSON.stringify([workspaceId, threadId, turns])
  const previous = useRef(revision)
  useEffect(() => {
    if (previous.current === revision) return
    previous.current = revision
    refresh()
  }, [revision, refresh])

  useEffect(() => {
    let socket: WebSocket | undefined
    let retry: number | undefined
    let delay = 1000
    function scheduleRetry() {
      if (!visible() || retry !== undefined) return
      retry = window.setTimeout(() => {
        retry = undefined
        connect()
      }, delay)
      delay = Math.min(delay * 2, 30000)
    }
    function visible() {
      return document.visibilityState !== "hidden"
    }
    function connect() {
      if (!workspaceId || socket || retry !== undefined || !visible()) return
      try {
        const ws = ctx.ws.open("/api/git/watch", {
          workspaceId,
          ...(threadId ? { threadId } : {}),
        })
        socket = ws
        ws.onopen = () => {
          if (socket !== ws) return
          if (delay > 1000) refresh()
          delay = 1000
        }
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
          if (socket !== ws) return
          socket = undefined
          scheduleRetry()
        }
      } catch {
        scheduleRetry()
      }
    }
    function disconnect() {
      window.clearTimeout(retry)
      retry = undefined
      delay = 1000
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
  return {
    status: status.data,
    readStatus: () => latest.current,
    error:
      status.status === "failed" ? formatErrorMessage(status.error) : undefined,
    refreshKey,
    refresh,
  }
}
