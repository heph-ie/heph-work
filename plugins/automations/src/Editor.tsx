import type {
  HephClientContext,
  ReadonlyWorkbenchSnapshot,
} from "@heph/plugin-sdk/client"
import type {
  Automation,
  AutomationIsolation,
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
import { type Translate, translate } from "./view.js"

function presets(t: Translate) {
  return [
    { value: "", label: t("Manual", "手动") },
    { value: "0 * * * *", label: t("Hourly", "每小时") },
    { value: "0 9 * * *", label: t("Daily 9:00", "每天 9:00") },
    { value: "0 9 * * 1-5", label: t("Weekdays 9:00", "工作日 9:00") },
    { value: "custom", label: t("Custom Cron", "自定义 Cron") },
  ]
}

export function scheduleLabel(item: Automation, t: Translate) {
  const expr = item.scheduleKind === "manual" ? "" : item.cronExpr
  return presets(t).find((p) => p.value === expr)?.label ?? expr
}

export function Editor({
  ctx,
  snapshot,
  workspace,
  task = false,
  item,
  close,
  saved,
}: {
  ctx: HephClientContext
  snapshot: ReadonlyWorkbenchSnapshot
  workspace: string
  task?: boolean
  item?: Automation
  close: () => void
  saved: () => void
}) {
  const t = translate(snapshot)
  const [name, setName] = useState(item?.name ?? "")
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
  const [priority, setPriority] = useState<WorkTodoPriority>("normal")
  const options = presets(t)
  const [custom, setCustom] = useState(item?.cronExpr ?? "")
  const [preset, setPreset] = useState(
    item?.scheduleKind === "cron"
      ? (options.find((p) => p.value === item.cronExpr)?.value ?? "custom")
      : "",
  )
  const [zone, setZone] = useState(item?.timezone ?? "")
  const [precheck, setPrecheck] = useState(item?.precheckCmd ?? "")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const cronExpr = preset === "custom" ? custom.trim() : preset
  const valid = !!(
    name.trim() &&
    prompt.trim() &&
    agents.some((a) => a.id === agentProfileId) &&
    (!preset || cronExpr)
  )
  async function submit() {
    if (!valid || busy) return
    setBusy(true)
    setError("")
    const base = { agentProfileId, isolation, prompt: prompt.trim() }
    try {
      if (task) {
        await ctx.rpc.call("todos.create", {
          ...base,
          title: name.trim(),
          workspaceId,
          priority,
          status: "backlog",
        })
      } else {
        const empty = item ? null : undefined
        const patch = {
          ...base,
          name: name.trim(),
          scheduleKind: preset ? "cron" : "manual",
          cronExpr: cronExpr || empty,
          timezone: (preset && zone.trim()) || empty,
          precheckCmd: precheck.trim() || empty,
        }
        if (item)
          await ctx.rpc.call("automations.update", { id: item.id, patch })
        else
          await ctx.rpc.call("automations.create", {
            ...patch,
            workspaceId,
            enabled: true,
          })
      }
      saved()
      close()
    } catch (e) {
      setError(String(e))
      setBusy(false)
    }
  }
  const title = task
    ? t("New task", "新建任务")
    : item
      ? t("Edit automation", "编辑自动化")
      : t("New automation", "新建自动化")
  const project = t("Workspace", "工作区")
  const agentLabel = t("Agent", "智能体")
  const mode = t("Isolation", "隔离方式")
  const choice = task ? t("Priority", "优先级") : t("Schedule", "计划")
  return (
    <Dialog
      open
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
        className="ha-editor"
        onKeyDownCapture={(event) => {
          if (isImeCompositionKey(event)) event.stopPropagation()
        }}
      >
        <Field label={task ? t("Title", "标题") : t("Name", "名称")}>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            onEnter={submit}
          />
        </Field>
        <Field label={t("Prompt", "提示词")}>
          <Textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </Field>
        <div className="ha-grid">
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
          <div>
            {choice}
            {task ? (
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
            ) : (
              <Select
                ariaLabel={choice}
                value={preset}
                options={options}
                onChange={setPreset}
              />
            )}
          </div>
        </div>
        {!task && (
          <>
            {preset === "custom" && (
              <Field label={t("Cron expression", "Cron 表达式")}>
                <Input
                  placeholder="0 9 * * 1-5"
                  value={custom}
                  onChange={(e) => setCustom(e.target.value)}
                />
              </Field>
            )}
            {preset && (
              <Field label={t("Time zone", "时区")}>
                <Input
                  placeholder={t("Daemon default", "守护进程默认时区")}
                  value={zone}
                  onChange={(e) => setZone(e.target.value)}
                />
              </Field>
            )}
            <Field label={t("Precheck command", "预检命令")}>
              <Input
                value={precheck}
                placeholder={t(
                  "Optional · Scheduled runs only",
                  "可选 · 仅定时运行时执行",
                )}
                onChange={(e) => setPrecheck(e.target.value)}
              />
            </Field>
          </>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </Dialog>
  )
}
