import { Button, Dialog as Modal } from "@heph/ui"
import { Download, Loader2 } from "lucide-react"
import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { hydrateStores } from "../hydration.js"
import { isImeCompositionKey as isImeEnterEvent } from "../lib/ime.js"
import type { CliSessionSummary } from "../rpc-client.js"

export function SessionImportModal({ onClose }: { onClose: () => void }) {
  const { client, stores, t, toast, navigate } = useApp()
  const labels = t.sessionImport
  const [sessions, setSessions] = useState<CliSessionSummary[]>()
  const [filter, setFilter] = useState("")
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState("")
  useEffect(() => {
    let current = true
    client
      .sessionImportList({ limit: 50 })
      .then((list) => {
        if (current) setSessions(list)
      })
      .catch(() => {
        if (current) setError(t.requestFailed)
      })
    return () => {
      current = false
    }
  }, [client, t.requestFailed])
  const sourceLabel = (s: CliSessionSummary) =>
    s.source === "claude" ? labels.sourceClaude : labels.sourceCodex
  const visible = sessions?.filter((s) =>
    [s.title, s.cwd, s.source, sourceLabel(s)].some((value) =>
      value.toLowerCase().includes(filter.trim().toLowerCase()),
    ),
  )
  async function copy({ source, filePath }: CliSessionSummary) {
    if (busy) return
    setBusy(filePath)
    setError("")
    try {
      const { channelId, threadId } = await client.sessionImport({
        source,
        filePath,
      })
      try {
        await hydrateStores(client, stores)
        toast.show({ title: labels.importedToast, tone: "done" })
      } catch {
        toast.show({
          title: labels.importedToast,
          description: t.requestFailed,
          tone: "warn",
        })
      }
      navigate({ kind: "channel", channelId, threadId })
      onClose()
    } catch {
      setError(t.requestFailed)
      setBusy(undefined)
    }
  }
  return (
    <Modal
      open
      size="lg"
      title={labels.title}
      closeLabel={t.close}
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <div className="space-y-3" data-testid="session-import-modal">
        <input
          className="w-full rounded-lg bg-subtle px-3 py-2 text-sm"
          aria-label={labels.filterPlaceholder}
          placeholder={labels.filterPlaceholder}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          onKeyDown={(event) => {
            if (isImeEnterEvent(event)) event.stopPropagation()
          }}
        />
        {error && <p role="alert">{error}</p>}
        {!error && !visible?.length && (
          <p role="status" className="text-sm text-ink-muted">
            {sessions ? labels.empty : labels.loading}
          </p>
        )}
        <ul className="max-h-[50vh] space-y-1 overflow-y-auto">
          {visible?.map((session) => (
            <li
              key={session.filePath}
              className="flex items-center gap-3 rounded-lg p-2 hover:bg-hover"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-2 text-xs text-ink-secondary">
                  <span className="rounded bg-subtle px-1.5 py-0.5 font-medium">
                    {sourceLabel(session)}
                  </span>
                  {labels.messagesCount(session.messageCount)}
                  <time>{new Date(session.updatedAt).toLocaleString()}</time>
                </div>
                <p className="truncate text-sm font-medium">{session.title}</p>
                <p
                  className="truncate font-mono text-xs text-ink-muted"
                  title={session.cwd}
                >
                  {session.cwd}
                </p>
              </div>
              <Button
                size="icon-sm"
                aria-label={labels.importButton}
                title={labels.importButton}
                variant="secondary"
                type="button"
                data-testid="session-import-action"
                disabled={!!busy}
                onClick={() => void copy(session)}
              >
                {busy === session.filePath ? (
                  <Loader2 className="animate-spin" size={14} />
                ) : (
                  <Download size={14} />
                )}
              </Button>
            </li>
          ))}
        </ul>
      </div>
    </Modal>
  )
}
