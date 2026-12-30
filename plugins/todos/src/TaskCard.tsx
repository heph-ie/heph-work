import type { WorkTodo } from "@heph/protocol"
import { IconAction } from "@heph/ui"
import {
  ArrowUpRight,
  Check,
  GitBranch,
  Play,
  Trash2,
  User,
} from "lucide-react"
import type { ReactNode } from "react"
import { Badge, type useView } from "./view.js"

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
  view: { ctx, snapshot, t, isPending },
  act,
  list,
  onDragEnd,
  onDrag,
}: TaskProps & { list: boolean; onDrag: () => void; onDragEnd: () => void }) {
  const pending = isPending(item.id)
  const workspace =
    snapshot.workspaces.find((w) => w.id === item.workspaceId)?.name ??
    item.workspaceId
  const agent = snapshot.agents.find((a) => a.id === item.agentProfileId)
  const creator =
    item.createdByKind === "automation"
      ? t("Automation", "自动化")
      : (snapshot.agents.find((a) => a.id === item.createdByAgentId)?.name ??
        t("Agent", "智能体"))
  const priority = {
    low: t("Low priority", "低优先级"),
    normal: t("Normal priority", "普通优先级"),
    high: t("High priority", "高优先级"),
  }[item.priority]
  const status = item.status
  return (
    <article
      className="htd-card"
      draggable={
        !list &&
        !pending &&
        !(
          item.assigneeKind === "agent" &&
          status === "running" &&
          item.threadId
        )
      }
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

      <button
        type="button"
        className="htd-link"
        title={item.title}
        onClick={() => act("detail")}
      >
        {item.title}
      </button>
      {item.prompt.trim() && <p className="htd-description">{item.prompt}</p>}
      {list && <span className="htd-workspace">{workspace}</span>}
      <div className="htd-card-footer">
        <div className="htd-status">
          {!list && status === "backlog" ? (
            <span className="htd-project">
              {item.assigneeKind === "agent" &&
                item.isolation === "worktree" && <GitBranch size={12} />}
              {workspace}
            </span>
          ) : (
            <Badge status={status} t={t} />
          )}
          {item.createdByKind !== "human" && (
            <span className="htd-creator">
              {t(`by ${creator}`, `${creator} 创建`)}
            </span>
          )}
        </div>
        <div className="htd-controls">
          {item.assigneeKind !== "unassigned" && (
            <span className="htd-agent">
              {item.assigneeKind === "human" ? (
                <>
                  <User size={12} aria-hidden />
                  {t("Me", "我")}
                </>
              ) : (
                <>
                  {agent && (ctx.ui.agentAvatar(agent) as ReactNode)}
                  {agent?.name ?? t("Agent", "智能体")}
                </>
              )}
            </span>
          )}
          <div className="htd-actions">
            {item.assigneeKind === "agent" && status !== "running" && (
              <IconAction
                icon={Play}
                label={t("Run", "运行")}
                disabled={pending}
                run={() => act("run")}
              />
            )}
            {(item.threadId || item.sourceThreadId) && (
              <IconAction
                icon={ArrowUpRight}
                label={t("Open thread", "打开会话")}
                run={() => act("thread")}
              />
            )}
            {status === "review" && (
              <IconAction
                icon={Check}
                label={t("Mark done", "标记完成")}
                disabled={pending}
                run={() => act("done")}
              />
            )}
            {list && (
              <IconAction
                icon={Trash2}
                label={t("Delete", "删除")}
                disabled={
                  pending ||
                  (item.assigneeKind === "agent" && status === "running")
                }
                run={() => act("delete")}
              />
            )}
          </div>
        </div>
      </div>
    </article>
  )
}
