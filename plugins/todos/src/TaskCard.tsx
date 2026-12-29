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
export function PriorityIcon({ priority }: { priority: WorkTodo["priority"] }) {
  const active = { low: 1, normal: 2, high: 3 }[priority]
  return (
    <svg
      className="htd-priority"
      data-priority={priority}
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden="true"
    >
      {[4, 7, 10].map((height, index) => (
        <rect
          key={height}
          x={1 + index * 4.5}
          y={12 - height}
          width={3}
          height={height}
          rx={0.7}
          fill={index < active ? "currentColor" : "var(--ink-muted)"}
          opacity={index < active ? 1 : 0.25}
        />
      ))}
    </svg>
  )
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
      className="htd-card"
      draggable={!list && !pending}
      onDragStart={(e) => {
        onDrag()
        e.dataTransfer.setData("text/plain", item.id)
        e.dataTransfer.effectAllowed = "move"
      }}
      onDragEnd={onDragEnd}
    >
      {status === "done" ? (
        <Check className="htd-done" size={14} aria-hidden="true" />
      ) : (
        <span className="htd-signal" title={priority}>
          <PriorityIcon priority={item.priority} />
        </span>
      )}
      <div className="htd-copy">
        <button
          type="button"
          className="htd-link"
          title={item.title}
          onClick={() => act("detail")}
        >
          {item.title}
        </button>
        <p>{item.prompt}</p>
      </div>
      {list && <span className="htd-workspace">{workspace}</span>}
      <div className="htd-status">
        {!list && status === "backlog" ? (
          <span className="htd-project">
            {item.isolation === "worktree" && <GitBranch size={12} />}
            {workspace}
          </span>
        ) : (
          <Badge status={status} t={t} />
        )}
      </div>
      {list && <span className="htd-agent">{agent}</span>}
      <div className="htd-actions">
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
