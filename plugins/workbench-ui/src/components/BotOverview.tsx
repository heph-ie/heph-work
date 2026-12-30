import {
  type AgentProfile,
  type Automation,
  engineLabel,
  isProjectAllowedForBot,
  isProjectWorkspace,
  type WorkTodo,
} from "@heph/protocol"
import { Button, useAsyncResource } from "@heph/ui"
import { CircleDot, Clock, ListTodo, Pencil } from "lucide-react"
import { useLayoutEffect, useMemo, useState } from "react"
import { useApp, useEndpointGeneration } from "../app-context.js"
import { useStore, useUiSlots } from "../hooks.js"
import { formatContextUsage, useContextUsage } from "../lib/context-usage.js"
import { isLive, rosterRows } from "../lib/delegation-roster.js"
import { accessLevelLabel } from "../lib/permissions.js"
import { upsertEntity } from "../lib/project-helpers.js"
import { homeThreadIds, selectThreadActivity } from "../lib/thread-activity.js"
import { useAgentLabels } from "../lib/useAgentLabels.js"
import { useNow } from "../lib/useNow.js"
import { useActivityInput } from "../lib/useThreadActivity.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { AgentIcon } from "../primitives/AgentIcon.js"
import { BotEditorDialog } from "./BotEditorDialog.js"
import { BotSuggestionsSection } from "./BotSuggestionsSection.js"
import { RosterRow } from "./DelegationRoster.js"
import { MemorySection } from "./MemorySection.js"
import { overviewLink, Section } from "./OverviewSection.js"

function BotSummary({
  bot,
  threadId,
}: {
  bot: AgentProfile
  threadId: string
}) {
  const usage = useContextUsage(threadId, bot.id)
  const { stores, t } = useApp()
  const project = useStore(stores.workspace).find(
    (ws) =>
      ws.id === bot.botConfig?.defaultWorkspaceId &&
      isProjectWorkspace(ws) &&
      isProjectAllowedForBot(bot, ws.id),
  )
  const skills = bot.botConfig?.skillNames
  const [editing, setEditing] = useState(false)
  const worker = bot.botConfig?.worker
  function engine(id: string, model?: string) {
    const title = [engineLabel({ id }), model].filter(Boolean).join(" · ")
    return (
      <>
        <AgentIcon agentId={id} size={14} />
        <span className="truncate" title={title}>
          {title}
        </span>
      </>
    )
  }
  return (
    <div className="space-y-3 py-4">
      <div className="flex items-center gap-2.5">
        <AgentAvatar {...bot} size="lg" contextUsage={usage} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-ink-primary">
            {bot.name}
          </p>
          {bot.description && (
            <p className="line-clamp-2 break-words" title={bot.description}>
              {bot.description}
            </p>
          )}
        </div>
        <Button
          size="icon-sm"
          variant="ghost"
          title={t.editAgent}
          aria-label={t.editAgent}
          onClick={() => setEditing(true)}
        >
          <Pencil size={14} aria-hidden />
        </Button>
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-ink-muted">
        <dt>{t.botBrain}</dt>
        <dd className="flex items-center gap-1.5 text-ink-primary">
          {engine(bot.providerId, bot.defaultModel)}
        </dd>
        {usage && (
          <>
            <dt>{t.contextLabel}</dt>
            <dd className="tabular-nums text-ink-secondary">
              {formatContextUsage(usage)}
            </dd>
          </>
        )}
        {bot.botConfig?.codeWork === "workers" ? (
          <>
            <dt>{t.workAgent}</dt>
            <dd className="flex items-center gap-1.5 text-ink-primary">
              {worker ? engine(worker.providerId, worker.model) : t.autoWorker}
            </dd>
          </>
        ) : (
          <>
            <dt>{t.workMode}</dt>
            <dd className="text-ink-secondary">{t.workDirectly}</dd>
          </>
        )}
        {project && (
          <>
            <dt>{t.defaultProject}</dt>
            <dd className="truncate text-ink-secondary" title={project.name}>
              {project.name}
            </dd>
          </>
        )}
        {!!skills?.length && (
          <>
            <dt>{t.botSkills}</dt>
            <dd className="flex flex-wrap gap-1">
              {skills.map((name) => (
                <span
                  key={name}
                  title={name}
                  className="max-w-full truncate rounded-full bg-subtle px-2 text-ink-secondary shadow-hairline"
                >
                  {name}
                </span>
              ))}
            </dd>
          </>
        )}
        <dt>{t.permissions}</dt>
        <dd className="text-ink-secondary">
          {accessLevelLabel(bot.permissionPolicy, t)}
        </dd>
      </dl>
      {editing && (
        <BotEditorDialog agent={bot} close={() => setEditing(false)} />
      )}
    </div>
  )
}

function Assignments({ agentId }: { agentId: string }) {
  const { client, t, ui, toast } = useApp()
  const views = useUiSlots(ui, "mainView")
  const key = useEndpointGeneration()
  const tasks = useAsyncResource(
    () => client.call<WorkTodo[]>("todos.list", {}),
    {
      key,
      enabled: views.some((view) => view.id === "heph.todos.board"),
    },
  )
  const schedules = useAsyncResource(
    () => client.call<Automation[]>("automations.list", {}),
    {
      key,
      enabled: views.some((view) => view.id === "heph.automations.schedules"),
    },
  )
  useLayoutEffect(
    () =>
      client.subscribeEvents(
        (event) => {
          if (event.type === "work_todo.changed") void tasks.refresh()
          if (event.type === "automation.changed") void schedules.refresh()
        },
        () => {
          void tasks.refresh()
          void schedules.refresh()
        },
      ),
    [client, tasks.refresh, schedules.refresh],
  )
  const groups = [
    {
      title: t.botAssignedTasks,
      action: "todos.openDetail",
      Icon: ListTodo,
      items: (tasks.data ?? [])
        .filter(
          (row) =>
            row.assigneeKind === "agent" &&
            row.agentProfileId === agentId &&
            row.status !== "done" &&
            row.status !== "cancelled",
        )
        .map(({ id, title }) => ({ id, title })),
    },
    {
      title: t.botAutomations,
      action: "automations.openDetail",
      Icon: Clock,
      items: (schedules.data ?? [])
        .filter((row) => row.enabled && row.agentProfileId === agentId)
        .map(({ id, name }) => ({ id, title: name })),
    },
  ]
  return groups.map(({ title, action, Icon, items }) =>
    items.length ? (
      <Section title={title} count={items.length} key={action}>
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className={overviewLink}
            title={item.title}
            onClick={() =>
              void ui?.actions
                .invoke(action, item.id)
                .catch((error) =>
                  toast.show({ title: String(error), tone: "fail" }),
                )
            }
          >
            <Icon size={14} className="shrink-0 text-ink-muted" aria-hidden />
            <span className="truncate">{item.title}</span>
          </button>
        ))}
      </Section>
    ) : null,
  )
}

export function BotOverview({
  bot,
  threadId,
  workspaceId,
}: {
  bot: AgentProfile
  threadId: string
  workspaceId: string
}) {
  const { t, stores, navigate, client } = useApp()
  const activity = useActivityInput()
  const labels = useAgentLabels()
  const trees = useStore(stores.worktree)
  const { humanGates, tasks } = useMemo(
    () => selectThreadActivity(activity, homeThreadIds(activity, workspaceId)),
    [activity, workspaceId],
  )
  const rows = useMemo(() => {
    const runs = rosterRows(tasks, [], [], activity, bot.id, labels, t)
    const recent = runs
      .filter((row) => !isLive(row))
      .sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""))
      .slice(0, 5)
    return [...runs.filter(isLive), ...recent]
  }, [tasks, activity, bot.id, labels, t])
  const now = useNow(rows.some(isLive))
  return (
    <div data-testid="bot-overview">
      <BotSummary bot={bot} threadId={threadId} />
      {humanGates.length > 0 && (
        <Section title={t.needsYou} count={humanGates.length}>
          {humanGates.map((gate) => {
            const thread = activity.threads.get(gate.threadId)
            return (
              <button
                type="button"
                key={gate.id}
                className={overviewLink}
                title={gate.title}
                onClick={() =>
                  navigate(
                    thread
                      ? {
                          kind: "channel",
                          channelId: thread.channelId,
                          threadId: thread.id,
                        }
                      : { kind: "needs-you" },
                  )
                }
              >
                <CircleDot
                  aria-hidden
                  size={14}
                  className="shrink-0 text-status-warn-fg"
                />
                <span className="truncate">{gate.title}</span>
              </button>
            )
          })}
        </Section>
      )}
      <BotSuggestionsSection key={bot.id} bot={bot} />
      <MemorySection
        key={`memory-${bot.id}`}
        scope="bot"
        agentProfileId={bot.id}
        enabled={bot.botConfig?.memoryEnabled === true}
        onEnable={async () => {
          const updated = await client.call<AgentProfile>("agent.update", {
            agentId: bot.id,
            botConfig: { ...bot.botConfig, memoryEnabled: true },
          })
          stores.agent.set((prev) => upsertEntity(prev, updated))
        }}
      />
      {rows.length > 0 && (
        <Section title={t.botRecentWork} count={rows.length}>
          <ul className="@container">
            {rows.map((row) => (
              <RosterRow
                overview
                key={row.key}
                row={row}
                now={now}
                worktrees={trees}
              />
            ))}
          </ul>
        </Section>
      )}
      <Assignments agentId={bot.id} />
    </div>
  )
}
