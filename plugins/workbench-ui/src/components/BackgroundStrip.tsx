import { Button } from "@heph/ui"
import { ChevronDown } from "lucide-react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { formatDurationMs } from "../lib/format.js"
import { useAgentLabels } from "../lib/useAgentLabels.js"
import { useNow } from "../lib/useNow.js"
import { useThreadActivity } from "../lib/useThreadActivity.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createStore, type WorkbenchStores } from "../stores.js"

interface Terminal {
  ptyId: string
  threadId?: string
  cwd: string
}

// pty.list is daemon-wide. Share its timer and in-flight request across all
// visible composers, then stop listening when the last one unmounts.
const polls = new WeakMap<
  DaemonRpcClient,
  ReturnType<typeof createTerminalPoll>
>()

function createTerminalPoll(
  client: DaemonRpcClient,
  daemon: WorkbenchStores["daemon"],
) {
  const sessions = createStore<Terminal[]>([])
  let subscribers = 0
  let unsubscribe: () => void
  let timer: ReturnType<typeof setTimeout> | undefined
  let active = false
  let endpoint = client.endpointGeneration
  let generation = 0
  let pending: Promise<Terminal[]> | undefined

  function sync() {
    const online = daemon.getSnapshot().state === "online"
    const enabled =
      subscribers > 0 && online && document.visibilityState !== "hidden"
    if (!online || endpoint !== client.endpointGeneration) pending = undefined
    if (enabled === active && endpoint === client.endpointGeneration) return
    active = enabled
    endpoint = client.endpointGeneration
    const current = ++generation
    clearTimeout(timer)
    sessions.set(() => [])
    if (!active) return

    async function refresh() {
      let request: Promise<Terminal[]> | undefined
      try {
        pending ??= client.call<Terminal[]>("pty.list", {})
        request = pending
        const rows = await request
        if (
          current === generation &&
          endpoint === client.endpointGeneration &&
          Array.isArray(rows)
        ) {
          sessions.set(() => rows)
        }
      } catch {
        // The terminal plugin may be temporarily unavailable.
      } finally {
        if (pending === request) pending = undefined
        if (current === generation) timer = setTimeout(refresh, 10_000)
      }
    }
    void refresh()
  }
  return {
    getSnapshot: sessions.getSnapshot,
    subscribe(listener: () => void) {
      const off = sessions.subscribe(listener)
      if (++subscribers === 1) {
        unsubscribe = daemon.subscribe(sync)
        document.addEventListener("visibilitychange", sync)
        sync()
      }
      return () => {
        off()
        if (--subscribers) return
        unsubscribe()
        document.removeEventListener("visibilitychange", sync)
        sync()
      }
    },
  }
}

export function BackgroundStrip({
  threadId,
  expanded,
  onToggle,
}: {
  threadId: string
  expanded: boolean
  onToggle: () => void
}) {
  const { t, client, stores } = useApp()
  const labels = useAgentLabels()
  const { holds, threadIds } = useThreadActivity(threadId)
  // Managed children already have the composer's interactive roster shortcut.
  const backgroundCount = holds.reduce((n, h) => n + h.backgroundTaskCount, 0)
  const now = useNow(backgroundCount > 0)
  let poll = polls.get(client)
  if (!poll) {
    poll = createTerminalPoll(client, stores.daemon)
    polls.set(client, poll)
  }
  const sessions = useStore(poll)
  const terminals = sessions.filter(
    (s) => s.threadId && threadIds.has(s.threadId),
  )
  if (!backgroundCount && !terminals.length) return null
  const start = Math.min(...holds.map((h) => Date.parse(h.heldSince)))
  const duration = formatDurationMs(now - start)
  const summary = [
    holds.some((h) => h.threadId === threadId) && t.replyComplete,
    backgroundCount > 0 && t.queueBackground(backgroundCount),
    duration,
    terminals.length > 0 && t.terminalSessions(terminals.length),
  ]
    .filter(Boolean)
    .join(" · ")
  return (
    <div className="w-full text-xs text-ink-secondary">
      <div className="border-t-[0.5px] border-hairline">
        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-start tabular-nums"
          aria-expanded={expanded}
          onClick={onToggle}
        >
          <ChevronDown size={13} className={expanded ? "rotate-180" : ""} />
          {summary}
        </Button>
        {expanded && (
          <div className="max-h-32 overflow-y-auto px-3 pb-2">
            {holds.map((h) => (
              <div key={h.handleId}>
                {t.providerBackground} ·{" "}
                {labels.get(h.agentProfileId)?.name ?? h.agentProfileId} ×{" "}
                {h.backgroundTaskCount}
              </div>
            ))}
            {terminals.map((s) => (
              <div key={s.ptyId} className="truncate">
                {t.terminal} · {s.cwd}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
