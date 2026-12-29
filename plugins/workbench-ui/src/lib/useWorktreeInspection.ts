import { type RefObject, useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import type { DaemonRpcClient } from "../rpc-client.js"

type Target = { worktreeId: string } | { workspaceId: string; threadId: string }
interface Inspection {
  isGit?: boolean
  branch?: string | null
  additions?: number
  deletions?: number
  locked?: boolean
  activeWriterThreadId?: string | null
}
interface Request {
  started?: number
  result: Promise<Inspection>
}

const requests = new WeakMap<DaemonRpcClient, Map<string, Request>>()
function inspect(client: DaemonRpcClient, target: Target, since: number) {
  const queue = requests.get(client) ?? new Map<string, Request>()
  requests.set(client, queue)
  const key = JSON.stringify(target)
  const existing = queue.get(key)
  // A changed revision requires a new inspection if Git was already queried.
  if (existing && (existing.started === undefined || existing.started >= since))
    return existing.result
  // Leave two inspection slots free for the branch popover and removal review.
  const previous = existing ?? Array.from(queue.values()).at(-2)
  const request: Request = {
    result: Promise.allSettled([
      previous?.result,
      new Promise((resolve) => setTimeout(resolve, 50)),
    ])
      .then(() => {
        request.started = performance.now()
        return client.call<Inspection>("worktree.inspect", target)
      })
      .finally(() => {
        if (queue.get(key) === request) queue.delete(key)
      }),
  }
  queue.set(key, request)
  return request.result
}

export function useWorktreeInspection(
  anchor: RefObject<Element | null>,
  target: Target | undefined,
  revision?: string,
) {
  const { client } = useApp()
  const worktreeId =
    target && "worktreeId" in target ? target.worktreeId : undefined
  const workspaceId =
    target && "workspaceId" in target ? target.workspaceId : undefined
  const threadId = target && "threadId" in target ? target.threadId : undefined
  const key = JSON.stringify([worktreeId, workspaceId, threadId, revision])
  const [snapshot, setSnapshot] = useState<{
    key: string
    client: DaemonRpcClient
    data: Inspection
  }>()
  useEffect(() => {
    const node = anchor.current
    const params = worktreeId
      ? { worktreeId }
      : workspaceId && threadId
        ? { workspaceId, threadId }
        : undefined
    if (!node || !params) return
    let timeout: ReturnType<typeof setTimeout>
    let generation = 0
    function schedule(visible: boolean) {
      const current = ++generation
      clearTimeout(timeout)
      if (!visible || !params) {
        setSnapshot(undefined)
        return
      }
      const since = performance.now()
      timeout = setTimeout(() => {
        inspect(client, params, since).then(
          (data) => {
            if (current === generation) setSnapshot({ key, client, data })
          },
          () => {
            if (current === generation) setSnapshot(undefined)
          },
        )
      }, 250)
    }
    const observer =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver((entries) =>
            schedule(entries[0].isIntersecting),
          )
    if (observer) observer.observe(node)
    else schedule(true)
    return () => {
      generation++
      clearTimeout(timeout)
      observer?.disconnect()
    }
  }, [client, anchor, key, worktreeId, workspaceId, threadId])
  return snapshot?.client === client && snapshot.key === key
    ? snapshot.data
    : undefined
}
