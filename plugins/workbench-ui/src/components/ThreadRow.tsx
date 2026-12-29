import type { AgentProfile, Worktree } from "@heph/protocol"
import { DropdownMenu, type DropdownMenuItem } from "@heph/ui"
import { CircleDashed, Clock, Ellipsis, GitBranch } from "lucide-react"
import { type Ref, useEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { sidebarLabels } from "../i18n/sidebar.js"
import type { SidebarRow } from "../lib/sidebar-rows.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import type { DaemonRpcClient } from "../rpc-client.js"

type Diff = { additions: number; deletions: number }
const requests = new WeakMap<DaemonRpcClient, Map<string, Promise<Diff>>>()
function inspect(client: DaemonRpcClient, worktreeId: string) {
  const queue = requests.get(client) ?? new Map<string, Promise<Diff>>()
  requests.set(client, queue)
  const existing = queue.get(worktreeId)
  if (existing) return existing
  // Keep inspection slots free for the branch popover and removal review.
  const previous = Array.from(queue.values()).at(-2)
  const request = Promise.all([
    previous,
    new Promise((resolve) => setTimeout(resolve, 50)),
  ])
    .catch(() => undefined)
    .then(() => client.call<Diff>("worktree.inspect", { worktreeId }))
    .finally(() => queue.delete(worktreeId))
  queue.set(worktreeId, request)
  return request
}

function TrailingValue({
  age,
  worktreeId,
}: {
  age: string
  worktreeId?: string
}) {
  const { client } = useApp()
  const anchor = useRef<HTMLSpanElement>(null)
  const [diff, setDiff] = useState<Diff>()
  useEffect(() => {
    if (!worktreeId || !anchor.current) return
    let timeout: ReturnType<typeof setTimeout>
    let visible = false
    function schedule(show: boolean) {
      visible = show
      clearTimeout(timeout)
      if (show && worktreeId)
        timeout = setTimeout(() => {
          inspect(client, worktreeId).then(
            (value) => {
              if (visible) setDiff(value)
            },
            () => {
              if (visible) setDiff(undefined)
            },
          )
        }, 250)
    }
    if (typeof IntersectionObserver === "undefined") schedule(true)
    else {
      const observer = new IntersectionObserver((entries) =>
        schedule(entries[0].isIntersecting),
      )
      observer.observe(anchor.current)
      return () => {
        schedule(false)
        observer.disconnect()
      }
    }
    return () => schedule(false)
  }, [client, worktreeId])
  return (
    <span ref={anchor}>
      {diff && (diff.additions || diff.deletions) ? (
        <span className="font-mono">
          <span className="text-status-done-fg">+{diff.additions}</span>{" "}
          <span className="text-status-fail-fg">-{diff.deletions}</span>
        </span>
      ) : (
        age
      )}
    </span>
  )
}

function relativeAge(iso: string | undefined, now: number) {
  if (!iso) return ""
  const minutes = Math.max(0, Math.floor((now - Date.parse(iso)) / 60000))
  return minutes < 60
    ? `${minutes}m`
    : minutes < 1440
      ? `${Math.floor(minutes / 60)}h`
      : `${Math.floor(minutes / 1440)}d`
}

export function ThreadRow({
  row,
  title,
  members,
  active,
  tree,
  now,
  buttonRef,
  onOpen,
  items,
  compact,
}: {
  row: SidebarRow
  title: string
  members: AgentProfile[]
  active: boolean
  tree?: Worktree
  now: number
  buttonRef: Ref<HTMLButtonElement>
  onOpen: () => void
  items: DropdownMenuItem[]
  compact: boolean
}) {
  const { locale, t } = useApp()
  const labels = sidebarLabels[locale]
  const { nested, summary, target, thread, channel } = row
  const { status, humanGateCount } = summary
  const sole =
    !nested && channel.kind === "dm" && channel.memberAgentIds.length === 1
      ? channel.memberAgentIds[0]
      : undefined
  const entity = nested ? "thread" : "channel"
  const isolated =
    tree?.status === "active" && tree.path !== tree.repoPath ? tree : undefined
  const stamp = summary.latestAt ?? thread?.createdAt
  return (
    <div
      className={`group relative flex items-center gap-1.5 rounded-[8px] pr-1.5 hover:bg-hover hover:text-ink-primary has-[[aria-expanded=true]]:bg-hover ${nested ? "h-[30px] pl-5 text-[13px]" : "h-[32px] pl-2.5 text-[13.5px]"} ${active ? "bg-active text-ink-primary" : ""}`}
    >
      <button
        type="button"
        title={title}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left"
        ref={buttonRef}
        data-agent-id={sole}
        data-active={active}
        data-testid={`nav-${entity}-${target.id}`}
        onClick={onOpen}
      >
        <span
          data-testid={sole ? `nav-agent-${sole}` : undefined}
          className={`flex-1 truncate ${active || status === "unread_done" ? "font-medium" : ""}`}
        >
          {nested && "↳ "}
          {title}
        </span>
        <span className="-order-2 flex shrink-0 -space-x-1">
          {members.slice(0, nested ? 1 : 3).map((agent) => (
            <AgentAvatar
              key={agent.id}
              size="xs"
              className="ring-1 ring-canvas"
              name={agent.name}
              avatar={agent.avatar}
              providerId={agent.providerId}
            />
          ))}
        </span>
        {isolated && (
          <GitBranch
            size={11}
            className="-order-1 shrink-0 text-ink-muted"
            aria-label={isolated.branch}
          />
        )}
        {status !== "idle" && (
          <span
            role="img"
            data-status={status}
            data-testid={thread ? `sidebar-subagents-${thread.id}` : undefined}
            title={labels[status]}
            aria-label={labels[status]}
            className="shrink-0"
          >
            {status === "waiting" ? (
              <Clock size={12} className="text-ink-muted" />
            ) : status === "held" ? (
              <CircleDashed size={12} className="text-status-run-fg" />
            ) : (
              <span
                className={`block size-1.5 rounded-full ${status === "needs_you" ? "bg-[var(--status-warn-dot)]" : status === "unseen_failed" ? "bg-[var(--status-fail-dot)]" : status === "running" ? "animate-pulse bg-[var(--status-run-dot)]" : "bg-ink-secondary"}`}
              />
            )}
          </span>
        )}
      </button>
      <span className="min-w-5 shrink-0 text-right text-[11px] text-ink-muted tabular-nums group-hover:invisible group-focus-within:invisible group-has-[[aria-expanded=true]]:invisible [@media(hover:none)]:mr-6 [@media(hover:none)]:visible!">
        {humanGateCount || (
          <TrailingValue
            key={isolated ? `${isolated.id}-${stamp}` : undefined}
            age={relativeAge(stamp, now)}
            worktreeId={isolated?.id}
          />
        )}
      </span>
      <div className="absolute right-1">
        <DropdownMenu
          trigger={<Ellipsis size={15} aria-hidden />}
          align="right"
          triggerTestId={
            !nested && compact
              ? `channel-compact-menu-${target.id}`
              : `${entity}-more-${target.id}`
          }
          ariaLabel={t.moreActions}
          triggerClassName="size-6 rounded-[5px] text-ink-muted opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 aria-expanded:opacity-100 hover:bg-active [@media(hover:none)]:opacity-100"
          items={items}
        />
      </div>
    </div>
  )
}
