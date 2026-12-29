import type { MessageDelivery } from "@heph/protocol"
import { Button, IconButton, Textarea } from "@heph/ui"
import { ArrowUpToLine, Paperclip, Pencil, X } from "lucide-react"
import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { useAgentLabels } from "../lib/useAgentLabels.js"
import { createStore, type WorkbenchStores } from "../stores.js"

type Deliveries = WorkbenchStores["messageDeliveries"]
interface QueueEdit {
  draft?: Pick<MessageDelivery, "id" | "revision" | "body">
  saving?: symbol
}

// A composer can unmount during a thread switch, including mid-save.
const editors = new WeakMap<Deliveries, ReturnType<typeof createEditors>>()

function createEditors(deliveries: Deliveries) {
  const edits = createStore<ReadonlyMap<string, QueueEdit>>(new Map())
  let unsubscribe: (() => void) | undefined
  function update(id: string, edit?: QueueEdit) {
    const next = new Map(edits.getSnapshot())
    if (edit) next.set(id, edit)
    else next.delete(id)
    edits.set(() => next)
    if (!next.size) {
      unsubscribe?.()
      unsubscribe = undefined
    } else {
      unsubscribe ??= deliveries.subscribe(() => {
        const rows = deliveries.getSnapshot()
        for (const key of edits.getSnapshot().keys()) {
          if (!rows.some((row) => row.id === key)) update(key)
        }
      })
    }
  }
  return { ...edits, update }
}

function editorsFor(deliveries: Deliveries) {
  let store = editors.get(deliveries)
  if (!store) {
    store = createEditors(deliveries)
    editors.set(deliveries, store)
  }
  return store
}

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
  const labels = useAgentLabels()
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
  const [acting, setActing] = useState(false)
  const deliveries = stores.messageDeliveries
  const editor = editorsFor(deliveries)
  const edits = useStore(editor)
  const current = rows.find((row) => edits.has(row.id))
  const session = current && edits.get(current.id)
  // Untouched editors follow the server. Pin the revision on the first change.
  const edit = session?.draft ?? current
  const busy = acting || !!session?.saving
  useEffect(() => {
    // The worker can claim a message while the editor is still open.
    // A successful edit may be dispatched before its RPC response arrives.
    if (busy || !current || pending(current)) return
    const active = editor.getSnapshot().get(current.id)
    if (!active || active.saving) return
    editor.update(current.id)
    if (!active.draft) return
    onRestore(active.draft.body)
    toast.show({
      title:
        current.status === "claimed" || current.status === "dispatched"
          ? t.queueStarted
          : t.queueChanged,
      tone: "warn",
    })
  }, [busy, editor, current, onRestore, t, toast])

  const items = [...queue, ...notes]
  if (!items.length) return null
  const open = expanded || !!edit
  const visible = open ? items : items.slice(0, 2)

  async function run(
    op: "reorder" | "promote" | "cancel" | "resume" | "discard",
    fields: Record<string, unknown> = {},
  ) {
    setActing(true)
    try {
      await client.call(`delivery.${op}`, { threadId, ...fields })
    } catch (error) {
      toast.show({
        title: error instanceof Error ? error.message : t.requestFailed,
        tone: "fail",
      })
    } finally {
      setActing(false)
    }
  }
  async function save() {
    if (!edit?.body.trim() || busy) return
    const { id, revision, body } = edit
    const saving = Symbol()
    const endpoint = client.endpointGeneration
    const isCurrent = () =>
      client.endpointGeneration === endpoint &&
      editor.getSnapshot().get(id)?.saving === saving
    editor.update(id, { ...session, saving })
    try {
      await client.call("delivery.edit", { threadId, id, revision, body })
      if (isCurrent()) editor.update(id)
    } catch (error) {
      if (!isCurrent()) return
      // The RPC can beat its WS event. Reconcile against a matching revision
      // even when hydration replaced the row object during the list request.
      const latest = () => deliveries.getSnapshot().find((row) => row.id === id)
      const before = latest()
      if (before && pending(before) && before.revision === revision) {
        const snapshot = await client
          .call<MessageDelivery[]>("delivery.list", { threadId })
          .catch(() => undefined)
        if (!isCurrent()) return
        if (Array.isArray(snapshot) && latest()?.revision === revision) {
          const fresh = snapshot.find((row) => row.id === id)
          if (!fresh)
            deliveries.set((prev) => prev.filter((row) => row.id !== id))
          else if (fresh.revision > revision)
            deliveries.set((prev) =>
              prev.map((row) => (row.id === id ? fresh : row)),
            )
        }
      }
      const row = latest()
      if (!row || !pending(row)) return
      if (row.revision !== revision) {
        editor.update(id)
        if (session?.draft) {
          onRestore(body)
          toast.show({ title: t.queueChanged, tone: "warn" })
        }
        return
      }
      toast.show({
        title: error instanceof Error ? error.message : t.requestFailed,
        tone: "fail",
      })
    } finally {
      if (isCurrent()) editor.update(id, session)
    }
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
        const target = agentProfileId
          ? (labels.get(agentProfileId)?.name ?? agentProfileId)
          : t.lead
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
                    editor.update(id, {
                      draft: {
                        id,
                        revision: edit.revision,
                        body: event.target.value,
                      },
                    })
                  }
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.stopPropagation()
                      editor.update(id)
                    }
                  }}
                  onEnter={(event) => {
                    if (!event.shiftKey) {
                      event.preventDefault()
                      void save()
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
                  onClick={() => editor.update(id)}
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
                    editor.update(id, {})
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
          aria-expanded={open}
          disabled={!!edit}
          onClick={() => setExpanded(!expanded)}
        >
          {open ? t.showLess : `${t.showMore} (+${items.length - 2})`}
        </Button>
      )}
    </section>
  )
}
