import type { WorkTodo } from "@heph/protocol"
import { ArrowUpRight, Check, GitBranch, Play, Trash2 } from "lucide-react"
import { Action, Badge, type useView } from "./view.js"

export type TaskAction =
  "detail" | "run" | "thread" | "done" | "delete" | "edit"
export interface TaskProps {
  item: WorkTodo
  view: ReturnType<typeof useView>
  act: (action: TaskAction) => void
}
export function TaskCard({
  item,
  view: { snapshot, t, pending },
  act,
  list,
  onDragEnd,
  onDrag,
}: TaskProps & { list: boolean; onDrag: () => void; onDragEnd: () => void }) {
  const workspace =
    snapshot.workspaces.find((w) => w.id === item.workspaceId)?.name ??
    item.workspaceId
  const agent =
    snapshot.agents.find((a) => a.id === item.agentProfileId)?.name ??
    item.agentProfileId ??
    t("Unassigned", "未分配")
  const priority = {
    low: t("Low priority", "低优先级"),
    normal: t("Normal priority", "普通优先级"),
    high: t("High priority", "高优先级"),
  }[item.priority]
  const status = item.status
  return (
    <article
      className="ht-card"
      draggable={!list && !pending}
      onDragStart={(e) => {
        onDrag()
        e.dataTransfer.setData("text/plain", item.id)
        e.dataTransfer.effectAllowed = "move"
      }}
      onDragEnd={onDragEnd}
    >
      <span
        title={priority}
        data-priority={item.priority}
        className="ht-priority"
      />
      <div className="ht-copy">
        <button
          type="button"
          className="ht-link"
          title={item.title}
          onClick={() => act("detail")}
        >
          {item.title}
        </button>
        <p>{item.prompt}</p>
      </div>
      {list && <span className="ht-workspace">{workspace}</span>}
      <div className="ht-status">
        {!list && status === "backlog" ? (
          <span className="ht-project">
            {item.isolation === "worktree" && <GitBranch size={12} />}
            {workspace}
          </span>
        ) : (
          <Badge status={status} t={t} />
        )}
      </div>
      {list && <span className="ht-agent">{agent}</span>}
      <div className="ht-actions">
        {(status === "backlog" || status === "failed") && (
          <Action
            icon={Play}
            label={t("Run", "运行")}
            disabled={pending}
            run={() => act("run")}
          />
        )}
        {item.channelId && item.threadId && (
          <Action
            icon={ArrowUpRight}
            label={t("Open thread", "打开会话")}
            run={() => act("thread")}
          />
        )}
        {status === "review" && (
          <Action
            icon={Check}
            label={t("Mark done", "标记完成")}
            disabled={pending}
            run={() => act("done")}
          />
        )}
        {list && (
          <Action
            icon={Trash2}
            label={t("Delete", "删除")}
            disabled={pending}
            run={() => act("delete")}
          />
        )}
      </div>
    </article>
  )
}
