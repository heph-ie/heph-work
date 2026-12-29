import { TypedStorage } from "./async-resource.js"

const PREFIX = "heph.stream.v1."
const LIMIT = 50

export interface Anchor {
  entryId: string
  offset: number
}

export function streamAnchorKey(
  daemonId: string,
  workspaceId: string,
  threadId: string,
) {
  return PREFIX + JSON.stringify([daemonId, workspaceId, threadId])
}

function storedKeys() {
  try {
    return Object.keys(window.localStorage).filter((key) =>
      key.startsWith(PREFIX),
    )
  } catch {
    return []
  }
}

export function readAnchor(key: string) {
  return TypedStorage.get<(Anchor & { used: number }) | undefined>(
    key,
    (raw) => {
      const value = JSON.parse(raw)
      if (
        value?.following === false &&
        typeof value.entryId === "string" &&
        Number.isFinite(value.offset)
      )
        return {
          entryId: value.entryId,
          offset: value.offset,
          used: Number.isSafeInteger(value.used) ? value.used : 0,
        }
    },
    undefined,
  )
}

function saveAnchor(key: string, { entryId, offset }: Anchor) {
  // Keep recency with each anchor. No separate index can outlive a failed write.
  const others: { key: string; used: number }[] = []
  for (const other of storedKeys()) {
    if (other === key) continue
    const anchor = readAnchor(other)
    if (anchor) others.push({ key: other, used: anchor.used })
    else TypedStorage.remove(other)
  }
  others.sort((a, b) => b.used - a.used)
  for (const stale of others.slice(LIMIT - 1)) TypedStorage.remove(stale.key)
  const used = (others[0]?.used ?? 0) + 1
  TypedStorage.set(
    key,
    JSON.stringify({ following: false, entryId, offset, used }),
  )
}

// A deletion can arrive before React unmounts the main stream or its drawer.
// Invalidate their pending writes without keeping tombstones for old threads.
const writers = new Set<{ key: string }>()

export function trackAnchor(key: string) {
  const writer = { key }
  writers.add(writer)
  return {
    save(anchor: Anchor) {
      if (writers.has(writer)) saveAnchor(key, anchor)
    },
    clear() {
      TypedStorage.remove(key)
    },
    close() {
      writers.delete(writer)
    },
  }
}

export function removeThreadAnchors(
  daemonId: string,
  removed: (workspaceId: string, threadId: string) => boolean,
) {
  const matches = (key: string) => {
    try {
      const [daemon, workspace, thread] = JSON.parse(key.slice(PREFIX.length))
      return daemon === daemonId && removed(workspace, thread)
    } catch {
      return false
    }
  }
  for (const writer of writers) if (matches(writer.key)) writers.delete(writer)
  for (const key of storedKeys()) if (matches(key)) TypedStorage.remove(key)
}
