import type { MessageDelivery } from "@heph/protocol"
import { Button, IconButton, Textarea } from "@heph/ui"
import { ArrowUpToLine, Paperclip, Pencil, X } from "lucide-react"
import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"

function pending(item: MessageDelivery) {
  return (
    item.kind === "queue" &&
    (item.status === "queued" || item.status === "paused")
  )
}

export function QueueStrip({
  threadId,
  onRestore,
}: {
  threadId: string
  onRestore: (text: string) => void
}) {
  const { stores, client, t, toast } = useApp()
  const agents = useStore(stores.agent)
  const rows = useStore(stores.messageDeliveries).filter(
    (item) => item.threadId === threadId,
  )
  const queue = rows.filter(pending).sort((a, b) => a.position - b.position)
  const notes = rows
    .filter(
      (item) =>
        item.kind === "note" &&
        (item.status === "queued" ||
          item.status === "expired" ||
          item.status === "fetched"),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  // Keep the original revision even if another client edits the queue.
  const [edit, setEdit] = useState<MessageDelivery>()
  const current = edit && rows.find((item) => item.id === edit.id)
  useEffect(() => {
    // The worker can claim a message while the editor is still open.
    // A successful edit may be dispatched before its RPC response arrives.
    if (busy || !edit || !current || pending(current)) return
    setEdit(undefined)
    onRestore(edit.body)
    toast.show({
      title:
        current.status === "claimed" || current.status === "dispatched"
          ? t.queueStarted
          : t.queueChanged,
      tone: "warn",
    })
  }, [busy, edit, current, onRestore, t, toast])

  const items = [...queue, ...notes]
  if (!items.length) return null
  const visible = expanded ? items : items.slice(0, 2)

  async function run(
    op: "edit" | "reorder" | "promote" | "cancel" | "resume" | "discard",
    fields: Record<string, unknown> = {},
  ) {
    setBusy(true)
    try {
      await client.call(`delivery.${op}`, { threadId, ...fields })
      if (op === "edit") setEdit(undefined)
    } catch (error) {
      if (op === "edit" && edit) {
        // Reconcile if the RPC beats the WS event. Avoid treating arbitrary
        // network errors as evidence that a worker has started.
        const deliveries = stores.messageDeliveries
        const latest = () =>
          deliveries.getSnapshot().find((row) => row.id === edit.id)
        const before = latest()
        if (before && pending(before) && before.revision === edit.revision) {
          const snapshot = await client
            .call<MessageDelivery[]>("delivery.list", { threadId })
            .catch(() => undefined)
          const fresh = snapshot?.find((row) => row.id === edit.id)
          if (fresh && fresh.revision > before.revision)
            deliveries.set((prev) =>
              prev.map((row) => (row === before ? fresh : row)),
            )
        }
        const row = latest()
        if (row && !pending(row)) return
        if (row && row.revision !== edit.revision) {
          setEdit(undefined)
          onRestore(edit.body)
          toast.show({ title: t.queueChanged, tone: "warn" })
          return
        }
      }
      toast.show({
        title: error instanceof Error ? error.message : t.requestFailed,
        tone: "fail",
      })
    } finally {
      setBusy(false)
    }
  }
  function save() {
    if (!edit?.body.trim() || busy) return
    const { id, revision, body } = edit
    void run("edit", { id, revision, body })
  }

  return (
    <section
      aria-label={t.queueMessage}
      className="mx-2 mb-2 max-h-[25vh] overflow-y-auto rounded-[10px] bg-tray px-2 text-[12px] text-ink-secondary shadow-hairline"
    >
      {queue.some((item) => item.status === "paused") && (
        <div className="flex items-center gap-1 py-1 shadow-hairline">
          <span className="mr-auto pl-1 font-medium text-status-warn-fg">
            {t.queuePaused}
          </span>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || !!edit}
            onClick={() => void run("discard")}
          >
            {t.queueDiscard}
          </Button>
          <Button
            size="sm"
            disabled={busy || !!edit}
            onClick={() => void run("resume")}
          >
            {t.queueResume}
          </Button>
        </div>
      )}
      {visible.map((item, index) => {
        const { id, status, agentProfileId, attachments } = item
        const target =
          agents.find((agent) => agent.id === agentProfileId)?.name ??
          agentProfileId ??
          t.lead
        const isNote = item.kind === "note"
        return (
          <div key={id} className="flex min-w-0 items-center gap-1 py-1.5">
            <div className="min-w-0 flex-1 px-1">
              <div className="flex items-center gap-1 text-[11px] text-ink-muted">
                {isNote ? (
                  <span>
                    {status === "expired"
                      ? t.noteExpired
                      : status === "fetched"
                        ? t.noteFetched
                        : t.notePending}
                  </span>
                ) : (
                  <span className="font-mono">#{index + 1}</span>
                )}
                <span className="truncate">{target}</span>
                {!!attachments?.length && (
                  <span className="inline-flex items-center gap-0.5">
                    <Paperclip aria-label={t.queueAttachments} size={11} />
                    {attachments.length}
                  </span>
                )}
              </div>
              {edit?.id === id ? (
                <Textarea
                  aria-label={t.queueEdit}
                  rows={2}
                  value={edit.body}
                  disabled={busy}
                  onChange={(event) =>
                    setEdit({ ...edit, body: event.target.value })
                  }
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.stopPropagation()
                      setEdit(undefined)
                    }
                  }}
                  onEnter={(event) => {
                    if (!event.shiftKey) {
                      event.preventDefault()
                      save()
                    }
                  }}
                />
              ) : (
                <div className="line-clamp-2 whitespace-pre-wrap break-words">
                  {item.body}
                </div>
              )}
            </div>
            {isNote ? (
              status === "expired" && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void run("promote", { id })}
                >
                  {t.queueRequeue}
                </Button>
              )
            ) : edit?.id === id ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setEdit(undefined)}
                >
                  {t.cancel}
                </Button>
                <Button
                  size="sm"
                  disabled={busy || !edit.body.trim()}
                  onClick={save}
                >
                  {t.save}
                </Button>
              </>
            ) : (
              <>
                {index > 0 && (
                  <IconButton
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t.queuePromote}
                    title={t.queuePromote}
                    disabled={busy || !!edit}
                    onClick={() =>
                      void run("reorder", {
                        ids: [
                          id,
                          ...queue
                            .filter((row) => row.id !== id)
                            .map((row) => row.id),
                        ],
                      })
                    }
                  >
                    <ArrowUpToLine size={13} />
                  </IconButton>
                )}
                <IconButton
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t.queueEdit}
                  title={t.queueEdit}
                  disabled={busy || !!edit}
                  onClick={() => {
                    setExpanded(true)
                    setEdit(item)
                  }}
                >
                  <Pencil size={13} />
                </IconButton>
                <IconButton
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t.queueWithdraw}
                  title={t.queueWithdraw}
                  disabled={busy}
                  onClick={() => void run("cancel", { id })}
                >
                  <X size={14} />
                </IconButton>
              </>
            )}
          </div>
        )
      })}
      {items.length > 2 && (
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={expanded}
          disabled={!!edit}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? t.showLess : `${t.showMore} (+${items.length - 2})`}
        </Button>
      )}
    </section>
  )
}
