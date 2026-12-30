import type { HephClientContext } from "@heph/plugin-sdk/client"
import { openThread } from "@heph/plugin-sdk/client"
import type { Automation, AutomationRun } from "@heph/protocol"
import {
  Button,
  IconAction,
  SegmentedControl,
  Switch,
  useAsyncResource,
} from "@heph/ui"
import {
  ArrowUpRight,
  Clock,
  History,
  Pencil,
  Play,
  Plus,
  Trash2,
} from "lucide-react"
import { useCallback, useEffect, useLayoutEffect, useState } from "react"
import { Editor, scheduleLabel } from "./Editor.js"
import { type AutomationTemplate, templates } from "./templates.js"
import { Badge, Metadata, type Translate, useView } from "./view.js"

function relative(iso: string, t: Translate) {
  const minutes = (Date.parse(iso) - Date.now()) / 60000
  if (minutes < 1) return t("Due now", "即将运行")
  const format = new Intl.RelativeTimeFormat(t("en", "zh-CN"), {
    style: "short",
  })
  if (minutes < 60) return format.format(Math.round(minutes), "minute")
  if (minutes < 1440) return format.format(Math.round(minutes / 60), "hour")
  return format.format(Math.round(minutes / 1440), "day")
}

function timestamp(iso: string, t: Translate) {
  return new Date(iso).toLocaleString(t("en", "zh-CN"), {
    dateStyle: "medium",
    timeStyle: "short",
  })
}

function RunHistory({
  ctx,
  id,
  t,
}: {
  ctx: HephClientContext
  id: string
  t: Translate
}) {
  const { data, error, status, refresh } = useAsyncResource(
    () =>
      ctx.rpc.call<AutomationRun[]>("automations.listRuns", {
        automationId: id,
        limit: 10,
      }),
    { key: id },
  )
  useLayoutEffect(
    () =>
      ctx.events.subscribe((event) => {
        if (
          event.type === "automation.changed" &&
          event.payload.entityId === id
        )
          void refresh()
      }, refresh),
    [ctx, refresh, id],
  )
  return (
    <div
      className="ha-history"
      aria-busy={status === "loading" || status === "refreshing"}
    >
      {status === "failed" && <p role="alert">{String(error)}</p>}
      {data?.length === 0 && t("No runs yet", "暂无运行记录")}
      {data?.map((run) => (
        <div className="ha-run" key={run.id}>
          <Badge status={run.status} t={t} />
          {run.trigger === "manual"
            ? t("Manual", "手动")
            : t("Schedule", "定时")}
          <time dateTime={run.startedAt}>{timestamp(run.startedAt, t)}</time>
          {run.model && (
            <span className="ha-run-model" title={run.model}>
              {run.model}
            </span>
          )}
          {run.channelId && run.threadId && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void openThread(ctx, run)}
            >
              {t("Open thread", "打开会话")}
              <ArrowUpRight size={13} />
            </Button>
          )}
          {run.error && <p>{run.error}</p>}
        </div>
      ))}
    </div>
  )
}

type Draft = { itemId?: string; template?: AutomationTemplate }

export function AutomationsView({
  ctx,
  onReady,
}: {
  ctx: HephClientContext
  onReady: (open: (id?: string) => void) => () => void
}) {
  const live = useAsyncResource(
    () => ctx.rpc.call<Automation[]>("automations.list", {}),
    { key: ctx },
  )
  useLayoutEffect(
    () =>
      ctx.events.subscribe((event) => {
        if (event.type === "automation.changed") void live.refresh()
      }, live.refresh),
    [ctx, live.refresh],
  )
  const {
    snapshot,
    t,
    workspace,
    filter,
    confirmation,
    setDeleting,
    isPending,
    mutate,
    error,
  } = useView(ctx, live.refresh)
  const [editing, setEditing] = useState<Draft & { generation: number }>()
  const [status, setStatus] = useState("all")
  // The palette can replace an editor even while its save is in flight.
  const openEditor = useCallback((draft: Draft = {}) => {
    setEditing((previous) => ({
      ...draft,
      generation: (previous?.generation ?? 0) + 1,
    }))
  }, [])
  useEffect(
    () => onReady((itemId) => openEditor({ itemId })),
    [onReady, openEditor],
  )
  const selected = live.data?.find((row) => row.id === editing?.itemId)
  const [expanded, setExpanded] = useState<string>()
  const rows = live.data?.filter(
    (row) =>
      (!workspace || row.workspaceId === workspace) &&
      (status === "all" || row.enabled === (status === "enabled")),
  )
  return (
    <div
      className="ha-page"
      aria-busy={live.status === "loading" || live.status === "refreshing"}
    >
      <div className="ha-toolbar">
        {filter}
        <SegmentedControl
          ariaLabel={t("Status", "状态")}
          options={[
            { value: "all", label: t("All", "全部") },
            { value: "enabled", label: t("Enabled", "已启用") },
            { value: "paused", label: t("Paused", "已暂停") },
          ]}
          value={status}
          onChange={setStatus}
        />
        <Button
          className="ha-end"
          variant="ink"
          size="sm"
          onClick={() => openEditor()}
        >
          <Plus size={14} />
          {t("New automation", "新建自动化")}
        </Button>
      </div>
      {error !== undefined && <p role="alert">{String(error)}</p>}
      {live.status === "failed" && <p role="alert">{String(live.error)}</p>}
      {rows?.length === 0 &&
        (status !== "all" ? (
          <p className="ha-empty">
            {t("No matching automations", "没有匹配的自动化")}
          </p>
        ) : (
          <section className="ha-empty">
            <h2>{t("Start with a template", "从模板开始")}</h2>
            <div className="ha-cards">
              {templates(t).map((template) => {
                const Icon = template.icon
                return (
                  <button
                    key={template.cronExpr}
                    type="button"
                    className="ha-card"
                    onClick={() => openEditor({ template })}
                  >
                    <span className="ha-card-title">
                      <Icon size={17} aria-hidden />
                      {template.name}
                    </span>
                    <span>{template.description}</span>
                    <span className="ha-cadence">
                      <Clock size={12} aria-hidden />
                      {template.schedule}
                    </span>
                  </button>
                )
              })}
            </div>
            <Button variant="ghost" size="sm" onClick={() => openEditor()}>
              <Plus size={14} />
              {t("Blank automation", "空白自动化")}
            </Button>
          </section>
        ))}
      {rows?.map((row) => (
        <article key={row.id}>
          <div className="ha-row">
            <Switch
              size="sm"
              checked={row.enabled}
              ariaLabel={t("Enabled", "启用")}
              disabled={isPending(row.id)}
              onChange={(enabled) =>
                void mutate("automations.update", {
                  id: row.id,
                  patch: { enabled },
                })
              }
            />
            <div className="ha-main">
              <h3 title={row.name}>{row.name}</h3>
              <Metadata ctx={ctx} snapshot={snapshot} item={row} />
            </div>
            <div className="ha-schedule">
              <span>
                <Clock size={13} />
                {scheduleLabel(row, t)}{" "}
                {row.scheduleKind === "cron" && row.timezone}
              </span>
              {row.enabled && row.nextRunAt && (
                <time
                  dateTime={row.nextRunAt}
                  title={timestamp(row.nextRunAt, t)}
                >
                  {t("Next", "下次")} {relative(row.nextRunAt, t)}
                </time>
              )}
            </div>
            {row.lastStatus && <Badge status={row.lastStatus} t={t} />}
            <div className="ha-actions">
              <IconAction
                label={t("Run now", "立即运行")}
                icon={Play}
                disabled={isPending(row.id)}
                run={() => void mutate("automations.runNow", { id: row.id })}
              />
              <IconAction
                label={t("Edit", "编辑")}
                icon={Pencil}
                disabled={isPending(row.id)}
                run={() => openEditor({ itemId: row.id })}
              />
              <IconAction
                label={t("History", "历史记录")}
                icon={History}
                expanded={expanded === row.id}
                run={() =>
                  setExpanded(expanded === row.id ? undefined : row.id)
                }
              />
              <IconAction
                label={t("Delete", "删除")}
                icon={Trash2}
                disabled={isPending(row.id)}
                run={() => setDeleting(row)}
              />
            </div>
          </div>
          {expanded === row.id && <RunHistory ctx={ctx} id={row.id} t={t} />}
        </article>
      ))}
      {editing && (!editing.itemId || selected) && (
        <Editor
          key={editing.generation}
          ctx={ctx}
          snapshot={snapshot}
          workspace={workspace}
          item={selected}
          template={editing.template}
          saved={() => {
            setStatus("all")
            live.refresh()
          }}
          close={() =>
            setEditing((current) => (current === editing ? undefined : current))
          }
        />
      )}
      {confirmation}
    </div>
  )
}
