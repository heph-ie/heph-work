import type {
  HephClientContext,
  ReadonlyWorkbenchSnapshot,
} from "@heph/plugin-sdk/client"
import type {
  AutomationIsolation,
  WorkTodo,
  WorkTodoPriority,
} from "@heph/protocol"
import {
  Button,
  Dialog,
  Field,
  Input,
  isImeCompositionKey,
  Select,
  Textarea,
} from "@heph/ui"
import { useState } from "react"
import type { TaskProps } from "./TaskCard.js"
import { Badge, Metadata, translate } from "./view.js"

export function Editor({
  ctx,
  snapshot,
  workspace,
  item,
  close,
  saved,
}: {
  ctx: HephClientContext
  snapshot: ReadonlyWorkbenchSnapshot
  workspace: string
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
    const base = { agentProfileId, isolation, prompt: prompt.trim() }
    try {
      const patch = { ...base, title: name.trim(), priority }
      if (item) await ctx.rpc.call("todos.update", { id: item.id, patch })
      else
        await ctx.rpc.call("todos.create", {
          ...patch,
          workspaceId,
          status: "backlog",
        })
      saved()
      close()
    } catch (e) {
      setError(String(e))
      setBusy(false)
    }
  }
  const title = item ? t("Edit task", "编辑任务") : t("New task", "新建任务")
  const project = t("Workspace", "工作区")
  const agentLabel = t("Agent", "智能体")
  const mode = t("Isolation", "隔离方式")
  const choice = t("Priority", "优先级")
  return (
    <Dialog
      open
      size="lg"
      title={title}
      onClose={() => {
        if (!busy) close()
      }}
      closeLabel={t("Close", "关闭")}
      footer={
        <>
          <Button onClick={close} disabled={busy}>
            {t("Cancel", "取消")}
          </Button>
          <Button
            variant="ink"
            loading={busy}
            disabled={!valid}
            onClick={submit}
          >
            {item ? t("Save", "保存") : t("Create", "创建")}
          </Button>
        </>
      }
    >
      <div
        className="ht-editor"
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
        <Field label={t("Title", "标题")}>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="ht-title"
            placeholder={t("Task title", "任务标题")}
          />
        </Field>
        <Field label={t("Prompt", "提示词")}>
          <Textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </Field>
        <div className="ht-grid">
          <div>
            {project}
            <Select
              ariaLabel={project}
              disabled={!!item}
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
            {agentLabel}
            <Select
              ariaLabel={agentLabel}
              value={agentProfileId ?? ""}
              placeholder={t("Choose agent", "选择智能体")}
              options={agents.map((a) => ({ value: a.id, label: a.name }))}
              onChange={setAgent}
            />
          </div>
          <div>
            {choice}
            <Select<WorkTodoPriority>
              ariaLabel={choice}
              value={priority}
              options={[
                { value: "low", label: t("Low", "低") },
                { value: "normal", label: t("Normal", "普通") },
                { value: "high", label: t("High", "高") },
              ]}
              onChange={setPriority}
            />
          </div>
          <div>
            {mode}
            <Select<AutomationIsolation>
              ariaLabel={mode}
              value={isolation}
              options={[
                { value: "worktree", label: t("Worktree", "工作树") },
                { value: "shared", label: t("Shared", "共享") },
              ]}
              onChange={setIsolation}
            />
          </div>
        </div>
        {error && <p role="alert">{error}</p>}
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
        <div className="ht-footer">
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
      <div className="ht-detail">
        <Badge status={item.status} t={t} />
        <h2>{item.title}</h2>
        <Metadata snapshot={snapshot} item={item} />
        <p>{item.prompt}</p>
        {error && <p role="alert">{error}</p>}
      </div>
    </Dialog>
  )
}
