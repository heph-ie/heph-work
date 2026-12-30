import type { AgentProfile, Thread, Turn } from "@heph/protocol"
import {
  Button,
  ConfirmDialog,
  formatErrorMessage,
  StatusBadge,
} from "@heph/ui"
import {
  ArrowUp,
  Check,
  ChevronDown,
  Circle,
  CircleDot,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  GitFork,
  RotateCcw,
} from "lucide-react"
import { type ReactNode, useMemo, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore, useUiSlots } from "../hooks.js"
import {
  delegatedTaskStatusMeta,
  resolveRunPresentation,
} from "../lib/delegation-roster.js"
import { providerKey } from "../lib/provider-subagents.js"
import { providerText } from "../lib/provider-text.js"
import {
  type OverviewSection,
  projectOverview,
} from "../lib/thread-overview.js"
import { useAgentLabels } from "../lib/useAgentLabels.js"
import { useProviderSubagents } from "../lib/useProviderSubagents.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { readIndexedGroup } from "../stores.js"
import { SlotMount } from "./SlotMount.js"

const link =
  "flex min-w-0 w-full cursor-pointer items-center gap-2 rounded-md px-1 py-1.5 text-left hover:bg-hover hover:text-ink-primary"
function Section({
  title,
  count,
  children,
}: {
  title: string
  count?: string | number
  children: ReactNode
}) {
  return (
    <details
      open
      className="group py-3 shadow-[inset_0_0.5px_var(--border-hairline)]"
    >
      <summary className="flex cursor-pointer items-center gap-1 py-1 text-[13px] font-medium text-ink-primary">
        <ChevronDown
          aria-hidden
          size={14}
          className="-rotate-90 group-open:rotate-0"
        />
        {title}
        <span className="ml-auto text-xs tabular-nums text-ink-muted">
          {count}
        </span>
      </summary>
      {children}
    </details>
  )
}

function CheckpointRevert({
  worktreePath,
  checkpointId,
}: {
  worktreePath: string
  checkpointId: string
}) {
  const { client, toast, t } = useApp()
  const git = t.gitDelivery
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  async function revert() {
    setPending(true)
    try {
      const { safetyCheckpointId } = await client.worktreeRevertCheckpoint({
        worktreePath,
        checkpointId,
      })
      toast.show({
        tone: "done",
        title: git.revertedWithSafety(safetyCheckpointId),
      })
      setOpen(false)
    } catch (error) {
      toast.show({
        tone: "fail",
        title: git.revertCheckpoint,
        description: formatErrorMessage(error),
      })
    } finally {
      setPending(false)
    }
  }
  return (
    <>
      <Button
        size="icon-sm"
        variant="ghost"
        title={git.revertCheckpoint}
        aria-label={git.revertCheckpoint}
        data-testid="checkpoint-revert-button"
        onClick={() => setOpen(true)}
        disabled={pending}
      >
        <RotateCcw aria-hidden size={13} />
      </Button>
      {open && (
        <ConfirmDialog
          open
          pending={pending}
          title={git.revertConfirmTitle}
          description={
            <>
              {git.revertConfirmBody}{" "}
              <code className="break-all">{checkpointId}</code>
            </>
          }
          closeLabel={t.close}
          cancelLabel={t.cancel}
          confirmLabel={git.revertCheckpoint}
          tone="danger"
          onConfirm={revert}
          onCancel={() => setOpen(false)}
        />
      )}
    </>
  )
}

function TurnDetails({
  data,
  turns,
  labels,
  leadId,
  thread,
  worktreePath,
}: {
  data: OverviewSection
  labels: ReadonlyMap<string, AgentProfile>
  turns: readonly Turn[]
  leadId?: string
  thread: Thread
  worktreePath?: string
}) {
  const { setInspector, openDiff, openFiles, stores, t } = useApp()
  const trees = useStore(stores.worktree)
  const { workspaceId, channelId, id: threadId } = thread
  const scope = { workspaceId, channelId, threadId, worktreePath }
  if (!data.tasks.length && !data.files.size && !data.checkpoints.size)
    return null
  return (
    <div className="ml-4 pl-2 text-ink-secondary shadow-[inset_0.5px_0_var(--border-hairline)]">
      {data.tasks.map((task) => {
        const managed = "childThreadId" in task
        const title = providerText(task.title) || t.subagent
        const run = resolveRunPresentation(task, turns, leadId, labels, t)
        const { agent } = run
        const status = delegatedTaskStatusMeta(task.status, t)
        return (
          <button
            type="button"
            className={link}
            title={title}
            key={managed ? task.id : providerKey(task)}
            data-testid="overview-subagent"
            data-run-kind={run.runKind}
            onClick={() =>
              setInspector({
                kind: "subagent",
                title,
                parentThreadId: threadId,
                workspaceId,
                channelId,
                ...(managed
                  ? {
                      taskId: task.id,
                      childThreadId: task.childThreadId,
                      worktreePath: trees.find(
                        (tree) =>
                          tree.id === task.worktreeId &&
                          tree.status === "active",
                      )?.path,
                    }
                  : { origin: "provider", provider: task }),
              })
            }
          >
            {agent && <AgentAvatar {...agent} size="sm" />}
            <span className="min-w-0 flex-1">
              <span className="block truncate">{title}</span>
              <span className="block truncate text-[11px] text-ink-muted">
                {run.label}
              </span>
            </span>
            <StatusBadge {...status} />
          </button>
        )
      })}
      {[...data.files.values()].map(({ label, filePath, counts }) => (
        <button
          type="button"
          key={label}
          className={link}
          data-testid="overview-file"
          title={label || t.diff}
          disabled={!filePath && !worktreePath}
          onClick={() =>
            filePath
              ? openFiles({ ...scope, filePath })
              : worktreePath &&
                openDiff({ ...scope, worktreePath, title: label || t.diff })
          }
        >
          <FileDiff aria-hidden size={14} className="shrink-0 text-ink-muted" />
          <span className="flex-1 truncate font-mono">{label || t.diff}</span>
          {counts && (
            <span className="shrink-0 tabular-nums">
              <span className="text-m-eucalyptus">+{counts.added}</span>{" "}
              <span className="text-m-rose">−{counts.removed}</span>
            </span>
          )}
        </button>
      ))}
      {[...data.checkpoints].map(([id, artifact]) => (
        <div
          key={id}
          data-testid="overview-checkpoint"
          className="flex min-w-0 items-center gap-2 px-1 py-1"
        >
          <GitCommitHorizontal size={14} aria-hidden />
          <span className="flex-1 truncate font-mono" title={id}>
            {artifact.label}
          </span>
          {worktreePath && (
            <CheckpointRevert
              key={worktreePath}
              checkpointId={id}
              worktreePath={worktreePath}
            />
          )}
        </div>
      ))}
    </div>
  )
}

function OpenActions({
  workspaceId,
  threadId,
}: {
  workspaceId: string
  threadId: string
}) {
  const { ui } = useApp()
  const actions = useUiSlots(ui, "fileAction")
  const mounts = useMemo(
    () =>
      actions.map((action) => ({
        id: action.id,
        mount: (container: HTMLElement) =>
          action.mount(container, { workspaceId, threadId, compact: true }),
      })),
    [actions, workspaceId, threadId],
  )
  return mounts.map(({ id, mount }) => (
    <SlotMount key={id} mount={mount} inline />
  ))
}

export function ThreadOverview({
  threadId,
  onJump,
}: {
  threadId: string
  onJump?: (entryId: string) => void
}) {
  const { stores, t, navigate, locale } = useApp()
  const threads = useStore(stores.thread)
  const thread = threads.find((item) => item.id === threadId)
  const channel = useStore(stores.channel).find(
    (item) => item.id === thread?.channelId,
  )
  const workspace = useStore(stores.workspace).find(
    (item) => item.id === thread?.workspaceId,
  )
  const labels = useAgentLabels()
  const tree = useStore(stores.worktree).find(
    (item) => item.id === thread?.worktreeId,
  )
  const path = tree?.path ?? thread?.repoPath ?? workspace?.rootPath
  const messages = readIndexedGroup(
    useStore(stores.messagesByThreadId ?? stores.message),
    threadId,
    (m) => m.threadId,
  )
  const turns = readIndexedGroup(
    useStore(stores.turnsByThreadId ?? stores.turn),
    threadId,
    (tr) => tr.threadId,
  )
  const events = useStore(stores.overviewEventsByTurnId)
  const tasks = useStore(stores.delegatedTask)
  const providers = useProviderSubagents(threadId)
  const artifacts = useStore(stores.artifact)
  const { tokens, rows, unlinked, plan } = useMemo(
    () =>
      projectOverview(
        messages,
        turns,
        events,
        [
          ...tasks.filter(
            (task) => task.parentThreadId === threadId && !task.detachedAt,
          ),
          ...providers,
        ],
        artifacts.filter((a) => a.threadId === threadId),
        path,
      ),
    [messages, turns, events, tasks, providers, artifacts, threadId, path],
  )
  if (!thread) return null
  const parent = threads.find((item) => item.id === thread.parentThreadId)
  const children = threads.filter(
    (item) =>
      item.parentThreadId === threadId && item.relationshipToParent === "fork",
  )
  const leadId = thread.activeAgentProfileId ?? channel?.leadAgentId
  const members =
    channel && leadId ? [...new Set([leadId, ...channel.memberAgentIds])] : []
  const permissions = {
    readonly: t.accessReadonly,
    ask: t.accessAsk,
    accept_edits: t.accessAcceptEdits,
    full_access: t.accessFullAccess,
  }
  const scope = {
    thread,
    labels,
    turns,
    leadId,
    worktreePath: tree?.status === "removed" ? undefined : path,
  }
  return (
    <div
      data-testid="thread-overview"
      className="min-h-0 flex-1 overflow-y-auto px-4 text-xs text-ink-secondary"
    >
      <div data-testid="overview-meta" className="space-y-2.5 py-4">
        {path && (
          <div className="flex items-center gap-2 font-mono" title={path}>
            <GitBranch aria-hidden size={14} className="shrink-0" />
            {tree?.branch && (
              <span
                className="max-w-1/2 truncate text-ink-primary"
                title={tree.branch}
              >
                {tree.branch}
              </span>
            )}
            <span
              dir="rtl"
              className="flex-1 truncate text-left text-ink-muted"
            >
              <bdi>{path}</bdi>
            </span>
            {scope.worktreePath && (
              <OpenActions
                workspaceId={thread.workspaceId}
                threadId={threadId}
              />
            )}
          </div>
        )}
        {members.map((id) => {
          const agent = labels.get(id)
          if (!agent) return null
          const model =
            turns.findLast(
              (tr) => tr.agentProfileId === id && tr.tokenUsage?.modelId,
            )?.tokenUsage?.modelId ??
            agent.defaultModel ??
            agent.providerId
          return (
            <div key={id} className="flex items-center gap-2">
              <AgentAvatar {...agent} size="sm" />
              <span className="max-w-1/3 truncate font-medium text-ink-primary">
                {agent.name}
              </span>
              {id === leadId && (
                <span className="text-ink-muted">{t.lead}</span>
              )}
              <span title={model} className="ml-auto truncate">
                {model}
              </span>
              <span className="shrink-0 text-ink-muted">
                {permissions[agent.permissionPolicy]}
              </span>
            </div>
          )
        })}
        <p className="tabular-nums text-ink-muted">
          {t.overviewTurns} {turns.length} · {tokens.toLocaleString(locale)}{" "}
          {t.overviewTokens}
        </p>
        <TurnDetails data={unlinked} {...scope} />
      </div>
      {plan.length > 0 && (
        <Section
          title={t.overviewPlan}
          count={`${plan.filter((item) => item.status === "completed").length} / ${plan.length}`}
        >
          <ul data-testid="overview-plan">
            {plan.map(({ id, content, status }) => {
              const Icon =
                status === "completed"
                  ? Check
                  : status === "in_progress"
                    ? CircleDot
                    : Circle
              return (
                <li key={id} className="flex gap-2 px-1 py-1.5 leading-5">
                  <Icon
                    aria-hidden
                    size={13}
                    className={`mt-1 shrink-0 ${status === "completed" ? "text-m-eucalyptus" : status === "in_progress" ? "text-status-run-fg" : "text-ink-muted"}`}
                  />
                  <span className="break-words min-w-0">{content}</span>
                </li>
              )
            })}
          </ul>
        </Section>
      )}
      {(parent || children.length > 0) && (
        <Section title={t.overviewLineage}>
          {(parent ? [parent, ...children] : children).map((item) => {
            const Icon = item === parent ? ArrowUp : GitFork
            return (
              <button
                type="button"
                className={link}
                key={item.id}
                onClick={() =>
                  navigate({
                    kind: "channel",
                    threadId: item.id,
                    channelId: item.channelId,
                  })
                }
              >
                <Icon aria-hidden size={14} />
                {item === parent ? t.overviewParent : t.fork}
                <span className="truncate text-ink-primary">
                  {item.title || item.id}
                </span>
              </button>
            )
          })}
        </Section>
      )}
      {rows.length ? (
        <Section title={t.overviewTurns} count={rows.length}>
          {rows.map((row, index) => (
            <div key={row.message.id} className="my-1">
              <button
                type="button"
                className={link}
                title={row.message.body}
                data-testid={`overview-turn-${index + 1}`}
                onClick={() => onJump?.(row.message.id)}
              >
                <span className="tabular-nums text-ink-muted">
                  #{index + 1}
                </span>
                <span className="truncate text-ink-primary">
                  {row.message.body || t.queueAttachments}
                </span>
              </button>
              <TurnDetails data={row} {...scope} />
            </div>
          ))}
        </Section>
      ) : (
        <p className="py-4 text-ink-muted">{t.overviewEmpty}</p>
      )}
    </div>
  )
}
