import { type CommandItem, Dialog as Modal } from "@heph/ui"
import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { isImeCompositionKey as isImeEnterEvent } from "../lib/ime.js"
import type { MessageSearchHit } from "../rpc-client.js"

function highlight(text: string, query: string) {
  const i = text.toLowerCase().indexOf(query.toLowerCase())
  if (i < 0) return text
  return (
    <>
      {text.slice(0, i)}
      <mark className="rounded bg-subtle font-semibold text-ink-primary">
        {text.slice(i, i + query.length)}
      </mark>
      {text.slice(i + query.length)}
    </>
  )
}

export function GlobalSearchModal({
  activeWorkspaceId,
  items = [],
  onClose,
}: {
  activeWorkspaceId?: string
  items?: (CommandItem & { keywords?: readonly string[] })[]
  onClose: () => void
}) {
  const { client, navigate, t } = useApp()
  const labels = t.globalSearch
  const [value, setValue] = useState("")
  const query = value.trim()
  const [local, setLocal] = useState(false)
  const workspaceId = local ? activeWorkspaceId : undefined
  const [index, setIndex] = useState(0)
  const [hits, setHits] = useState<MessageSearchHit[]>([])
  const [status, setStatus] = useState("")
  useEffect(() => {
    setIndex(0)
    setHits([])
    setStatus(query ? labels.searching : "")
    if (!query) return
    let current = true
    const timer = setTimeout(() => {
      client
        .messageSearch({ query, workspaceId, limit: 30 })
        .then(({ hits }) => {
          if (current) {
            setHits(hits)
            setStatus(hits.length ? "" : labels.noResults)
          }
        })
        .catch(() => {
          if (current) setStatus(t.requestFailed)
        })
    }, 180)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [client, query, workspaceId, labels, t.requestFailed])
  const actions = items.filter((item) =>
    [item.label, item.subtitle, ...(item.keywords ?? [])].some((text) =>
      text?.toLowerCase().includes(query.toLowerCase()),
    ),
  )
  const rows = [
    ...hits.map((hit) => ({
      id: hit.messageId,
      run: () =>
        navigate({
          kind: "channel",
          channelId: hit.channelId,
          threadId: hit.threadId,
        }),
      content: (
        <>
          <span className="flex items-center gap-2">
            <span className="truncate font-medium">
              {hit.channelTitle} / {hit.threadTitle}
            </span>
            <span className="ml-auto shrink-0 rounded bg-subtle px-1.5 text-xs">
              {hit.authorLabel}
            </span>
            <time className="shrink-0 text-xs text-ink-muted">
              {new Date(hit.createdAt).toLocaleString()}
            </time>
          </span>
          <span className="line-clamp-2 text-ink-secondary">
            {highlight(hit.snippet, query)}
          </span>
        </>
      ),
    })),
    ...actions.map((item) => ({
      id: item.id,
      run: item.run,
      content: (
        <span className="flex items-center gap-2">
          {item.icon}
          {item.label}
          <span className="ml-auto text-xs text-ink-muted">{item.group}</span>
        </span>
      ),
    })),
  ]
  function choose(i: number) {
    const row = rows[i]
    if (row) {
      onClose()
      row.run()
    }
  }
  return (
    <Modal
      open
      size="lg"
      title={labels.title}
      closeLabel={t.close}
      onClose={onClose}
    >
      <div data-testid="global-search-modal" className="space-y-3">
        <div className="flex items-center gap-2">
          <input
            ref={focusInput}
            data-testid="global-search-input"
            className="min-w-0 flex-1 rounded-lg bg-subtle px-3 py-2 text-sm"
            aria-label={labels.placeholder}
            placeholder={labels.placeholder}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (isImeEnterEvent(event)) return
              if (event.key === "Enter") {
                event.preventDefault()
                choose(index)
              }
              if (
                rows.length &&
                (event.key === "ArrowDown" || event.key === "ArrowUp")
              ) {
                event.preventDefault()
                setIndex(
                  (index + rows.length + (event.key === "ArrowDown" ? 1 : -1)) %
                    rows.length,
                )
              }
            }}
          />
          <div className="flex rounded-full bg-subtle p-0.5 text-xs">
            {[false, true].map((scope) => (
              <button
                key={String(scope)}
                type="button"
                aria-label={
                  scope ? labels.currentWorkspaceOnly : labels.allWorkspaces
                }
                title={
                  scope ? labels.currentWorkspaceOnly : labels.allWorkspaces
                }
                disabled={scope && !activeWorkspaceId}
                aria-pressed={local === scope}
                className="rounded-full px-2 py-1.5 text-ink-secondary aria-pressed:bg-surface aria-pressed:text-ink-primary disabled:opacity-50"
                onClick={() => setLocal(scope)}
              >
                {scope ? labels.currentShort : t.all}
              </button>
            ))}
          </div>
        </div>
        <div className="max-h-[50vh] overflow-y-auto">
          {status && (
            <p role="status" className="p-2 text-sm text-ink-muted">
              {status}
            </p>
          )}
          {rows.map((row, i) => (
            <button
              key={row.id}
              type="button"
              ref={index === i ? scrollToRow : undefined}
              className={`block w-full rounded-lg px-3 py-2 text-left text-sm hover:bg-hover ${index === i ? "bg-hover" : ""}`}
              onClick={() => choose(i)}
            >
              {row.content}
            </button>
          ))}
        </div>
      </div>
    </Modal>
  )
}
function focusInput(node: HTMLInputElement | null) {
  node?.focus()
}
function scrollToRow(node: HTMLButtonElement | null) {
  node?.scrollIntoView?.({ block: "nearest" })
}
