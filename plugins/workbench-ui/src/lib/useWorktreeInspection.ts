import { type RefObject, useEffect } from "react"
import { useApp, useEndpointGeneration } from "../app-context.js"
import { useStore } from "../hooks.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createStore, type Store } from "../stores.js"

type Target = { worktreeId: string } | { workspaceId: string; threadId: string }
interface Inspection {
  isGit: boolean
  branch: string | null
  headSha: string
  baseRef: string
  dirtyCount: number
  untrackedCount: number
  ahead: number
  behind: number
  additions?: number
  deletions?: number
  locked: boolean
  activeWriterThreadId: string | null
}
type CheckoutState = "pending" | "ready" | "non_git" | "unavailable"
interface Snapshot {
  data?: Inspection
  error?: string
  pending?: boolean
}
interface Entry {
  target: Target
  snapshot: Store<Snapshot>
  revisions: Map<string, string | null>
  refreshTimer?: ReturnType<typeof setTimeout>
  freshUntil: number
  users: number
  visible: number
  expiry?: ReturnType<typeof setTimeout>
  running?: boolean
  dirty?: boolean
}
interface Cache {
  generation: number
  entries: Map<string, Entry>
  queue: Set<Entry>
  active: number
}

const coalesceFor = 250
const freshFor = 5_000
const idleRetention = 60_000
const idle = createStore<Snapshot>({})
const caches = new WeakMap<DaemonRpcClient, Cache>()

function cacheFor(client: DaemonRpcClient, generation: number) {
  let cache = caches.get(client)
  if (!cache || cache.generation !== generation) {
    cache = { generation, entries: new Map(), queue: new Set(), active: 0 }
    caches.set(client, cache)
  }
  return cache
}

async function inspect(client: DaemonRpcClient, cache: Cache, entry: Entry) {
  cache.queue.delete(entry)
  clearTimeout(entry.refreshTimer)
  entry.refreshTimer = undefined
  cache.active++
  entry.running = true
  entry.dirty = false
  const current = () =>
    !entry.dirty && client.endpointGeneration === cache.generation
  try {
    const data = await client.call<Inspection>("worktree.inspect", entry.target)
    if (current()) {
      entry.freshUntil = Date.now() + freshFor
      entry.snapshot.set(() => ({ data }))
    }
  } catch (cause) {
    if (current()) {
      entry.snapshot.set(({ data }) => ({ data, error: String(cause) }))
    }
  } finally {
    entry.running = false
    cache.active--
    // A newer revision needs one trailing read, behind already queued rows.
    if (entry.dirty && entry.visible) cache.queue.add(entry)
    drain(client, cache)
  }
}

function schedule(
  client: DaemonRpcClient,
  cache: Cache,
  entry: Entry,
  delay = false,
) {
  if (entry.running || cache.queue.has(entry) || entry.refreshTimer) return
  entry.snapshot.set(({ data }) => ({ data, pending: true }))
  const enqueue = () => {
    entry.refreshTimer = undefined
    if (!entry.visible || client.endpointGeneration !== cache.generation) return
    cache.queue.add(entry)
    queueMicrotask(() => drain(client, cache))
  }
  // Keep the previous badge visible. Bound the wait even on a continuous stream.
  if (delay) entry.refreshTimer = setTimeout(enqueue, coalesceFor)
  else enqueue()
}

function drain(client: DaemonRpcClient, cache: Cache) {
  // Keep capacity for an explicit popover request and for removal review.
  for (const entry of cache.queue) {
    if (cache.active >= 2 || client.endpointGeneration !== cache.generation)
      break
    void inspect(client, cache, entry)
  }
}

export function useWorktreeInspectionResource(
  target: Target | undefined,
  watch?: {
    anchor: RefObject<Element | null>
    revision?: string
    owner: string
  },
) {
  const { anchor, revision, owner } = watch ?? {}
  const { client } = useApp()
  const generation = useEndpointGeneration()
  const cache = cacheFor(client, generation)
  const key = target && JSON.stringify(target)
  let entry = key ? cache.entries.get(key) : undefined
  if (key && target && !entry) {
    entry = {
      target,
      snapshot: createStore<Snapshot>({}),
      revisions: new Map(),
      users: 0,
      visible: 0,
      freshUntil: 0,
    }
    cache.entries.set(key, entry)
  }
  const snapshot = useStore(entry?.snapshot ?? idle)

  function refresh() {
    if (!entry || client.endpointGeneration !== generation) return
    if (entry.running) {
      entry.dirty = true
      entry.freshUntil = 0
      return
    }
    entry.snapshot.set(({ data }) => ({ data, pending: true }))
    void inspect(client, cache, entry)
  }

  useEffect(() => {
    if (!entry || !key || (anchor && !anchor.current)) return
    clearTimeout(entry.expiry)
    entry.users++
    let visible = false
    let disposed = false
    function visibility(next: boolean) {
      if (!entry || disposed || visible === next) return
      visible = next
      if (!next) {
        if (--entry.visible === 0) {
          cache.queue.delete(entry)
          clearTimeout(entry.refreshTimer)
          entry.refreshTimer = undefined
        }
        return
      }
      entry.visible++
      if (client.endpointGeneration !== generation) return
      if (entry.running) return
      const { data, error } = entry.snapshot.getSnapshot()
      if (!error && data && Date.now() < entry.freshUntil) return
      if (anchor) schedule(client, cache, entry)
      else {
        entry.snapshot.set(() => ({ data, pending: true }))
        void inspect(client, cache, entry)
      }
    }
    const observer =
      anchor?.current && typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(([item]) => visibility(item.isIntersecting))
        : undefined
    if (observer && anchor?.current) observer.observe(anchor.current)
    else visibility(true)
    return () => {
      visibility(false)
      disposed = true
      observer?.disconnect()
      if (entry && --entry.users === 0) {
        entry.expiry = setTimeout(
          () => cache.entries.delete(key),
          idleRetention,
        )
      }
    }
  }, [anchor, cache, client, entry, generation, key])

  // Sidebar timestamps and roster tool IDs are independent revision sources.
  // Changes do not reattach the visibility observer or remount the row.
  useEffect(() => {
    if (
      !entry ||
      owner === undefined ||
      client.endpointGeneration !== generation
    )
      return
    const previous = entry.revisions.get(owner)
    const stamp = revision ?? null
    entry.revisions.set(owner, stamp)
    if (previous === undefined || previous === stamp) return
    entry.freshUntil = 0
    if (entry.running) entry.dirty = true
    else if (entry.visible) schedule(client, cache, entry, true)
  }, [cache, client, entry, generation, owner, revision])

  const state: CheckoutState =
    snapshot.error !== undefined
      ? "unavailable"
      : !snapshot.data
        ? "pending"
        : snapshot.data.isGit
          ? "ready"
          : "non_git"
  return { ...snapshot, state, refresh }
}

export function useWorktreeInspection(
  anchor: RefObject<Element | null>,
  target: Target | undefined,
  revision?: string,
  owner = "row",
) {
  return useWorktreeInspectionResource(target, { anchor, revision, owner }).data
}
