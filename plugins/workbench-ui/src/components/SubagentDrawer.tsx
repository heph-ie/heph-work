import type { ProviderSubagent } from "@heph/protocol"
import {
  Button,
  EmptyState,
  InspectorTabs,
  StatusBadge,
  Tooltip,
} from "@heph/ui"
import {
  ArrowUpRight,
  FileDiff,
  GitBranch,
  Square,
  Trash2,
  Unlink,
} from "lucide-react"
import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import {
  delegatedTaskStatusMeta,
  isLive,
  managedActivity,
  prioritizeRows,
  type RunPresentation,
  resolveSubagentWorktree,
  rosterRows,
} from "../lib/delegation-roster.js"
import { providerText } from "../lib/provider-text.js"
import {
  reconcileTabs,
  rememberTabs,
  subagentKey,
  subagentTabs,
} from "../lib/subagent-tabs.js"
import {
  isDelegatedTaskActive,
  selectThreadActivity,
} from "../lib/thread-activity.js"
import { useAgentLabels } from "../lib/useAgentLabels.js"
import { useDeleteSubagentThread } from "../lib/useDeleteSubagentThread.js"
import { useDetachSubagent } from "../lib/useDetachSubagent.js"
import { useNow } from "../lib/useNow.js"
import { useStopExecution } from "../lib/useStopExecution.js"
import type { StreamCommands } from "../lib/useStreamScroll.js"
import { useActivityInput, useMarkRead } from "../lib/useThreadActivity.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import type { SubagentInspector } from "../routes.js"
import { ChatComposer } from "./ChatComposer.js"
import { RosterRow, SubagentAvatar } from "./DelegationRoster.js"
import { PendingApprovalDock } from "./PendingApprovalDock.js"
import { StreamViewport } from "./StreamViewport.js"
import { TurnStream } from "./TurnStream.js"

export type SubagentDrawerProps = SubagentInspector & {
  providers: readonly ProviderSubagent[]
}

type WaitingBadge = { kind: "needs-you" | "queued"; label: string }

export function SubagentDrawer(props: SubagentDrawerProps) {
  return <ParentDrawer key={props.parentThreadId} {...props} />
}

function ParentDrawer(props: SubagentDrawerProps) {
  const { parentThreadId, providers, channelId, workspaceId } = props
  const { stores, t, setInspector, hydrated } = useApp()
  const activity = useActivityInput()
  const labels = useAgentLabels()
  const parentChannel =
    activity.threads.get(parentThreadId)?.channelId ?? channelId
  const channelLeadId = useStore(stores.channel).find(
    (channel) => channel.id === parentChannel,
  )?.leadAgentId
  const worktrees = useStore(stores.worktree)
  const tasks = useMemo(
    () =>
      (activity.tasks.get(parentThreadId) ?? []).toSorted((a, b) =>
        a.createdAt.localeCompare(b.createdAt),
      ),
    [activity.tasks, parentThreadId],
  )
  const rows = useMemo(
    () =>
      prioritizeRows(
        rosterRows(
          tasks,
          [],
          providers.filter((p) => p.parentThreadId === parentThreadId),
          activity,
          channelLeadId,
          labels,
          t,
        ),
      ),
    [tasks, providers, parentThreadId, activity, channelLeadId, labels, t],
  )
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
  const list = useMemo<SubagentInspector>(
    () => ({
      kind: "subagent",
      origin: "list",
      parentThreadId,
      channelId,
      workspaceId,
      title: t.childRuns,
    }),
    [parentThreadId, channelId, workspaceId, t.childRuns],
  )
  const items = rows.flatMap((row) => {
    const { run } = row
    if (!run) return []
    const { task, provider } = row
    const child = task && activity.threads.get(task.childThreadId)
    const route: SubagentInspector = task
      ? {
          ...list,
          origin: "heph",
          taskId: task.id,
          childThreadId: task.childThreadId,
          title: task.title,
          workspaceId: task.workspaceId,
          channelId: child?.channelId ?? channelId,
          worktreePath: resolveSubagentWorktree(
            worktrees,
            task.worktreeId ?? child?.worktreeId,
          ).path,
        }
      : provider
        ? {
            ...list,
            origin: "provider",
            provider,
            title: providerText(provider.title).trim() || t.subagent,
          }
        : list
    const badge = task ? waiting[tasks.indexOf(task)] : undefined
    const tone =
      badge || row.waitReason
        ? "warn"
        : row.kind === "running"
          ? "run"
          : row.kind === "failed"
            ? "fail"
            : undefined
    return {
      key: subagentKey(route) ?? row.key,
      route,
      badge,
      title: route.title,
      run,
      label: (
        <span className="block text-left">
          <span className="block overflow-hidden text-ellipsis text-[10px] leading-3 text-ink-muted">
            {run.label}
          </span>
          <span className="sr-only"> — </span>
          <span className="block overflow-hidden text-ellipsis leading-[14px]">
            {route.title}
          </span>
        </span>
      ),
      icon: run.agent ? (
        <SubagentAvatar
          {...run.agent}
          tab
          threadId={task?.childThreadId}
          agentProfileId={run.agent.id}
        />
      ) : null,
      suffix: tone ? (
        <span
          title={badge?.label ?? row.label}
          className="size-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: `var(--status-${tone}-dot)` }}
        />
      ) : undefined,
    }
  })
  const byKey = new Map(items.map((item) => [item.key, item]))
  const selected = subagentKey(props)
  const active = selected ? byKey.get(selected) : undefined
  const [saved, setSaved] = useState(() => ({
    keys: subagentTabs(stores, parentThreadId)?.keys ?? [],
    managedReady: false,
    providerReady: false,
  }))
  const roster = reconcileTabs(saved, byKey, selected, hydrated)
  const ready =
    props.origin === "provider" ? roster.providerReady : roster.managedReady
  const missing = ready && selected && !active
  useLayoutEffect(() => {
    if (saved !== roster) setSaved(roster)
    if (missing) setInspector(list)
  }, [saved, roster, missing, setInspector, list])
  useLayoutEffect(() => {
    rememberTabs(stores, parentThreadId, {
      keys: roster.keys,
      active: active?.route ?? (selected && !ready ? props : undefined),
    })
  }, [stores, parentThreadId, roster.keys, active, selected, ready, props])
  const tabs = roster.keys.flatMap((key) => byKey.get(key) ?? [])
  function closeTab(index: number) {
    setSaved({
      ...roster,
      keys: roster.keys.filter((key) => key !== tabs[index]?.key),
    })
    if (active === tabs[index])
      setInspector((tabs[index + 1] ?? tabs[index - 1])?.route ?? list)
  }
  const current = active ? items.indexOf(active) : -1
  const nextItem = active
    ? [...items.slice(current + 1), ...items.slice(0, current)].find(
        (item) => item.badge,
      )
    : undefined
  const now = useNow(
    !active && rows.some((row) => isLive(row) && row.startedAt),
  )
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface"
      data-thread-container
      data-testid="subagent-drawer"
      data-run-kind={active?.run.runKind}
    >
      <InspectorTabs
        overviewIcon={
          <GitBranch
            aria-hidden
            size={14}
            strokeWidth={1.75}
            className="shrink-0"
          />
        }
        overviewLabel={t.childRuns}
        overviewTestId="subagent-tab-list"
        itemTestId="subagent-tab-item"
        closeLabel={t.close}
        tabs={tabs}
        selected={active?.key}
        onSelect={(key) =>
          setInspector(key ? (byKey.get(key)?.route ?? list) : list)
        }
        onClose={closeTab}
      >
        {nextItem && (
          <Button
            data-testid="subagent-next-waiting"
            size="sm"
            variant="ghost"
            title={nextItem.title}
            onClick={() => setInspector(nextItem.route)}
          >
            {t.nextWaitingSubagent}
            <ArrowUpRight aria-hidden size={13} />
          </Button>
        )}
      </InspectorTabs>
      {!active ? (
        rows.length ? (
          <ul
            aria-label={t.childRuns}
            className="@container min-h-0 flex-1 overflow-y-auto"
          >
            {rows.map((row) => (
              <RosterRow
                overview
                key={row.key}
                row={row}
                now={now}
                worktrees={worktrees}
                workspaceId={workspaceId}
                channelId={channelId}
              />
            ))}
          </ul>
        ) : (
          <EmptyState title={t.noSubagents} />
        )
      ) : active.route.origin === "provider" ? (
        <ProviderHistory
          key={active.key}
          provider={active.route.provider}
          run={active.run}
        />
      ) : (
        active.route.origin !== "list" && (
          <ManagedSubagent
            {...active.route}
            key={active.key}
            worktreePath={
              active.route.worktreePath ??
              (props.origin !== "provider" && props.origin !== "list"
                ? props.worktreePath
                : undefined)
            }
            run={active.run}
            waiting={active.badge}
          />
        )
      )}
    </div>
  )
}

// Provider histories have no Heph thread. Never mount read markers, the
// approval dock, stop actions or the composer against a provider tool ID.
function ProviderHistory({
  provider,
  run,
}: {
  provider: ProviderSubagent
  run: RunPresentation
}) {
  const { t } = useApp()
  const status = delegatedTaskStatusMeta(provider.status, t)
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3 text-[13px] text-ink-primary">
      <div className="mb-3 flex items-center justify-between gap-2 text-[12px] text-ink-secondary">
        {run.agent && <AgentAvatar {...run.agent} size="sm" />}
        <span className="min-w-0 flex-1 truncate">{run.label}</span>
        <span>{t.accessReadonly}</span>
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
  waiting,
  run,
}: Exclude<SubagentInspector, { origin: "provider" | "list" }> & {
  run: RunPresentation
  waiting?: WaitingBadge
}) {
  const { stores, t, openDiff } = useApp()
  const stream = useRef<StreamCommands>(null)
  useMarkRead(childThreadId)
  const delegatedTasks = useStore(stores.delegatedTask)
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
  const { agent } = run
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
  const { tree: resolvedWorktree, path: resolvedWorktreePath } =
    resolveSubagentWorktree(worktrees, worktreeId, worktreePath)
  const removed = resolvedWorktree?.status === "removed"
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
  const { canDelete, deleteMany } = useDeleteSubagentThread()
  const { detach, detaching } = useDetachSubagent(childThreadId)
  const canDetach =
    task &&
    !task.detachedAt &&
    task.status !== "queued" &&
    task.status !== "starting"
  const childGates = gates.filter((gate) => gate.threadId === childThreadId)
  const hasChildTurns = !!latestTurn
  const { stop, stopping, stopTitle, canStop, stopScope } = useStopExecution(
    childThreadId,
    isActive ? task?.id : undefined,
  )
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {agent && (
            <SubagentAvatar
              {...agent}
              threadId={childThreadId}
              agentProfileId={agent.id}
            />
          )}
          <div className="min-w-0 flex-1">
            <div
              className="flex min-w-0 flex-wrap items-center gap-1.5"
              data-testid="subagent-status"
            >
              <span className="truncate text-[12.5px] font-medium text-ink-primary">
                {run.label}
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
          {canStop || stopping ? (
            <Tooltip content={stopScope}>
              <Button
                aria-label={stopping ? t.stopping : t.stop}
                aria-description={stopScope}
                title={stopTitle}
                data-testid="subagent-stop"
                disabled={detaching}
                loading={stopping}
                onClick={stop}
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
          {task && !isActive && canDelete(task) && (
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={stopping || detaching}
              title={t.deleteThread}
              aria-label={t.deleteThread}
              onClick={() => void deleteMany([task.childThreadId])}
              data-testid="subagent-delete"
            >
              <Trash2 size={14} aria-hidden />
            </Button>
          )}
        </div>
      </div>

      <StreamViewport key={childThreadId}>
        {(overlay) => (
          <>
            {task?.status === "failed" &&
            task.errorMessage &&
            !hasChildTurns ? (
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
              scrollRef={stream}
              jumpTarget={overlay}
              channelId={resolvedChannelId}
              compact
              gates={childGates}
              isSubagent
              leadAgentId={targetAgentId}
              threadId={childThreadId}
              workspaceId={resolvedWorkspaceId}
              worktreePath={resolvedWorktreePath}
            />
          </>
        )}
      </StreamViewport>

      <PendingApprovalDock
        compact
        threadId={childThreadId}
        channelId={resolvedChannelId}
      />
      <ChatComposer
        onSend={() => stream.current?.jumpToBottom()}
        channelId={resolvedChannelId}
        compact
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
