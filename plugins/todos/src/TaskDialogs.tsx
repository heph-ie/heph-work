import type {
  HephClientContext,
  ReadonlyWorkbenchSnapshot,
} from "@heph/plugin-sdk/client"
import type {
  AutomationIsolation,
  WorkTodo,
  WorkTodoPriority,
  WorkTodoStatus,
} from "@heph/protocol"
import {
  Button,
  Dialog,
  Field,
  Input,
  isImeCompositionKey,
  Select,
  Switch,
  Textarea,
} from "@heph/ui"
import { Pencil, Plus } from "lucide-react"
import { useRef, useState } from "react"
import { PriorityIcon, type TaskProps } from "./TaskCard.js"
import { Badge, Metadata, translate } from "./view.js"

import "./editor.css"

export function Editor({
  ctx,
  snapshot,
  workspace,
  initialStatus = "backlog",
  item,
  close,
  saved,
}: {
  ctx: HephClientContext
  snapshot: ReadonlyWorkbenchSnapshot
  workspace: string
  initialStatus?: WorkTodoStatus
  item?: WorkTodo
  close: () => void
  saved: () => void
}) {
  const t = translate(snapshot)
  const [name, setName] = useState(item?.title ?? "")
  const [prompt, setPrompt] = useState(item?.prompt ?? "")
  const [workspaceId, setWorkspace] = useState(
    item?.workspaceId ||
      workspace ||
      snapshot.activeWorkspaceId ||
      snapshot.workspaces[0]?.id ||
      "",
  )
  const agents = snapshot.agents.filter(
    (a) => a.workspaceId === workspaceId && !a.archivedAt,
  )
  const [agent, setAgent] = useState(item?.agentProfileId)
  const agentProfileId = agent ?? agents[0]?.id
  const [isolation, setIsolation] = useState<AutomationIsolation>(
    item?.isolation ?? "worktree",
  )
  const [priority, setPriority] = useState<WorkTodoPriority>(
    item?.priority ?? "normal",
  )
  const titleInput = useRef<HTMLInputElement>(null)
  const [another, setAnother] = useState(false)
  const [status, setStatus] = useState(item?.status ?? initialStatus)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const valid = !!(
    name.trim() &&
    prompt.trim() &&
    agents.some((a) => a.id === agentProfileId)
  )
  async function submit() {
    if (!valid || busy) return
    setBusy(true)
    setError("")
    const patch = {
      agentProfileId,
      isolation,
      prompt: prompt.trim(),
      title: name.trim(),
      priority,
    }
    const start = status === "running" && item?.status !== "running"
    try {
      const task = item
        ? await ctx.rpc.call<WorkTodo>("todos.update", {
            id: item.id,
            patch:
              start || status === item.status ? patch : { ...patch, status },
          })
        : await ctx.rpc.call<WorkTodo>("todos.create", {
            ...patch,
            workspaceId,
            status: start ? "backlog" : status,
          })
      if (start) {
        // Creation already committed. A failed launch must not invite duplicate submissions.
        try {
          const result = await ctx.rpc.call<WorkTodo>("todos.start", {
            id: task.id,
          })
          if (result.status === "failed")
            throw new Error(t("Task failed to start", "任务启动失败"))
        } catch (e) {
          ctx.toast.show({ tone: "fail", title: String(e) })
        }
      }
      saved()
      if (!another) close()
      else {
        setName("")
        setPrompt("")
        titleInput.current?.focus()
      }
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  const title = item ? t("Edit task", "编辑任务") : t("Create task", "创建任务")
  const Icon = item ? Pencil : Plus
  const project = t("Project", "工作区")
  const agentLabel = t("Agent", "智能体")
  const mode = t("Worktree", "工作树")
  const choice = t("Priority", "优先级")
  const state = t("Status", "状态")
  const repeat = t("Create another", "继续创建")
  const columns = {
    backlog: t("Todo", "待办"),
    running: t("In Progress", "执行中"),
    review: t("In Review", "待审阅"),
    done: t("Done", "已完成"),
  }
  const column =
    status === "failed"
      ? columns.review
      : status === "cancelled"
        ? columns.done
        : columns[status]
  const priorities = {
    low: t("Low priority", "低优先级"),
    normal: t("Normal priority", "普通优先级"),
    high: t("High priority", "高优先级"),
  }
  const ghost = {
    variant: "ghost",
    size: "sm",
    align: "right",
    disabled: busy,
  } as const
  return (
    <Dialog
      open
      size="lg"
      title={
        <span className="htd-editor-heading">
          <span className="htd-editor-icon">
            <Icon size={16} aria-hidden />
          </span>
          <span>
            {title}
            <small>
              {t(`Goes to the ${column} column`, `将添加到「${column}」列`)}
            </small>
          </span>
        </span>
      }
      onClose={() => {
        if (!busy) close()
      }}
      closeLabel={t("Close", "关闭")}
      footer={
        <div className="htd-editor-footer">
          {!item && (
            <span>
              <Switch
                size="sm"
                ariaLabel={repeat}
                checked={another}
                onChange={setAnother}
                disabled={busy}
              />
              {repeat}
            </span>
          )}
          <span>
            <Button variant="ghost" onClick={close} disabled={busy}>
              {t("Cancel", "取消")}
            </Button>
            <Button
              variant="ink"
              loading={busy}
              disabled={!valid}
              onClick={submit}
            >
              {item ? t("Save", "保存") : title}
              <kbd aria-hidden>⌘↵</kbd>
            </Button>
          </span>
        </div>
      }
    >
      <div
        className="htd-editor"
        onKeyDownCapture={(event) => {
          if (isImeCompositionKey(event)) {
            event.stopPropagation()
            return
          }
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            void submit()
          }
        }}
      >
        <div className="htd-editor-main">
          <Field label={t("Title", "标题")}>
            <Input
              autoFocus
              ref={titleInput}
              readOnly={busy}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("What needs to happen?", "需要完成什么？")}
            />
          </Field>
          <Field label={t("Description", "描述")}>
            <Textarea
              readOnly={busy}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={t(
                "Add details, steps or links...",
                "补充任务细节、步骤或上下文...",
              )}
            />
          </Field>
          {error && <p role="alert">{error}</p>}
        </div>
        <div className="htd-editor-rail">
          <div>
            {state}
            <Select<WorkTodoStatus>
              {...ghost}
              ariaLabel={state}
              value={status}
              placeholder={
                status === "failed"
                  ? t("Failed", "失败")
                  : t("Cancelled", "已取消")
              }
              options={(["backlog", "running", "review", "done"] as const).map(
                (value) => ({ value, label: columns[value] }),
              )}
              onChange={setStatus}
            />
          </div>
          <div>
            {choice}
            <Select<WorkTodoPriority>
              {...ghost}
              ariaLabel={choice}
              value={priority}
              options={(["low", "normal", "high"] as const).map((value) => ({
                value,
                label: priorities[value],
                icon: <PriorityIcon priority={value} />,
              }))}
              onChange={setPriority}
            />
          </div>
          <div>
            {agentLabel}
            <Select
              {...ghost}
              ariaLabel={agentLabel}
              value={agentProfileId ?? ""}
              disabled={busy || !agents.length}
              placeholder={
                agents.length
                  ? t("Choose agent", "选择智能体")
                  : t("No agents", "暂无智能体")
              }
              options={agents.map((a) => ({ value: a.id, label: a.name }))}
              onChange={setAgent}
            />
          </div>
          <div>
            {project}
            <Select
              {...ghost}
              ariaLabel={project}
              disabled={busy || !!item || !snapshot.workspaces.length}
              placeholder={t("Choose project", "选择工作区")}
              value={workspaceId}
              options={snapshot.workspaces.map((w) => ({
                value: w.id,
                label: w.name,
              }))}
              onChange={(id) => {
                setWorkspace(id)
                setAgent(undefined)
              }}
            />
          </div>
          <div>
            {mode}
            <span>
              {isolation === "worktree"
                ? t("Isolated", "隔离")
                : t("Shared", "共享")}
              <Switch
                size="sm"
                ariaLabel={mode}
                checked={isolation === "worktree"}
                disabled={busy}
                onChange={(isolated) =>
                  setIsolation(isolated ? "worktree" : "shared")
                }
              />
            </span>
          </div>
        </div>
      </div>
    </Dialog>
  )
}

export function TaskDialog({
  item,
  view: { pending, t, snapshot, error },
  act,
  deleting,
  close,
}: TaskProps & { deleting: boolean; close: () => void }) {
  const common = { open: true, onClose: close, closeLabel: t("Close", "关闭") }
  const remove = t("Delete", "删除")
  if (deleting)
    return (
      <Dialog
        {...common}
        size="sm"
        title={t("Delete task?", "删除任务？")}
        footer={
          <>
            <Button onClick={close}>{t("Cancel", "取消")}</Button>
            <Button
              variant="destructive"
              disabled={pending}
              onClick={() => act("delete")}
            >
              {remove}
            </Button>
          </>
        }
      >
        {item.title}
        {error && <p role="alert">{error}</p>}
      </Dialog>
    )
  return (
    <Dialog
      {...common}
      title={t("Task details", "任务详情")}
      footer={
        <div className="htd-footer">
          <Button
            size="sm"
            variant="ghost"
            disabled={pending}
            onClick={() => act("delete")}
          >
            {remove}
          </Button>
          <Button size="sm" onClick={() => act("edit")}>
            {t("Edit", "编辑")}
          </Button>
          {item.channelId && item.threadId && (
            <Button size="sm" onClick={() => act("thread")}>
              {t("Open thread", "打开会话")}
            </Button>
          )}
          {item.status !== "running" && (
            <Button
              size="sm"
              variant="ink"
              disabled={pending}
              onClick={() => act("run")}
            >
              {t("Run", "运行")}
            </Button>
          )}
          {item.status !== "done" && item.status !== "running" && (
            <Button size="sm" disabled={pending} onClick={() => act("done")}>
              {t("Mark done", "标记完成")}
            </Button>
          )}
        </div>
      }
    >
      <div className="htd-detail">
        <Badge status={item.status} t={t} />
        <h2>{item.title}</h2>
        <Metadata snapshot={snapshot} item={item} />
        <p>{item.prompt}</p>
        {error && <p role="alert">{error}</p>}
      </div>
    </Dialog>
  )
}
