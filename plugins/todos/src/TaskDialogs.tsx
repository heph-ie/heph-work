import type {
  HephClientContext,
  ReadonlyWorkbenchSnapshot,
} from "@heph/plugin-sdk/client"
import { openThread } from "@heph/plugin-sdk/client"
import {
  executionAgentChoices,
  probeEngines,
} from "@heph/plugin-sdk/react-slot"
import type {
  AutomationIsolation,
  WorkTodo,
  WorkTodoNote,
  WorkTodoPriority,
  WorkTodoStatus,
} from "@heph/protocol"
import { isProjectWorkspace } from "@heph/protocol"
import {
  Button,
  ConfirmDialog,
  createTranslator,
  Dialog,
  Field,
  Input,
  isImeCompositionKey,
  Select,
  type SelectOption,
  Switch,
  Textarea,
  useAsyncResource,
  useKeyedMutation,
} from "@heph/ui"
import { Pencil, Plus } from "lucide-react"
import { useLayoutEffect, useRef, useState } from "react"
import { PriorityIcon, type TaskProps } from "./TaskCard.js"
import { Badge, type CreateDraft } from "./view.js"

import "./editor.css"

function assigneeValue(item?: WorkTodo) {
  return item?.assigneeKind === "agent"
    ? `agent:${item.agentProfileId ?? ""}`
    : (item?.assigneeKind ?? "unassigned")
}

function assignment(value: string) {
  if (value === "human" || value === "unassigned")
    return { assigneeKind: value, agentProfileId: null } as const
  return {
    assigneeKind: "agent",
    agentProfileId: value.slice("agent:".length),
  } as const
}

function useAssignees(
  ctx: HephClientContext,
  workspaceId: string,
  enabled = true,
) {
  const presets = useAsyncResource(() => probeEngines(ctx), {
    key: ctx,
    enabled,
  })
  return executionAgentChoices(ctx, workspaceId, presets.data)
}

function Assignee({
  snapshot,
  choices,
  value,
  disabled,
  onChange,
}: {
  snapshot: ReadonlyWorkbenchSnapshot
  choices: ReturnType<typeof useAssignees>
  value: string
  disabled: boolean
  onChange: (value: string) => void
}) {
  const t = createTranslator(snapshot.locale)
  const label = t("Assignee", "负责人")
  return (
    <div className="htd-assignee-field">
      {label}
      <Select
        variant="ghost"
        size="sm"
        align="right"
        ariaLabel={label}
        value={value}
        disabled={disabled}
        placeholder={t("Unavailable agent", "智能体不可用")}
        options={[
          { value: "human", label: t("Me", "我") },
          { value: "unassigned", label: t("Unassigned", "未分配") },
          ...(choices.options as SelectOption[]).map((option) => ({
            ...option,
            value: `agent:${option.value}`,
          })),
        ]}
        onChange={onChange}
      />
    </div>
  )
}

function priorityLabels(t: ReturnType<typeof createTranslator>) {
  return {
    low: t("Low priority", "低优先级"),
    normal: t("Normal priority", "普通优先级"),
    high: t("High priority", "高优先级"),
  }
}

export function Editor({
  ctx,
  snapshot,
  workspace,
  draft,
  initialStatus = "backlog",
  item,
  close,
  saved,
}: {
  ctx: HephClientContext
  snapshot: ReadonlyWorkbenchSnapshot
  workspace: string
  draft?: CreateDraft
  initialStatus?: WorkTodoStatus
  item?: WorkTodo
  close: () => void
  saved: () => void
}) {
  const t = createTranslator(snapshot.locale)
  const [name, setName] = useState(item?.title ?? draft?.title ?? "")
  const [prompt, setPrompt] = useState(item?.prompt ?? draft?.prompt ?? "")
  const projects = snapshot.workspaces.filter(isProjectWorkspace)
  const [workspaceId, setWorkspace] = useState(() => {
    const preferred =
      item?.workspaceId ||
      draft?.workspaceId ||
      workspace ||
      snapshot.activeWorkspaceId
    return (
      projects.find((project) => project.id === preferred)?.id ??
      projects[0]?.id ??
      ""
    )
  })
  const choices = useAssignees(ctx, workspaceId)
  const [assignee, setAssignee] = useState(assigneeValue(item))
  const { assigneeKind, agentProfileId } = assignment(assignee)
  const [origin, setOrigin] = useState(draft)
  const [isolation, setIsolation] = useState<AutomationIsolation>(
    item?.isolation ?? "worktree",
  )
  const [priority, setPriority] = useState<WorkTodoPriority>(
    item?.priority ?? "normal",
  )
  const titleInput = useRef<HTMLInputElement>(null)
  const [another, setAnother] = useState(false)
  const [status, setStatus] = useState(item?.status ?? initialStatus)
  const save = useKeyedMutation()
  const busy = save.isPending("save")
  const error = save.error === undefined ? "" : String(save.error)
  const valid = !!(
    name.trim() &&
    workspaceId &&
    (assigneeKind !== "agent" ||
      choices.agents.some((a) => a.id === agentProfileId))
  )
  async function submit() {
    if (!valid || busy) return
    const fields = {
      assigneeKind,
      isolation,
      prompt: prompt.trim(),
      title: name.trim(),
      priority,
    }
    const start =
      assigneeKind === "agent" &&
      status === "running" &&
      item?.status !== "running"
    const completed = await save
      .run("save", async () => {
        const patch = {
          ...fields,
          agentProfileId: agentProfileId
            ? await choices.resolve(agentProfileId)
            : item
              ? null
              : undefined,
        }
        const task = item
          ? await ctx.rpc.call<WorkTodo>("todos.update", {
              id: item.id,
              patch:
                start || status === item.status ? patch : { ...patch, status },
            })
          : await ctx.rpc.call<WorkTodo>("todos.create", {
              ...patch,
              workspaceId,
              sourceChannelId: origin?.sourceChannelId,
              sourceThreadId: origin?.sourceThreadId,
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
        return true
      })
      .catch(() => false)
    if (completed) {
      if (!another) close()
      else {
        setOrigin(undefined)
        setName("")
        setPrompt("")
        titleInput.current?.focus()
      }
    }
  }
  const title = item ? t("Edit task", "编辑任务") : t("Create task", "创建任务")
  const Icon = item ? Pencil : Plus
  const project = t("Project", "工作区")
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
  const priorities = priorityLabels(t)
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
      flush
      compactFooter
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
                "Add context, acceptance criteria, or agent instructions...",
                "补充背景、验收标准或给智能体的指令（可选）...",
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
          <Assignee
            snapshot={snapshot}
            choices={choices}
            value={assignee}
            disabled={busy}
            onChange={setAssignee}
          />
          <div>
            {project}
            <Select
              {...ghost}
              ariaLabel={project}
              disabled={busy || !!item || !projects.length}
              placeholder={t("Choose project", "选择工作区")}
              value={workspaceId}
              options={projects.map((w) => ({
                value: w.id,
                label: w.name,
              }))}
              onChange={(id) => {
                if (id === workspaceId) return
                setWorkspace(id)
                if (assigneeKind === "agent") setAssignee("unassigned")
                setOrigin(undefined)
              }}
            />
          </div>
          {assigneeKind === "agent" && (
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
          )}
        </div>
      </div>
    </Dialog>
  )
}

export function TaskDialog({
  item,
  view,
  act,
  deleting,
  close,
}: TaskProps & { deleting: boolean; close: () => void }) {
  const { ctx, t, snapshot, failure, mutate } = view
  const pending = view.isPending(item.id)
  const error = failure?.taskId === item.id ? failure.message : undefined
  const choices = useAssignees(ctx, item.workspaceId, !deleting)
  const active = item.assigneeKind === "agent" && item.status === "running"
  const common = { open: true, onClose: close, closeLabel: t("Close", "关闭") }
  const remove = t("Delete", "删除")
  if (deleting)
    return (
      <ConfirmDialog
        open
        tone="danger"
        title={t("Delete task?", "删除任务？")}
        description={
          <>
            {item.title}
            {error && <span role="alert">{error}</span>}
          </>
        }
        closeLabel={common.closeLabel}
        cancelLabel={t("Cancel", "取消")}
        confirmLabel={remove}
        pending={pending}
        onCancel={close}
        onConfirm={() => act("delete")}
      />
    )
  return (
    <Dialog
      {...common}
      size={560}
      title={t("Task details", "任务详情")}
      footer={
        <div className="htd-footer">
          <Button
            size="sm"
            variant="ghost"
            disabled={pending || active}
            onClick={() => act("delete")}
          >
            {remove}
          </Button>
          <Button
            size="sm"
            disabled={pending || active}
            onClick={() => act("edit")}
          >
            {t("Edit", "编辑")}
          </Button>
          {item.assigneeKind === "agent" && !active && (
            <Button
              size="sm"
              variant="ink"
              disabled={pending}
              onClick={() => act("run")}
            >
              {t("Run", "运行")}
            </Button>
          )}
          {item.status !== "done" && !active && (
            <Button size="sm" disabled={pending} onClick={() => act("done")}>
              {t("Mark done", "标记完成")}
            </Button>
          )}
        </div>
      }
    >
      <div className="htd-detail">
        <h2>{item.title}</h2>
        <div className="htd-facts">
          <Badge status={item.status} t={t} />
          <span>
            <PriorityIcon priority={item.priority} />
            {priorityLabels(t)[item.priority]}
          </span>
          <Assignee
            snapshot={snapshot}
            choices={choices}
            value={assigneeValue(item)}
            disabled={pending || active}
            onChange={(value) =>
              void mutate(item.id, "todos.update", async () => {
                const { assigneeKind, agentProfileId } = assignment(value)
                return {
                  id: item.id,
                  patch: {
                    assigneeKind,
                    agentProfileId: agentProfileId
                      ? await choices.resolve(agentProfileId)
                      : null,
                  },
                }
              })
            }
          />
        </div>
        <div className="htd-facts">
          <span>
            {snapshot.workspaces.find((w) => w.id === item.workspaceId)?.name ??
              item.workspaceId}
          </span>
          <span>
            {t("Created by", "创建者")}{" "}
            {item.createdByKind === "agent"
              ? (snapshot.agents.find((a) => a.id === item.createdByAgentId)
                  ?.name ?? t("Agent", "智能体"))
              : item.createdByKind === "automation"
                ? t("Automation", "自动化")
                : t("Me", "我")}
          </span>
          {item.sourceThreadId && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                close()
                void openThread(ctx, {
                  channelId: item.sourceChannelId,
                  threadId: item.sourceThreadId,
                })
              }}
            >
              {t("From thread", "来源会话")}
            </Button>
          )}
        </div>
        {item.prompt && <p>{item.prompt}</p>}
        {(item.threadId || item.worktreeId) && (
          <section className="htd-section">
            <div className="htd-facts">
              <h3>{t("Execution & delivery", "执行与交付")}</h3>
              {item.threadId && (
                <Button size="sm" onClick={() => act("thread")}>
                  {t("Open thread", "打开会话")}
                </Button>
              )}
              {!item.worktreeId &&
                item.sourceRef?.startsWith("Non-Git workspace.") && (
                  <span>{t("Shared · non-Git", "共享 · 非 Git")}</span>
                )}
            </div>
            {item.worktreeId && (
              <Delivery
                key={item.worktreeId}
                worktreeId={item.worktreeId}
                item={item}
                view={view}
                close={close}
              />
            )}
            {item.threadId && item.assigneeKind === "agent" && !active && (
              <Composer
                label={t("Request changes", "请求修改")}
                pending={pending}
                send={(body) =>
                  mutate(item.id, "todos.requestChanges", { id: item.id, body })
                }
              />
            )}
          </section>
        )}
        <Activity key={item.id} view={view} todoId={item.id} />
        {error && <p role="alert">{error}</p>}
      </div>
    </Dialog>
  )
}

function Composer({
  label,
  placeholder = label,
  submitLabel = label,
  pending,
  send,
}: {
  label: string
  placeholder?: string
  submitLabel?: string
  pending: boolean
  send: (body: string) => Promise<boolean | undefined>
}) {
  const [text, setText] = useState("")
  async function submit() {
    if (!pending && text.trim() && (await send(text.trim()))) setText("")
  }
  return (
    <div className="htd-composer">
      <Input
        size="sm"
        aria-label={label}
        placeholder={placeholder}
        value={text}
        readOnly={pending}
        onChange={(event) => setText(event.target.value)}
        onEnter={(event) => {
          event.preventDefault()
          void submit()
        }}
      />
      <Button
        size="sm"
        variant={text.trim() ? "ink" : undefined}
        disabled={pending || !text.trim()}
        onClick={submit}
      >
        {submitLabel}
      </Button>
    </div>
  )
}

function Activity({
  view,
  todoId,
}: Pick<TaskProps, "view"> & { todoId: string }) {
  const { t, ctx, snapshot, mutate } = view
  const pending = view.isPending(todoId)
  const notes = useAsyncResource(
    () => ctx.rpc.call<WorkTodoNote[]>("todos.listNotes", { todoId }),
    { key: todoId },
  )
  useLayoutEffect(
    () =>
      ctx.events.subscribe((event) => {
        if (
          event.type === "work_todo.changed" &&
          event.payload.entityId === todoId
        )
          void notes.refresh()
      }, notes.refresh),
    [ctx, notes.refresh, todoId],
  )
  return (
    <section className="htd-section">
      <h3>{t("Activity", "动态")}</h3>
      {notes.status === "failed" && <p role="alert">{String(notes.error)}</p>}
      {notes.data?.map((note) => (
        <div className="htd-note" key={note.id}>
          <div className="htd-facts">
            <strong>
              {note.authorKind === "human" ? t("Me", "我") : note.authorLabel}
            </strong>
            <time dateTime={note.createdAt}>
              {new Date(note.createdAt).toLocaleString(snapshot.locale, {
                dateStyle: "short",
                timeStyle: "short",
              })}
            </time>
          </div>
          <p>{note.body}</p>
        </div>
      ))}
      <Composer
        label={t("Add a note", "添加备注")}
        placeholder={t(
          "Add a progress note or review comment...",
          "写一条进展、想法或审阅意见...",
        )}
        submitLabel={t("Post", "发送")}
        pending={pending}
        send={async (body) => {
          const saved = await mutate(todoId, "todos.addNote", { todoId, body })
          if (saved) notes.refresh()
          return saved
        }}
      />
    </section>
  )
}

function summarize(diff: string) {
  let files = 0
  let additions = 0
  let deletions = 0
  let inHunk = false
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      files++
      inHunk = false
    } else if (line.startsWith("@@ ")) inHunk = true
    else if (inHunk && line.startsWith("+")) additions++
    else if (inHunk && line.startsWith("-")) deletions++
  }
  return { files, additions, deletions }
}

interface DiffSnapshot {
  diff: string
  sourceSha?: string | null
  targetBranch?: string
  targetSha?: string
}

function Delivery({
  item,
  view: { ctx, t, isPending },
  worktreeId,
  close,
}: Pick<TaskProps, "item" | "view"> & {
  worktreeId: string
  close: () => void
}) {
  const { data, error, refresh } = useAsyncResource(
    async () => {
      const status = await ctx.rpc.call<{
        path: string
        branch: string
        dirty: boolean
        isGit: boolean
        activeTurns: number
      }>("worktree.status", { worktreeId })
      if (!status.isGit) return null
      const response = await ctx.rpc.call<DiffSnapshot>("worktree.diff", {
        worktreePath: status.path,
      })
      const { diff, sourceSha, targetBranch, targetSha } = response
      return {
        ...status,
        ...summarize(diff),
        mergeParams: {
          worktreePath: status.path,
          expectedSourceSha: sourceSha,
          targetBranch,
          expectedTargetSha: targetSha,
        },
      }
    },
    // External Git edits may have no corresponding daemon event.
    { key: worktreeId, pollMs: 60_000 },
  )
  useLayoutEffect(
    () =>
      ctx.events.subscribe((event) => {
        if (
          (event.type === "turn.completed" &&
            event.payload.turn.threadId === item.threadId) ||
          ((event.type === "worktree.created" ||
            event.type === "worktree.updated" ||
            event.type === "worktree.removed") &&
            event.payload.worktree.id === worktreeId)
        )
          void refresh()
      }, refresh),
    [ctx, refresh, worktreeId, item.threadId],
  )
  // Refreshes may update availability, but cannot change an open confirmation.
  type Snapshot = NonNullable<typeof data>
  const [state, setState] = useState<
    | { kind: "idle" }
    | { kind: "confirming"; snapshot: Snapshot }
    | { kind: "merging"; snapshot: Snapshot }
    | { kind: "failed"; message: string }
  >({ kind: "idle" })
  const mutation = useKeyedMutation()
  const merging = state.kind === "merging"
  const confirming =
    state.kind === "confirming" || merging ? state.snapshot : undefined
  if (error !== undefined) return <p role="alert">{String(error)}</p>
  if (!data)
    return data === null ? (
      <span>{t("Worktree unavailable", "工作树不可用")}</span>
    ) : null
  const review = confirming ?? data
  const worktreePath = review.path
  const stale = t(
    "The repository changed. Review the refreshed diff before merging.",
    "仓库已变更。请重新查看刷新后的差异再合并。",
  )
  const blocked =
    isPending(item.id) ||
    merging ||
    !review.mergeParams.expectedSourceSha ||
    !review.mergeParams.expectedTargetSha ||
    !review.mergeParams.targetBranch ||
    data.path !== worktreePath ||
    data.dirty ||
    data.activeTurns > 0 ||
    (item.assigneeKind === "agent" && item.status === "running")
  async function merge() {
    if (blocked || !confirming) return
    setState({ kind: "merging", snapshot: confirming })
    try {
      const result = await mutation.run("merge", () =>
        ctx.rpc.call<{
          ok: boolean
          error?: string
          conflicts?: string[]
          staleReview?: boolean
          code?: string
          message?: string
        }>("worktree.merge", confirming.mergeParams),
      )
      if (!result) return
      if (!result.ok) {
        if (result.staleReview || result.code === "STALE_REVIEW") {
          setState({ kind: "failed", message: stale })
          return
        }
        const conflicts = result.conflicts?.join(", ")
        setState({
          kind: "failed",
          message: conflicts
            ? t(`Merge conflicts in ${conflicts}`, `合并冲突文件：${conflicts}`)
            : result.message || result.error || t("Merge failed", "合并失败"),
        })
      } else {
        setState({ kind: "idle" })
        ctx.toast.show({ tone: "done", title: t("Merged", "已合并") })
      }
    } catch (e) {
      setState({ kind: "failed", message: String(e) })
    } finally {
      refresh()
    }
  }
  return (
    <>
      <div className="htd-facts">
        <span className="htd-stats">
          +{review.additions} / -{review.deletions} ·{" "}
          {t(
            `${review.files} ${review.files === 1 ? "file" : "files"}`,
            `${review.files} 个文件`,
          )}
        </span>
        <Button
          size="sm"
          disabled={merging}
          onClick={() => {
            close()
            ctx.inspector.openTab("diff", {
              workspaceId: item.workspaceId,
              channelId: item.channelId,
              threadId: item.threadId,
              worktreePath,
            })
          }}
        >
          {t("View Diff", "查看差异")}
        </Button>
        {confirming ? (
          <>
            <span>
              {t(
                `Merge ${review.branch} into ${review.mergeParams.targetBranch ?? "the current project branch"}?`,
                `将 ${review.branch} 合入${review.mergeParams.targetBranch ?? "项目当前分支"}？`,
              )}
            </span>
            <Button
              size="sm"
              variant="ghost"
              disabled={merging}
              onClick={() => setState({ kind: "idle" })}
            >
              {t("Cancel", "取消")}
            </Button>
            <Button
              size="sm"
              variant="ink"
              disabled={blocked}
              loading={merging}
              onClick={merge}
            >
              {t("Confirm merge", "确认合并")}
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            disabled={blocked}
            onClick={() => {
              setState({ kind: "confirming", snapshot: data })
            }}
          >
            {t("Merge", "合并")}
          </Button>
        )}
        {data.dirty && (
          <span>
            {t("Commit changes before merging.", "请先提交更改再合并。")}
          </span>
        )}
      </div>
      {state.kind === "failed" && <p role="alert">{state.message}</p>}
    </>
  )
}
