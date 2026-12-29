import type { HephClientContext } from "@heph/plugin-sdk/client"
import type { Automation, AutomationRun } from "@heph/protocol"
import { Button, Switch } from "@heph/ui"
import {
  ArrowUpRight,
  Clock,
  History,
  Pencil,
  Play,
  Plus,
  Trash2,
} from "lucide-react"
import { useCallback, useState } from "react"
import { Editor, scheduleLabel } from "./Editor.js"
import {
  Action,
  Badge,
  Metadata,
  openThread,
  type Translate,
  useLive,
  useView,
} from "./view.js"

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
  const { data, error } = useLive(
    useCallback(
      () =>
        ctx.rpc.call<AutomationRun[]>("automations.listRuns", {
          automationId: id,
          limit: 10,
        }),
      [ctx, id],
    ),
  )
  return (
    <div className="ha-history">
      {error && <p role="alert">{error}</p>}
      {data?.length === 0 && t("No runs yet", "暂无运行记录")}
      {data?.map((run) => (
        <div className="ha-run" key={run.id}>
          <Badge status={run.status} t={t} />
          {run.trigger === "manual"
            ? t("Manual", "手动")
            : t("Schedule", "定时")}
          <time dateTime={run.startedAt}>{timestamp(run.startedAt, t)}</time>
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

export function AutomationsView({ ctx }: { ctx: HephClientContext }) {
  const live = useLive(
    useCallback(
      () => ctx.rpc.call<Automation[]>("automations.list", {}),
      [ctx],
    ),
  )
  const {
    snapshot,
    t,
    workspace,
    filter,
    confirmation,
    setDeleting,
    pending,
    mutate,
    error,
  } = useView(ctx, live.refresh)
  const [editing, setEditing] = useState<Automation | "new">()
  const [expanded, setExpanded] = useState<string>()
  const rows = live.data?.filter(
    (row) => !workspace || row.workspaceId === workspace,
  )
  return (
    <div className="ha-page">
      <div className="ha-toolbar">
        {filter}
        <Button
          className="ha-end"
          variant="ink"
          size="sm"
          onClick={() => setEditing("new")}
        >
          <Plus size={14} />
          {t("New automation", "新建自动化")}
        </Button>
      </div>
      {(error || live.error) && <p role="alert">{error || live.error}</p>}
      {rows?.length === 0 && (
        <p className="ha-empty">{t("No automations", "暂无自动化")}</p>
      )}
      {rows?.map((row) => (
        <article key={row.id}>
          <div className="ha-row">
            <div className="ha-main">
              <h3 title={row.name}>{row.name}</h3>
              <Metadata snapshot={snapshot} item={row} />
            </div>
            <div className="ha-schedule">
              <span>
                <Clock size={13} />
                {scheduleLabel(row, t)}{" "}
                {row.scheduleKind === "cron" && row.timezone}
              </span>
              {row.enabled && row.nextRunAt && (
                <time dateTime={row.nextRunAt}>
                  {t("Next", "下次")} {timestamp(row.nextRunAt, t)}
                </time>
              )}
            </div>
            {row.lastStatus && <Badge status={row.lastStatus} t={t} />}
            <div className="ha-actions">
              <Action
                label={t("Run now", "立即运行")}
                icon={Play}
                disabled={pending}
                run={() => void mutate("automations.runNow", { id: row.id })}
              />
              <Switch
                size="sm"
                checked={row.enabled}
                ariaLabel={t("Enabled", "启用")}
                disabled={pending}
                onChange={(enabled) =>
                  void mutate("automations.update", {
                    id: row.id,
                    patch: { enabled },
                  })
                }
              />
              <Action
                label={t("Edit", "编辑")}
                icon={Pencil}
                disabled={pending}
                run={() => setEditing(row)}
              />
              <Action
                label={t("History", "历史记录")}
                icon={History}
                expanded={expanded === row.id}
                run={() =>
                  setExpanded(expanded === row.id ? undefined : row.id)
                }
              />
              <Action
                label={t("Delete", "删除")}
                icon={Trash2}
                disabled={pending}
                run={() => setDeleting(row)}
              />
            </div>
          </div>
          {expanded === row.id && <RunHistory ctx={ctx} id={row.id} t={t} />}
        </article>
      ))}
      {editing && (
        <Editor
          ctx={ctx}
          snapshot={snapshot}
          workspace={workspace}
          item={editing === "new" ? undefined : editing}
          saved={live.refresh}
          close={() => setEditing(undefined)}
        />
      )}
      {confirmation}
    </div>
  )
}
