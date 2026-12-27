import type { Listenable } from "../sessions/index.js"
export interface WorkspaceStores {
  workspace?: Listenable<
    readonly { id: string; name: string; rootPath: string }[]
  >
  channel?: Listenable<readonly { id: string; workspaceId: string }[]>
  thread: Listenable<readonly { id: string; channelId: string }[]>
}
export interface RuntimeNav {
  openThread(input: { channelId: string; threadId: string }): void
}
export interface WorkspaceItem {
  workspaceId: string
  title: string
  path: string
  sessionIds: string[]
}
export interface WorkspaceSuite {
  workspaces: {
    list: Listenable<{ items: WorkspaceItem[]; archivedSessionIds: string[] }>
  }
  uiWorkspace: { openSession(sessionId: string): void }
  dispose(): void
}
export function createWorkspaceSuite({
  stores,
  nav,
  onOpenSession,
}: {
  stores: WorkspaceStores
  nav?: RuntimeNav
  onOpenSession?: (sessionId: string) => void
}): WorkspaceSuite {
  const { workspace, channel, thread } = stores
  function project() {
    const items: WorkspaceItem[] = (workspace?.getSnapshot() ?? []).map(
      (w) => ({
        workspaceId: w.id,
        title: w.name,
        path: w.rootPath,
        sessionIds: [],
      }),
    )
    const groups = new Map(
      items.map((item) => [item.workspaceId, item.sessionIds]),
    )
    const channels = new Map(
      channel?.getSnapshot().map((c) => [c.id, groups.get(c.workspaceId)]),
    )
    for (const row of thread.getSnapshot())
      channels.get(row.channelId)?.push(row.id)
    return { items, archivedSessionIds: [] }
  }
  let snapshot = project()
  const listeners = new Set<() => void>()
  function update() {
    snapshot = project()
    for (const listener of [...listeners]) listener()
  }
  const stops = [workspace, channel, thread].map((store) =>
    store?.subscribe(update),
  )
  return {
    workspaces: {
      list: {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          if (!stops.length) return () => {}
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
      },
    },
    uiWorkspace: {
      openSession(sessionId) {
        const row = thread.getSnapshot().find((t) => t.id === sessionId)
        if (!row) throw new Error(`Unknown session "${sessionId}"`)
        nav?.openThread({ channelId: row.channelId, threadId: sessionId })
        onOpenSession?.(sessionId)
      },
    },
    dispose() {
      for (const stop of stops.splice(0)) stop?.()
      listeners.clear()
    },
  }
}
