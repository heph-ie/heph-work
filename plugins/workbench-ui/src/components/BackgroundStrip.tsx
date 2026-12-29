import { Button } from "@heph/ui"
import { ChevronDown } from "lucide-react"
import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { useThreadActivity } from "../lib/useThreadActivity.js"

interface Terminal {
  ptyId: string
  threadId?: string
  cwd: string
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
  const { t, client } = useApp()
  const { activeTasks, holds, threadIds, backgroundCount } =
    useThreadActivity(threadId)
  const [now, setNow] = useState(Date.now)
  const [sessions, setSessions] = useState<Terminal[]>([])
  useEffect(() => {
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const rows = await client.call<Terminal[]>("pty.list", {})
        if (disposed || !Array.isArray(rows)) return
        setSessions(rows)
        timer = setTimeout(refresh, 10000)
      } catch {
        // Terminal is an optional plugin.
        if (!disposed) setSessions([])
      }
    }
    void refresh()
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [client])
  useEffect(() => {
    if (!backgroundCount) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [backgroundCount])
  const terminals = sessions.filter(
    (s) => s.threadId && threadIds.has(s.threadId),
  )
  if (!backgroundCount && !terminals.length) return null
  const start = Math.min(
    ...(holds.length
      ? holds.map((h) => Date.parse(h.heldSince))
      : activeTasks.map((task) => Date.parse(task.createdAt))),
  )
  const seconds = Number.isFinite(start)
    ? Math.max(0, Math.floor((now - start) / 1000))
    : undefined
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
          {holds.some((h) => h.threadId === threadId)
            ? `${t.replyComplete} · `
            : ""}
          {backgroundCount > 0 && t.queueBackground(backgroundCount)}
          {seconds !== undefined &&
            ` · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`}
          {terminals.length > 0 &&
            `${backgroundCount ? " · " : ""}${t.terminalSessions} ${terminals.length}`}
        </Button>
        {expanded && (
          <div className="max-h-32 overflow-y-auto px-3 pb-2">
            {activeTasks.map((task) => (
              <div key={task.id}>
                {t.delegatedWriters} · {task.title}
              </div>
            ))}
            {holds.map((h) => (
              <div key={h.handleId}>
                {t.providerBackground} · {h.agentProfileId} ×{" "}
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
