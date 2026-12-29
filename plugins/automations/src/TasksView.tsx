import type { HephClientContext } from "@heph/plugin-sdk/client"
import type { WorkTodo } from "@heph/protocol"
import { Button, Switch } from "@heph/ui"
import { ArrowUpRight, Check, Play, Plus, Trash2 } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { Editor } from "./Editor.js"
import {
  Action,
  Badge,
  Metadata,
  openThread,
  statusLabel,
  useLive,
  useView,
} from "./view.js"

export function TasksView({
  ctx,
  onReady,
}: {
  ctx: HephClientContext
  onReady: (open: () => void) => () => void
}) {
  const live = useLive(
    useCallback(
      () =>
        Promise.all([
          ctx.rpc.call<WorkTodo[]>("todos.list", {}),
          ctx.rpc.call<{ autoRun: boolean }>("todos.queueConfig", {}),
        ]),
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
  const [status, setStatus] = useState("")
  const [creating, setCreating] = useState(false)
  useEffect(() => onReady(() => setCreating(true)), [onReady])
  const rows = live.data?.[0].filter(
    (row) =>
      (!workspace || row.workspaceId === workspace) &&
      (!status || row.status === status),
  )
  const auto = t("Auto-run", "自动运行")
  const priority = {
    high: t("High priority", "高优先级"),
    normal: t("Normal priority", "普通优先级"),
    low: t("Low priority", "低优先级"),
  }
  return (
    <div className="ha-page">
      <div className="ha-toolbar">
        {filter}
        <div className="ha-pills">
          {(["", "backlog", "running", "review", "done"] as const).map(
            (value) => (
              <Button
                key={value}
                variant={status === value ? "ink" : "ghost"}
                size="sm"
                aria-pressed={status === value}
                onClick={() => setStatus(value)}
              >
                {value ? statusLabel(value, t) : t("All", "全部")}
              </Button>
            ),
          )}
        </div>
        <div className="ha-end">
          {auto}
          <Switch
            size="sm"
            ariaLabel={auto}
            disabled={pending || !live.data}
            checked={live.data?.[1].autoRun ?? false}
            onChange={(autoRun) =>
              void mutate("todos.queueConfig", { autoRun })
            }
          />
        </div>
        <Button size="sm" variant="ink" onClick={() => setCreating(true)}>
          <Plus size={14} />
          {t("New task", "新建任务")}
        </Button>
      </div>
      {(error || live.error) && <p role="alert">{error || live.error}</p>}
      {rows?.length === 0 && (
        <p className="ha-empty">{t("No tasks", "暂无任务")}</p>
      )}
      {rows?.map((row) => (
        <article key={row.id} className="ha-row">
          <span
            className="ha-dot"
            data-priority={row.priority}
            title={priority[row.priority]}
          />
          <div className="ha-main">
            <h3 title={row.title}>{row.title}</h3>
            <Metadata item={row} snapshot={snapshot} />
          </div>
          <Badge t={t} status={row.status} />
          <div className="ha-actions">
            {(row.status === "backlog" || row.status === "failed") && (
              <Action
                label={t("Run", "运行")}
                icon={Play}
                disabled={pending}
                run={() => void mutate("todos.start", { id: row.id })}
              />
            )}
            {row.channelId && row.threadId && (
              <Action
                label={t("Open thread", "打开会话")}
                icon={ArrowUpRight}
                run={() => void openThread(ctx, row)}
              />
            )}
            {row.status === "review" && (
              <Action
                label={t("Mark done", "标记完成")}
                icon={Check}
                disabled={pending}
                run={() =>
                  void mutate("todos.update", {
                    id: row.id,
                    patch: { status: "done" },
                  })
                }
              />
            )}
            <Action
              label={t("Delete", "删除")}
              icon={Trash2}
              disabled={pending}
              run={() => setDeleting(row)}
            />
          </div>
        </article>
      ))}
      {creating && (
        <Editor
          ctx={ctx}
          snapshot={snapshot}
          workspace={workspace}
          task
          saved={live.refresh}
          close={() => setCreating(false)}
        />
      )}
      {confirmation}
    </div>
  )
}
