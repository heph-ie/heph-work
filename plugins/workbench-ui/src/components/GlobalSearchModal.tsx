import { type CommandItem, Dialog as Modal } from "@heph/ui"
import { FileText, Folder } from "lucide-react"
import { Fragment, type ReactNode, useEffect, useMemo, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { isMacDesktop } from "../lib/desktop.js"
import { isImeCompositionKey } from "../lib/ime.js"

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

type FileHit = { path: string; name: string; dir: string }
type Row = { id: string; section: string; run: () => void; content: ReactNode }

function useSearch<T>(request: (() => Promise<readonly T[]>) | null) {
  const [results, setResults] = useState<readonly T[]>([])
  const [status, setStatus] = useState<"pending" | "error" | "idle">("idle")
  useEffect(() => {
    setResults([])
    setStatus(request ? "pending" : "idle")
    if (!request) return
    let current = true
    const timer = setTimeout(() => {
      request()
        .then((data) => {
          if (current) {
            setResults(data)
            setStatus("idle")
          }
        })
        .catch(() => {
          if (current) setStatus("error")
        })
    }, 180)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [request])
  return { results, status }
}

function matches(text: string, query: string) {
  const source = text.toLowerCase()
  let offset = 0
  for (const char of query.toLowerCase().replace(/\s/g, "")) {
    const next = source.indexOf(char, offset)
    if (next < 0) return false
    offset = next + char.length
  }
  return true
}

function Keycaps({ keys }: { keys: readonly string[] }) {
  return (
    <span className="ml-auto flex shrink-0 gap-1">
      {keys.map((key) => (
        <kbd
          key={key}
          className="rounded bg-subtle px-1.5 py-0.5 text-xs text-ink-secondary shadow-hairline"
        >
          {key}
        </kbd>
      ))}
    </span>
  )
}

const quickIds = [
  "nav:new-conversation",
  "create:project",
  "nav:diff",
  "nav:files",
  "settings:preferences",
]

export function GlobalSearchModal({
  activeWorkspaceId,
  initialValue = "",
  items = [],
  onClose,
}: {
  activeWorkspaceId?: string
  initialValue?: string
  items?: (CommandItem & { keywords?: readonly string[] })[]
  onClose: () => void
}) {
  const { client, navigate, t, stores, route, ui } = useApp()
  const labels = t.globalSearch
  const [value, setValue] = useState(initialValue)
  const raw = value.trim()
  const mode = raw.match(/^[@#>]/)?.[0] ?? ""
  const query = raw.slice(mode.length).trim()
  const [local, setLocal] = useState(false)
  const workspaceId = local ? activeWorkspaceId : undefined
  const threadId = route?.kind === "channel" ? route.threadId : undefined
  const [selection, setSelection] = useState<string>()
  const messages = useSearch(
    useMemo(
      () =>
        !mode && query
          ? () =>
              client
                .messageSearch({ query, workspaceId, limit: 30 })
                .then((result) => result.hits ?? [])
          : null,
      [client, mode, query, workspaceId],
    ),
  )
  const files = useSearch(
    useMemo(
      () =>
        activeWorkspaceId && (mode === "#" || (!mode && query))
          ? () =>
              client.call<FileHit[]>("workspace.searchFiles", {
                workspaceId: activeWorkspaceId,
                threadId,
                query,
                limit: mode ? 50 : 6,
              })
          : null,
      [activeWorkspaceId, threadId, client, mode, query],
    ),
  )
  const workspaces = useStore(stores.workspace)
  const channels = useStore(stores.channel)
  const threads = useStore(stores.thread)
  const sessions = useStore(stores.memberSession)
  const turns = useStore(stores.turn)
  const gates = useStore(stores.gate)
  const history = useStore(stores.message)
  const ranked = useMemo(() => {
    const names = new Map(workspaces.map((w) => [w.id, w.name]))
    const rooms = new Map(channels.map((c) => [c.id, c.name]))
    const activity = new Map<string, number>()
    const priority = new Map<string, number>()
    function record(id: string, date: string, status?: string) {
      activity.set(id, Math.max(activity.get(id) ?? 0, Date.parse(date) || 0))
      const rank = status === "waiting_gate" ? 2 : status === "running" ? 1 : 0
      if (rank) priority.set(id, Math.max(rank, priority.get(id) ?? 0))
    }
    for (const session of sessions)
      record(session.threadId, session.updatedAt, session.status)
    for (const turn of turns)
      record(turn.threadId, turn.completedAt ?? turn.createdAt, turn.status)
    for (const message of history) record(message.threadId, message.createdAt)
    for (const gate of gates)
      if (gate.status === "pending") priority.set(gate.threadId, 2)
    return threads
      .map((thread) => ({
        thread,
        workspace: names.get(thread.workspaceId),
        room: rooms.get(thread.channelId),
        rank: priority.get(thread.id) ?? 0,
        time: Math.max(
          Date.parse(thread.createdAt) || 0,
          activity.get(thread.id) ?? 0,
        ),
      }))
      .sort((a, b) => b.rank - a.rank || b.time - a.time)
  }, [workspaces, channels, threads, sessions, turns, history, gates])
  const rows: Row[] = []
  function addCommand(item: CommandItem, section: string) {
    rows.push({
      id: item.id,
      section,
      run: item.run,
      content: (
        <span className="flex items-center gap-2">
          {item.icon}
          <span className="truncate">{item.label}</span>
          {item.shortcut && <Keycaps keys={item.shortcut} />}
        </span>
      ),
    })
  }
  if (!raw)
    for (const item of items)
      if (item.id.startsWith("gate:")) addCommand(item, t.needsYou)
  const jumps: Row[] = []
  if (!mode || mode === "@") {
    for (const { thread, workspace, room, rank } of ranked) {
      if (workspaceId && thread.workspaceId !== workspaceId) continue
      const title = thread.title || room || t.newThread
      if (!matches([workspace, room, title].join(" "), query)) continue
      const status =
        rank === 2 ? t.waitingGate : rank === 1 ? t.running : t.idle
      const row = {
        id: `thread:${thread.id}`,
        section: raw ? labels.threads : labels.recent,
        run: () =>
          navigate({
            kind: "channel",
            channelId: thread.channelId,
            threadId: thread.id,
          }),
        content: (
          <span className="flex items-center gap-2">
            <span
              title={status}
              className={`size-1.5 shrink-0 rounded-full ${rank === 2 ? "bg-[var(--status-warn-dot)]" : rank === 1 ? "bg-[var(--status-run-dot)]" : "bg-ink-muted/40"}`}
            />
            <span className="truncate font-medium">{title}</span>
            {workspace && (
              <span className="max-w-36 truncate rounded bg-subtle px-1.5 text-xs text-ink-secondary">
                {workspace}
              </span>
            )}
            {!raw && (
              <Keycaps
                keys={[
                  (isMacDesktop() || navigator.platform.startsWith("Mac")
                    ? "⌘"
                    : "Ctrl+") +
                    (jumps.length + 1),
                ]}
              />
            )}
          </span>
        ),
      }
      jumps.push(row)
      rows.push(row)
      if (jumps.length === (mode ? 50 : 6)) break
    }
    if (raw)
      for (const ws of workspaces
        .filter(
          (w) =>
            (!workspaceId || workspaceId === w.id) && matches(w.name, query),
        )
        .slice(0, mode ? 50 : 4)) {
        rows.push({
          id: `project:${ws.id}`,
          section: labels.threads,
          run: () => navigate({ kind: "start", workspaceId: ws.id }),
          content: (
            <span className="flex items-center gap-2">
              <Folder size={14} />
              {ws.name}
            </span>
          ),
        })
      }
  }
  for (const file of files.results) {
    rows.push({
      id: `file:${file.path}`,
      section: labels.files,
      run: () =>
        void ui?.actions.invoke("workspace.openFile", { path: file.path }),
      content: (
        <span title={file.path} className="flex items-center gap-2">
          <FileText size={14} className="shrink-0" />
          <span className="max-w-[70%] truncate font-medium">{file.name}</span>
          <span className="truncate text-xs text-ink-muted">{file.dir}</span>
        </span>
      ),
    })
  }
  rows.push(
    ...messages.results.map((hit) => ({
      section: labels.messages,
      id: `message:${hit.messageId}`,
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
  )
  const actions = items.filter(
    (item) => !item.id.startsWith("gate:") && !item.disabled,
  )
  if (!raw) {
    const quick = quickIds.flatMap((id) =>
      actions.filter((item) => item.id === id),
    )
    for (const item of quick.length ? quick : actions)
      addCommand(item, labels.quick)
  } else if (!mode || mode === ">") {
    for (const item of actions)
      if (
        [item.label, item.subtitle, ...(item.keywords ?? [])].some(
          (text) => text && matches(text, query),
        )
      )
        addCommand(item, t.skills.commandsGroupLabel)
  }
  const states = [messages.status, files.status]
  const status = rows.length
    ? ""
    : states.includes("pending")
      ? labels.searching
      : states.includes("error")
        ? t.requestFailed
        : labels.noResults
  const selected = Math.max(
    0,
    rows.findIndex((row) => row.id === selection),
  )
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
            id="palette-search"
            ref={focusInput}
            data-testid="global-search-input"
            className="min-w-0 flex-1 rounded-lg bg-subtle px-3 py-2 text-sm"
            aria-label={labels.placeholder}
            placeholder={labels.placeholder}
            value={value}
            onChange={(event) => {
              setSelection(undefined)
              setValue(event.target.value)
            }}
            onKeyDown={(event) => {
              if (isImeCompositionKey(event)) return
              if (
                !raw &&
                (event.metaKey || event.ctrlKey) &&
                /^[1-6]$/.test(event.key)
              ) {
                const jump = jumps[Number(event.key) - 1]
                if (jump) {
                  event.preventDefault()
                  choose(rows.indexOf(jump))
                }
                return
              }
              if (event.key === "Enter") {
                event.preventDefault()
                choose(selected)
              }
              if (
                rows.length &&
                (event.key === "ArrowDown" || event.key === "ArrowUp")
              ) {
                event.preventDefault()
                setSelection(
                  rows[
                    (selected +
                      rows.length +
                      (event.key === "ArrowDown" ? 1 : -1)) %
                      rows.length
                  ].id,
                )
              }
            }}
          />
          {mode !== "#" && mode !== ">" && (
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
                  onClick={() => {
                    setSelection(undefined)
                    setLocal(scope)
                    document.getElementById("palette-search")?.focus()
                  }}
                >
                  {scope ? labels.currentShort : t.all}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="max-h-[50vh] overflow-y-auto">
          {status && (
            <p role="status" className="p-2 text-sm text-ink-muted">
              {status}
            </p>
          )}
          {rows.map((row, i) => (
            <Fragment key={row.id}>
              {rows[i - 1]?.section !== row.section && (
                <h3 className="px-3 pb-1 pt-3 text-xs font-medium text-ink-muted first:pt-0">
                  {row.section}
                </h3>
              )}
              <button
                aria-current={selected === i}
                type="button"
                ref={selected === i ? scrollToRow : undefined}
                className={`block w-full rounded-lg px-3 py-2 text-left text-sm hover:bg-hover ${selected === i ? "bg-hover" : ""}`}
                onClick={() => choose(i)}
              >
                {row.content}
              </button>
            </Fragment>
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
