import type { HephClientContext } from "@heph/plugin-sdk/client"
import { openThread } from "@heph/plugin-sdk/client"
import type { WorkTodo, WorkTodoStatus } from "@heph/protocol"
import { isProjectWorkspace } from "@heph/protocol"
import { Button, SegmentedControl, Select, useAsyncResource } from "@heph/ui"
import {
  Check,
  CircleDashed,
  Eye,
  Kanban,
  ListFilter,
  LoaderCircle,
  Plus,
} from "lucide-react"
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
} from "react"
import { type TaskAction, TaskCard } from "./TaskCard.js"
import { Editor, TaskDialog } from "./TaskDialogs.js"
import { type CreateDraft, useView } from "./view.js"

const ranks = { high: 0, normal: 1, low: 2 }
function lane(status: WorkTodoStatus) {
  return status === "cancelled"
    ? "done"
    : status === "failed"
      ? "review"
      : status
}
type Modal =
  | { mode: "detail" | "edit" | "delete"; id: string }
  | { mode: "create"; id?: never; draft?: CreateDraft; status?: WorkTodoStatus }
export function BoardView({
  ctx,
  onReady,
}: {
  ctx: HephClientContext
  onReady?: (show: (target: CreateDraft | string) => void) => () => void
}) {
  const live = useAsyncResource(
    () => ctx.rpc.call<WorkTodo[]>("todos.list", {}),
    { key: ctx },
  )
  useLayoutEffect(
    () =>
      ctx.events.subscribe((event) => {
        if (event.type === "work_todo.changed") void live.refresh()
      }, live.refresh),
    [ctx, live.refresh],
  )
  const view = useView(ctx, live.refresh)
  const { t, snapshot, mutate, failure } = view
  const error = failure?.message
  const [tab, setTab] = useState("all")
  const [owner, setOwner] = useState("all")
  const [mode, setMode] = useState("board")
  const [sort, setSort] = useState("priority")
  const [filter, setFilter] = useState(false)
  const [workspace, setWorkspace] = useState("")
  const [agent, setAgent] = useState("")
  const [priority, setPriority] = useState("")
  const [{ modal, generation }, setDialog] = useState<{
    modal?: Modal
    generation: number
  }>({ generation: 0 })
  const setModal = useCallback(
    (modal: Modal) =>
      setDialog((prev) => ({ modal, generation: prev.generation + 1 })),
    [],
  )
  const [drag, setDrag] = useState("")
  const [over, setOver] = useState("")
  function endDrag() {
    setDrag("")
    setOver("")
  }
  const show = useCallback(
    (target: CreateDraft | string) =>
      setModal(
        typeof target === "string"
          ? { mode: "detail", id: target }
          : { mode: "create", draft: target },
      ),
    [setModal],
  )
  useEffect(() => onReady?.(show), [show, onReady])
  const close = () =>
    setDialog((prev) =>
      prev.generation === generation ? { generation } : prev,
    )
  const tasks = live.data ?? []
  const selected = tasks.find((item) => item.id === modal?.id)
  const count = [workspace, priority, agent].filter(Boolean).length
  const filtered = tasks.filter(
    (row) =>
      (owner === "all" || row.assigneeKind === owner) &&
      (!workspace || row.workspaceId === workspace) &&
      (!agent || row.agentProfileId === agent) &&
      (!priority || row.priority === priority),
  )
  const completed = filtered.filter((row) => lane(row.status) === "done").length
  const rows = filtered
    .filter(
      (row) =>
        tab === "all" ||
        (tab === "completed") === (lane(row.status) === "done"),
    )
    .sort((a, b) => {
      if (sort === "priority" && a.priority !== b.priority)
        return ranks[a.priority] - ranks[b.priority]
      const key = sort === "updated" ? "updatedAt" : "createdAt"
      return Date.parse(b[key]) - Date.parse(a[key])
    })
  const columns = [
    ["backlog", t("TODO", "待办"), CircleDashed],
    ["running", t("IN PROGRESS", "执行中"), LoaderCircle],
    ["review", t("IN REVIEW", "待审阅"), Eye],
    ["done", t("DONE", "已完成"), Check],
  ] as const
  function move({ id, assigneeKind }: WorkTodo, status: WorkTodoStatus) {
    return status === "running" && assigneeKind === "agent"
      ? mutate(id, "todos.start", { id })
      : mutate(id, "todos.update", { id, patch: { status } })
  }
  async function act(item: WorkTodo, action: TaskAction) {
    const { id } = item
    if (action === "thread") {
      close()
      await openThread(
        ctx,
        item.threadId
          ? item
          : { channelId: item.sourceChannelId, threadId: item.sourceThreadId },
      )
      return
    }
    if (action === "delete" && modal?.mode === "delete") {
      if (await mutate(id, "todos.delete", { id })) close()
    } else if (action === "run" || action === "done") {
      if (await move(item, action === "run" ? "running" : "done")) close()
    } else setModal({ mode: action, id })
  }
  const list = mode === "list"
  function card(item: WorkTodo) {
    return (
      <TaskCard
        key={item.id}
        item={item}
        view={view}
        list={list}
        act={(action) => void act(item, action)}
        onDrag={() => setDrag(item.id)}
        onDragEnd={endDrag}
      />
    )
  }
  const add = (
    <Button size="sm" variant="ink" onClick={() => show({})}>
      <Plus size={14} />
      {t("New task", "新建任务")}
    </Button>
  )
  const sortLabel = t("Sort by", "排序")
  return (
    <div
      className="htd-page"
      aria-busy={live.status === "loading" || live.status === "refreshing"}
    >
      <div className="htd-tools">
        <div className="htd-owners">
          <SegmentedControl
            ariaLabel={t("Owner", "负责人")}
            value={owner}
            onChange={(value) => {
              setOwner(value)
              if (value !== "agent") setAgent("")
            }}
            options={[
              { value: "all", label: t("All", "全部") },
              { value: "human", label: t("Mine", "我的") },
              { value: "agent", label: t("Agents", "智能体") },
              { value: "unassigned", label: t("Unassigned", "未分配") },
            ]}
          />
        </div>
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={filter}
          onClick={() => setFilter(!filter)}
        >
          <ListFilter size={14} />
          {t("Filter", "筛选")}
          {count > 0 && <span className="htd-count">{count}</span>}
        </Button>
        <span>{sortLabel}</span>
        <Select
          ariaLabel={sortLabel}
          size="sm"
          variant="ghost"
          value={sort}
          onChange={setSort}
          options={[
            { value: "priority", label: t("Priority", "优先级") },
            { value: "newest", label: t("Newest", "最新创建") },
            { value: "updated", label: t("Updated", "最近更新") },
          ]}
        />
        <SegmentedControl
          ariaLabel={t("View", "视图")}
          value={mode}
          onChange={setMode}
          options={[
            { value: "board", label: t("Board", "看板") },
            { value: "list", label: t("List", "列表") },
          ]}
        />
      </div>
      {filter && (
        <div className="htd-tools">
          <Select
            ariaLabel={t("Workspace", "工作区")}
            size="sm"
            value={workspace}
            onChange={(id) => {
              setWorkspace(id)
              setAgent("")
            }}
            options={[
              { value: "", label: t("All workspaces", "所有工作区") },
              ...snapshot.workspaces.filter(isProjectWorkspace).map((w) => ({
                value: w.id,
                label: w.name,
              })),
            ]}
          />
          <Select
            ariaLabel={t("Priority", "优先级")}
            size="sm"
            value={priority}
            onChange={setPriority}
            options={[
              { value: "", label: t("All priorities", "所有优先级") },
              { value: "high", label: t("High", "高") },
              { value: "normal", label: t("Normal", "普通") },
              { value: "low", label: t("Low", "低") },
            ]}
          />
          <Select
            ariaLabel={t("Agent", "智能体")}
            size="sm"
            value={agent}
            onChange={(id) => {
              setAgent(id)
              if (id) setOwner("all")
            }}
            options={[
              { value: "", label: t("All agents", "所有智能体") },
              ...snapshot.agents
                .filter(
                  (a) =>
                    (!workspace ||
                      !a.workspaceId ||
                      workspace === a.workspaceId) &&
                    (a.kind !== "engine" || !a.workspaceId),
                )
                .map((a) => ({
                  value: a.id,
                  label: a.name,
                  icon: ctx.ui.agentAvatar(a) as ReactNode,
                })),
            ]}
          />
        </div>
      )}
      <div className="htd-tabs">
        <SegmentedControl
          ariaLabel={t("Task status", "任务状态")}
          variant="minimal"
          value={tab}
          onChange={setTab}
          options={[
            {
              value: "all",
              label: t("All tasks", "全部任务"),
              count: filtered.length,
            },
            {
              value: "open",
              label: t("Open", "进行中"),
              count: filtered.length - completed,
            },
            {
              value: "completed",
              label: t("Completed", "已完成"),
              count: completed,
            },
          ]}
        />
        {add}
      </div>
      {(error || live.status === "failed") && (
        <p role="alert">{error || String(live.error)}</p>
      )}
      {live.data &&
        (list && !rows.length ? (
          <div className="htd-empty">
            <Kanban size={24} strokeWidth={1.5} />
            <strong>
              {tasks.length
                ? t("No matching tasks", "暂无匹配任务")
                : t("No tasks yet", "暂无任务")}
            </strong>
            <p>
              {tasks.length
                ? t("Try another tab or filter.", "请切换标签或调整筛选条件。")
                : t("Create your first task.", "创建第一个任务。")}
            </p>
            {add}
          </div>
        ) : list ? (
          <div className="htd-list">{rows.map(card)}</div>
        ) : (
          <div className="htd-board">
            {columns.map(([status, label, Icon]) => {
              const items = rows.filter((item) => lane(item.status) === status)
              return (
                <section
                  aria-label={label}
                  key={status}
                  className="htd-lane"
                  data-over={over === status}
                  onDragOver={(e) => {
                    if (drag) {
                      e.preventDefault()
                      setOver(status)
                    }
                  }}
                  onDragLeave={(e) => {
                    if (
                      !(e.relatedTarget instanceof Node) ||
                      !e.currentTarget.contains(e.relatedTarget)
                    )
                      setOver("")
                  }}
                  onDrop={(e) => {
                    e.preventDefault()
                    endDrag()
                    const item = tasks.find((task) => task.id === drag)
                    if (item && lane(item.status) !== status)
                      void move(item, status)
                  }}
                >
                  <header>
                    <Icon size={14} data-status={status} aria-hidden="true" />
                    <h3>{label}</h3>
                    <span className="htd-count">{items.length}</span>
                  </header>
                  {items.map(card)}
                  <button
                    type="button"
                    className="htd-add-card"
                    aria-label={t(
                      `Add task to ${label}`,
                      `在「${label}」中新建任务`,
                    )}
                    onClick={() => setModal({ mode: "create", status })}
                  >
                    <Plus size={15} />
                  </button>
                </section>
              )
            })}
          </div>
        ))}
      {(modal?.mode === "create" || (modal?.mode === "edit" && selected)) && (
        <Editor
          key={generation}
          ctx={ctx}
          snapshot={snapshot}
          initialStatus={modal.mode === "create" ? modal.status : undefined}
          draft={modal.mode === "create" ? modal.draft : undefined}
          workspace={workspace}
          item={selected}
          saved={live.refresh}
          close={close}
        />
      )}
      {selected && (modal?.mode === "detail" || modal?.mode === "delete") && (
        <TaskDialog
          key={selected.id}
          item={selected}
          view={view}
          deleting={modal.mode === "delete"}
          close={close}
          act={(action) => void act(selected, action)}
        />
      )}
    </div>
  )
}
