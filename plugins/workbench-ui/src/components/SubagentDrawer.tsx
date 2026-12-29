import type { ProviderSubagent } from "@heph/protocol"
import { Tooltip } from "@heph/ui"
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  FileDiff,
  GitBranch,
  Square,
  Unlink,
  X,
} from "lucide-react"
import { useMemo } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { managedActivity } from "../lib/delegation-roster.js"
import { providerKey, providerSubagents } from "../lib/provider-subagents.js"
import { providerText } from "../lib/provider-text.js"
import { selectThreadActivity } from "../lib/thread-activity.js"
import { useDetachSubagent } from "../lib/useDetachSubagent.js"
import { useStopExecution } from "../lib/useStopExecution.js"
import { useActivityInput, useMarkRead } from "../lib/useThreadActivity.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import {
  DropdownMenu,
  type DropdownMenuItem,
} from "../primitives/DropdownMenu.js"
import { StatusBadge } from "../primitives/StatusBadge.js"
import type { SubagentInspector } from "../routes.js"
import { ChatComposer } from "./ChatComposer.js"
import {
  delegatedTaskStatusMeta,
  isDelegatedTaskActive,
} from "./DelegatedTaskRows.js"
import { PendingApprovalDock } from "./PendingApprovalDock.js"
import { TurnStream } from "./TurnStream.js"

export type SubagentDrawerProps = SubagentInspector & {
  providers?: readonly ProviderSubagent[]
  embedded?: boolean
  fullScreen?: boolean
  onClose?: () => void
}

type WaitingBadge = { kind: "needs-you" | "queued"; label: string }

export function SubagentDrawer(props: SubagentDrawerProps) {
  const {
    parentThreadId,
    channelId,
    workspaceId,
    embedded,
    fullScreen,
    onClose,
  } = props
  const { stores, t, setInspector } = useApp()
  const activity = useActivityInput()
  const agents = useStore(stores.agent)
  const events = useStore(stores.turnEvent)
  const providers = useMemo(
    () => props.providers ?? providerSubagents(events, parentThreadId),
    [events, parentThreadId, props.providers],
  )
  const tasks = useMemo(
    () =>
      (activity.tasks.get(parentThreadId) ?? []).toSorted((a, b) =>
        a.createdAt.localeCompare(b.createdAt),
      ),
    [activity.tasks, parentThreadId],
  )
  const selectedKey =
    props.origin === "provider" ? providerKey(props.provider) : undefined
  const selected =
    props.origin === "provider"
      ? (providers.find((p) => providerKey(p) === selectedKey) ??
        props.provider)
      : undefined
  const current =
    props.origin === "provider"
      ? -1
      : tasks.findIndex((task) => task.id === props.taskId)
  const title = selected
    ? providerText(selected.title).trim() || t.subagent
    : (tasks[current]?.title ?? props.title)

  // Look at the same subtree as the child's approval dock, including grandchildren.
  const waiting = useMemo(
    () =>
      tasks.map((task): WaitingBadge | undefined => {
        if (!activity.gates.size && !activity.questions.size) return undefined
        const child = selectThreadActivity(activity, task.childThreadId)
        if (child.humanGateCount)
          return { kind: "needs-you", label: t.awaitingApproval }
        if (child.askParentCount)
          return { kind: "queued", label: t.waitingForLead }
        return undefined
      }),
    [activity, tasks, t],
  )
  const items: DropdownMenuItem[] = tasks.map((task, index) => {
    const agent = agents.find((a) => a.id === task.targetAgentProfileId)
    return {
      id: `heph:${task.id}`,
      label: task.title,
      description: waiting[index]?.label ?? agent?.name ?? t.subagent,
      icon: index === current ? <Check size={13} /> : <GitBranch size={13} />,
      onSelect: () =>
        setInspector({
          kind: "subagent",
          taskId: task.id,
          childThreadId: task.childThreadId,
          parentThreadId,
          title: task.title,
          workspaceId: task.workspaceId,
          channelId:
            activity.threads.get(task.childThreadId)?.channelId ?? channelId,
        }),
    }
  })
  const next = waiting.findIndex((badge, index) => index > current && badge)
  const nextItem =
    items[
      next >= 0
        ? next
        : waiting.findIndex((badge, index) => index < current && badge)
    ]
  for (const provider of providers) {
    const key = providerKey(provider)
    const title = providerText(provider.title).trim() || t.subagent
    const detail = providerText(provider.description).trim().split("\n", 1)[0]
    items.push({
      id: `provider:${key}`,
      label: detail && detail !== title ? `${title} · ${detail}` : title,
      description: t.providerSubagentReadOnly,
      icon: selectedKey === key ? <Check size={13} /> : <GitBranch size={13} />,
      onSelect: () =>
        setInspector({
          kind: "subagent",
          origin: "provider",
          provider,
          parentThreadId,
          workspaceId,
          channelId,
          title,
        }),
    })
  }
  const showSwitcher =
    items.length > 1 ||
    (items.length > 0 &&
      current < 0 &&
      !providers.some((p) => providerKey(p) === selectedKey))
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface"
      data-testid="subagent-drawer"
    >
      <header className="flex h-[46px] shrink-0 items-center gap-1.5 border-b border-hairline bg-tray/35 px-2">
        {fullScreen ? (
          <Button
            data-testid="subagent-back"
            size="sm"
            variant="ghost"
            onClick={onClose}
          >
            <ArrowLeft size={14} />
            {t.subagentBack}
          </Button>
        ) : (
          <GitBranch
            aria-hidden
            size={14}
            className="ml-1.5 shrink-0 text-ink-secondary"
          />
        )}
        <div className="flex min-w-0 flex-1 items-center text-[13px] font-semibold text-ink-primary [&>div]:min-w-0">
          {showSwitcher ? (
            <DropdownMenu
              align="left"
              ariaLabel={t.switchSubagent}
              items={items}
              trigger={
                <>
                  <span className="truncate" title={title}>
                    {title}
                  </span>
                  <ChevronDown aria-hidden className="shrink-0" size={13} />
                </>
              }
              triggerClassName="min-w-0 gap-1 rounded-[6px] bg-subtle px-1.5 py-1 shadow-hairline hover:bg-hover"
              triggerTestId="inspector-subagent-switcher"
            />
          ) : (
            <h2 className="truncate" title={title}>
              {title}
            </h2>
          )}
        </div>
        {nextItem && (
          <Button
            data-testid="subagent-next-waiting"
            size="sm"
            variant="ghost"
            title={nextItem.label}
            onClick={nextItem.onSelect}
          >
            {t.nextWaitingSubagent}
            <ArrowUpRight aria-hidden size={13} />
          </Button>
        )}
        {embedded && !fullScreen && (
          <div
            aria-hidden
            className="w-[74px] shrink-0"
            style={{ marginRight: "var(--heph-edge-extra, 0px)" }}
          />
        )}
        {!embedded && !fullScreen && onClose && (
          <Button
            aria-label={t.close}
            title={t.close}
            onClick={onClose}
            size="icon-sm"
            variant="ghost"
          >
            <X size={14} />
          </Button>
        )}
      </header>
      {props.origin === "provider" ? (
        <ProviderHistory
          key={selectedKey}
          provider={selected ?? props.provider}
        />
      ) : (
        <ManagedSubagent
          {...props}
          key={props.childThreadId}
          waiting={waiting[current]}
        />
      )}
    </div>
  )
}

// Provider histories have no Heph thread. Never mount read markers, the
// approval dock, stop actions or the composer against a provider tool ID.
function ProviderHistory({ provider }: { provider: ProviderSubagent }) {
  const { t } = useApp()
  const status = delegatedTaskStatusMeta(provider.status, t)
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3 text-[13px] text-ink-primary">
      <div className="mb-3 flex items-center justify-between gap-2 text-[12px] text-ink-secondary">
        <span>{t.providerSubagentReadOnly}</span>
        <StatusBadge kind={status.kind} label={status.label} />
      </div>
      <p className="whitespace-pre-wrap break-words">
        {providerText(provider.description)}
      </p>
      {provider.summary && (
        <p
          aria-live="polite"
          className="mt-3 whitespace-pre-wrap break-words rounded-[8px] bg-subtle p-3 shadow-hairline"
        >
          {providerText(provider.summary)}
        </p>
      )}
    </div>
  )
}

function ManagedSubagent({
  taskId,
  childThreadId,
  parentThreadId,
  title,
  workspaceId,
  channelId,
  worktreePath,
  onClose,
  waiting,
}: Exclude<SubagentDrawerProps, { origin: "provider" }> & {
  waiting?: WaitingBadge
}) {
  const { stores, t, navigate, openDiff } = useApp()
  useMarkRead(childThreadId)
  const delegatedTasks = useStore(stores.delegatedTask)
  const agents = useStore(stores.agent)
  const threads = useStore(stores.thread)
  const worktrees = useStore(stores.worktree)
  const workspaces = useStore(stores.workspace)
  const gates = useStore(stores.gate)
  const turns = useStore(stores.turn)

  const task =
    delegatedTasks.find((item) => item.id === taskId) ??
    delegatedTasks.find((item) => item.childThreadId === childThreadId)
  const childThread = threads.find((th) => th.id === childThreadId)
  const parentThread = threads.find((th) => th.id === parentThreadId)
  const targetAgentId =
    task?.targetAgentProfileId ?? childThread?.activeAgentProfileId
  const agent = targetAgentId
    ? agents.find((a) => a.id === targetAgentId)
    : undefined
  const agentName = agent?.name ?? targetAgentId ?? t.subagent
  const resolvedWorkspaceId =
    workspaceId ??
    task?.workspaceId ??
    childThread?.workspaceId ??
    parentThread?.workspaceId ??
    workspaces[0]?.id ??
    ""
  const resolvedChannelId =
    channelId ?? childThread?.channelId ?? parentThread?.channelId
  const worktreeId = task?.worktreeId ?? childThread?.worktreeId
  const resolvedWorktree = worktrees.find((wt) =>
    worktreeId ? wt.id === worktreeId : wt.path === worktreePath,
  )
  const removed = resolvedWorktree?.status === "removed"
  const resolvedWorktreePath = removed
    ? undefined
    : (resolvedWorktree?.path ?? worktreePath)
  const displayTitle = task?.title || title
  const locationLabel = removed
    ? undefined
    : resolvedWorktree?.branch ||
      resolvedWorktreePath ||
      (worktreeId ? undefined : t.sharedCheckout)
  const latestTurn = turns.findLast((turn) => turn.threadId === childThreadId)
  const statusMeta =
    waiting ??
    (task
      ? delegatedTaskStatusMeta(managedActivity(task, latestTurn).status, t)
      : { kind: "idle" as const, label: t.idle })
  const isActive = task ? isDelegatedTaskActive(task.status) : false
  const { detach, detaching } = useDetachSubagent(childThreadId)
  const canDetach =
    task &&
    !task.detachedAt &&
    task.status !== "queued" &&
    task.status !== "starting"
  const childGates = gates.filter((gate) => gate.threadId === childThreadId)
  const hasChildTurns = !!latestTurn
  const {
    stop: stopTask,
    stopping,
    stopTitle,
    canStop,
  } = useStopExecution(childThreadId, isActive ? task?.id : undefined)
  const scope = stopping
    ? t.stopping
    : !isActive
      ? stopTitle
      : stopTitle === t.stop
        ? t.cancelTask
        : `${t.cancelTask} ${stopTitle}`
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <AgentAvatar
            avatar={agent?.avatar}
            name={agentName}
            providerId={agent?.providerId ?? targetAgentId ?? "codex"}
            ringBg="var(--bg-surface)"
            size="sm"
          />
          <div className="min-w-0 flex-1">
            <div
              className="flex min-w-0 flex-wrap items-center gap-1.5"
              data-testid="subagent-status"
            >
              <span className="truncate text-[12.5px] font-medium text-ink-primary">
                {agentName}
              </span>
              <StatusBadge kind={statusMeta.kind} label={statusMeta.label} />
            </div>
            {locationLabel && (
              <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
                <span
                  title={resolvedWorktreePath}
                  className="truncate rounded-[5px] bg-subtle px-1.5 py-[1px] font-mono text-[11px] text-ink-muted shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
                >
                  {locationLabel}
                </span>
              </div>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {resolvedWorktreePath ? (
            <Button
              aria-label={t.openDiff}
              title={t.openDiff}
              data-testid="subagent-diff"
              onClick={() =>
                openDiff({
                  worktreePath: resolvedWorktreePath,
                  title: displayTitle,
                  threadId: childThreadId,
                  workspaceId: resolvedWorkspaceId,
                  channelId: resolvedChannelId,
                })
              }
              size="icon-sm"
              variant="ghost"
            >
              <FileDiff size={14} />
            </Button>
          ) : null}
          {isActive || canStop || stopping ? (
            <Tooltip content={scope}>
              <Button
                aria-label={stopping ? t.stopping : t.stop}
                aria-description={scope}
                title={stopTitle}
                data-testid="subagent-stop"
                disabled={detaching}
                loading={stopping}
                onClick={stopTask}
                size="icon-sm"
                variant="ghost"
              >
                <Square size={14} />
              </Button>
            </Tooltip>
          ) : null}
          {canDetach && (
            <Button
              aria-label={t.detachSubagent}
              title={t.detachSubagent}
              data-testid="subagent-detach"
              disabled={stopping}
              loading={detaching}
              onClick={detach}
              size="icon-sm"
              variant="ghost"
            >
              <Unlink size={14} />
            </Button>
          )}
          <Button
            aria-label={t.openInMain}
            title={t.openInMain}
            data-testid="subagent-open-main"
            disabled={!resolvedChannelId}
            onClick={() => {
              if (!resolvedChannelId) {
                return
              }
              navigate({
                kind: "channel",
                channelId: resolvedChannelId,
                threadId: childThreadId,
              })
              onClose?.()
            }}
            size="icon-sm"
            variant="secondary"
          >
            <ArrowUpRight size={14} />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {task?.status === "failed" && task.errorMessage && !hasChildTurns ? (
          <div className="px-4 pt-4">
            <div
              className="rounded-[8px] bg-status-fail px-3 py-2 text-[12.5px] text-status-fail-fg"
              data-testid="subagent-error"
            >
              {task.errorMessage}
            </div>
          </div>
        ) : null}
        <TurnStream
          channelId={resolvedChannelId}
          compact
          gates={childGates}
          isSubagent
          leadAgentId={targetAgentId}
          threadId={childThreadId}
          workspaceId={resolvedWorkspaceId}
          worktreePath={resolvedWorktreePath}
        />
      </div>

      <PendingApprovalDock
        compact
        threadId={childThreadId}
        workspaceId={resolvedWorkspaceId}
        channelId={resolvedChannelId}
      />
      <ChatComposer
        channelId={resolvedChannelId}
        compact
        hideMemberStrip
        isSubagent
        key={childThreadId}
        leadAgentId={targetAgentId}
        memberAgentIds={targetAgentId ? [targetAgentId] : []}
        placeholder={t.directMessageSubagentPlaceholder}
        threadId={childThreadId}
        workspaceId={resolvedWorkspaceId}
        worktreePath={resolvedWorktreePath}
      />
    </>
  )
}
