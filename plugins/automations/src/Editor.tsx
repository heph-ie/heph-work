import type {
  HephClientContext,
  ReadonlyWorkbenchSnapshot,
} from "@heph/plugin-sdk/client"
import {
  executionAgentChoices,
  probeEngines,
} from "@heph/plugin-sdk/react-slot"
import {
  type Automation,
  type AutomationIsolation,
  isProjectWorkspace,
  projectAcpOptions,
} from "@heph/protocol"
import {
  Button,
  createTranslator,
  Dialog,
  DropdownMenu,
  Field,
  Input,
  isImeCompositionKey,
  SegmentedControl,
  Select,
  type SelectOption,
  Switch,
  Textarea,
  useAsyncResource,
  useKeyedMutation,
} from "@heph/ui"
import { ChevronDown, ChevronRight, LayoutGrid } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { type AutomationTemplate, templates } from "./templates.js"
import type { Translate } from "./view.js"
import "./editor.css"

type Action = Automation["action"]
type Preview = { valid: boolean; nextRunAt?: string | null; error?: string }
const weekdays = "0 9 * * 1-5"

function presets(t: Translate) {
  return [
    { value: "0 * * * *", label: t("Hourly", "每小时") },
    { value: "0 9 * * *", label: t("Daily 9:00", "每天 9:00") },
    { value: weekdays, label: t("Weekdays 9:00", "工作日 9:00") },
  ]
}

export function scheduleLabel(item: Automation, t: Translate) {
  if (item.scheduleKind === "manual") return t("Manual", "手动")
  return (
    presets(t).find((p) => p.value === item.cronExpr)?.label ??
    templates(t).find((p) => p.cronExpr === item.cronExpr)?.schedule ??
    item.cronExpr
  )
}

function usePreview(
  ctx: HephClientContext,
  cronExpr: string | undefined,
  timezone: string,
) {
  const load = useCallback(
    () =>
      ctx.rpc.call<Preview>("automations.previewNextRun", {
        cronExpr,
        ...(timezone && { timezone }),
      }),
    [ctx, cronExpr, timezone],
  )
  const [debounced, setDebounced] = useState<typeof load>()
  useEffect(() => {
    if (cronExpr === undefined) return
    const timer = setTimeout(() => setDebounced(() => load), 180)
    return () => clearTimeout(timer)
  }, [load, cronExpr])
  const preview = useAsyncResource(load, {
    key: load,
    enabled: debounced === load,
  })
  return preview.status === "failed"
    ? { valid: false, error: String(preview.error) }
    : preview.data
}

function nextLabel(iso: string, timezone: string, t: Translate) {
  const timeZone = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone
  const date = new Date(iso)
  const locale = t("en", "zh-CN")
  const day = date.toLocaleDateString(locale, {
    timeZone,
    month: "short",
    day: "numeric",
    weekday: "short",
  })
  const time = date.toLocaleTimeString(locale, {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
  return [day, time, "·", timeZone].join(" ")
}

function OptionPicker({
  label,
  value,
  choices,
  onChange,
  t,
  loading,
}: {
  label: string
  value: string
  choices: { value: string; label: string }[]
  onChange: (value: string) => void
  t: Translate
  loading: boolean
}) {
  const options = [
    { value: "", label: t("Provider default", "提供商默认") },
    ...choices,
  ]
  if (value && !choices.some((choice) => choice.value === value)) {
    options.push({
      value,
      label: loading
        ? value
        : t(`${value} (unavailable)`, `${value}（不可用）`),
    })
  }
  return (
    <div className="ha-option">
      {label}
      <Select
        size="sm"
        variant="subtle"
        ariaLabel={label}
        value={value}
        disabled={!value && !choices.length}
        options={options}
        onChange={onChange}
      />
    </div>
  )
}

export function Editor({
  ctx,
  snapshot,
  workspace,
  item,
  template,
  close,
  saved,
}: {
  ctx: HephClientContext
  snapshot: ReadonlyWorkbenchSnapshot
  workspace: string
  item?: Automation
  template?: AutomationTemplate
  close: () => void
  saved: () => void
}) {
  const t = createTranslator(snapshot.locale)
  const [name, setName] = useState(item?.name ?? template?.name ?? "")
  const [prompt, setPrompt] = useState(item?.prompt ?? template?.prompt ?? "")
  const projects = snapshot.workspaces.filter(isProjectWorkspace)
  const [workspaceId, setWorkspace] = useState(() => {
    const preferred =
      item?.workspaceId || workspace || snapshot.activeWorkspaceId
    return (
      projects.find((project) => project.id === preferred)?.id ??
      projects[0]?.id ??
      ""
    )
  })
  const engines = useAsyncResource(() => probeEngines(ctx), { key: ctx })
  const choices = executionAgentChoices(ctx, workspaceId, engines.data)
  const { agents } = choices
  const [agent, setAgent] = useState(item?.agentProfileId)
  // Avoid probing the first role and silently replacing it when CLIs load.
  const discovering = engines.status === "idle" || engines.status === "loading"
  const agentProfileId = agent ?? (discovering ? undefined : agents[0]?.id)
  const [isolation, setIsolation] = useState<AutomationIsolation>(
    item?.isolation ?? "worktree",
  )
  const [action, setAction] = useState<Action>(item?.action ?? "run_thread")
  const [model, setModel] = useState(item?.model ?? "")
  const [config, setConfig] = useState(item?.configOptions ?? {})
  function changeModel(next: string) {
    setModel(next)
    setConfig({})
  }
  function changeAgent(next?: string) {
    setAgent(next)
    changeModel("")
  }
  const providerId = agents.find((a) => a.id === agentProfileId)?.providerId
  const cwd = snapshot.workspaces.find((w) => w.id === workspaceId)?.rootPath
  const runThread = action === "run_thread"
  const probe = useAsyncResource(
    async () =>
      projectAcpOptions(
        await ctx.rpc.call("acp.describeOptions", {
          providerId,
          cwd,
          modelId: model || undefined,
        }),
      ),
    {
      key: JSON.stringify([providerId, cwd, model]),
      enabled: runThread && !!providerId && !!cwd,
    },
  )
  const reasoning = probe.data?.configOptions ?? []
  const optionIds = new Set([
    ...reasoning.map((o) => o.id),
    ...Object.keys(config),
  ])
  const capabilities = useAsyncResource(
    () =>
      ctx.rpc.call<{ canEnqueueTodo: boolean }>("automations.capabilities", {}),
    { key: ctx },
  )
  const canEnqueue = capabilities.data?.canEnqueueTodo
  const [trigger, setTrigger] = useState<Automation["scheduleKind"]>(
    item?.scheduleKind ?? "cron",
  )
  const scheduled = trigger === "cron"
  const options = presets(t)
  const [cron, setCron] = useState(
    item?.cronExpr ?? template?.cronExpr ?? weekdays,
  )
  const isCustom = (expr: string) => !options.some((p) => p.value === expr)
  const [custom, setCustom] = useState(isCustom(cron))
  const [advanced, setAdvanced] = useState(false)
  const [zone, setZone] = useState(item?.timezone ?? "")
  const [precheck, setPrecheck] = useState(item?.precheckCmd ?? "")
  const { run, isPending, error } = useKeyedMutation()
  const busy = isPending("save")
  const preview = usePreview(
    ctx,
    scheduled ? cron.trim() : undefined,
    zone.trim(),
  )
  const valid = !!(
    name.trim() &&
    prompt.trim() &&
    agents.some((a) => a.id === agentProfileId) &&
    (!scheduled || (cron.trim() && preview?.valid))
  )

  async function submit() {
    if (!valid || busy || !agentProfileId) return
    const empty = item ? null : undefined
    const fields = {
      model: (runThread && model) || empty,
      configOptions: runThread && Object.keys(config).length ? config : empty,
      isolation,
      prompt: prompt.trim(),
      name: name.trim(),
      ...(canEnqueue && { action }),
      scheduleKind: trigger,
      cronExpr: scheduled ? cron.trim() : empty,
      timezone: (scheduled && zone.trim()) || empty,
      precheckCmd: precheck.trim() || empty,
    }
    const changed = await run("save", async () => {
      const patch = {
        ...fields,
        agentProfileId: await choices.resolve(agentProfileId),
      }
      if (item) await ctx.rpc.call("automations.update", { id: item.id, patch })
      else
        await ctx.rpc.call("automations.create", {
          ...patch,
          workspaceId,
          enabled: true,
        })
      return true
    }).catch(() => false)
    if (changed) {
      saved()
      close()
    }
  }

  const isolated = t("Isolated worktree", "隔离工作树")
  const actionLabel = t("Action", "操作")
  const triggerLabel = t("Trigger", "触发方式")
  const templateLabel = t("Templates", "模板")
  return (
    <Dialog
      open
      size="xl"
      flush
      title={
        item
          ? t("Edit automation", "编辑自动化")
          : t("New automation", "新建自动化")
      }
      onClose={() => {
        if (!busy) close()
      }}
      closeLabel={t("Close", "关闭")}
      footer={
        <>
          {error !== undefined && (
            <p className="ha-save-error" role="alert">
              {String(error)}
            </p>
          )}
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
          if (isImeCompositionKey(event)) {
            event.stopPropagation()
            return
          }
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault()
            if (!event.repeat) void submit()
          }
        }}
      >
        <div className="ha-author">
          <div className="ha-title-strip">
            <Input
              aria-label={t("Name", "名称")}
              placeholder={t("Automation name…", "自动化名称…")}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <DropdownMenu
              align="right"
              triggerClassName="ha-template-picker"
              ariaLabel={templateLabel}
              trigger={
                <>
                  <LayoutGrid size={13} aria-hidden />
                  {templateLabel}
                  <ChevronDown size={12} aria-hidden />
                </>
              }
              items={templates(t).map(({ icon: Icon, ...choice }) => ({
                id: choice.cronExpr,
                label: choice.name,
                icon: <Icon size={15} aria-hidden />,
                onSelect: () => {
                  setName(choice.name)
                  setPrompt(choice.prompt)
                  setTrigger("cron")
                  setCron(choice.cronExpr)
                  setCustom(isCustom(choice.cronExpr))
                },
              }))}
            />
          </div>
          <div className="ha-composer">
            <Textarea
              aria-label={t("Prompt", "提示词")}
              value={prompt}
              placeholder={t(
                "What should the agent do?",
                "希望智能体完成什么任务？",
              )}
              onChange={(event) => setPrompt(event.target.value)}
            />
            <div className="ha-tray">
              <Select
                ariaLabel={t("Agent", "智能体")}
                size="sm"
                variant="subtle"
                value={agentProfileId ?? ""}
                placeholder={t("Choose agent", "选择智能体")}
                options={choices.options as SelectOption[]}
                onChange={changeAgent}
              />
              <span>{t("⌘↵ to save", "⌘↵ 保存")}</span>
            </div>
          </div>
        </div>
        <aside className="ha-settings">
          <section>
            <h3>{t("Target", "目标")}</h3>
            <Select
              size="sm"
              ariaLabel={t("Workspace", "工作区")}
              disabled={!!item}
              placeholder={t("Choose workspace", "选择工作区")}
              value={workspaceId}
              options={projects.map((w) => ({
                value: w.id,
                label: w.name,
              }))}
              onChange={(id) => {
                setWorkspace(id)
                changeAgent()
              }}
            />
            {runThread && agentProfileId && (
              <>
                <OptionPicker
                  label={t("Model", "模型")}
                  t={t}
                  value={model}
                  choices={
                    probe.data?.availableModels.map((m) => ({
                      value: m.modelId,
                      label: m.name,
                    })) ?? []
                  }
                  loading={probe.status === "loading"}
                  onChange={changeModel}
                />
                {Array.from(optionIds, (id) => {
                  const option = reasoning.find((o) => o.id === id)
                  return (
                    <OptionPicker
                      key={id}
                      t={t}
                      label={
                        optionIds.size === 1
                          ? t("Effort", "推理强度")
                          : (option?.name ?? id)
                      }
                      value={config[id] ?? ""}
                      choices={
                        option?.options.map((o) => ({
                          value: o.value,
                          label: o.name,
                        })) ?? []
                      }
                      loading={probe.status === "loading"}
                      onChange={(value) => {
                        const next = { ...config }
                        if (value) next[id] = value
                        else delete next[id]
                        setConfig(next)
                      }}
                    />
                  )
                })}
              </>
            )}
            <div className="ha-isolation">
              {isolated}
              <Switch
                size="sm"
                checked={isolation === "worktree"}
                ariaLabel={isolated}
                onChange={(on) => setIsolation(on ? "worktree" : "shared")}
              />
            </div>
          </section>
          {canEnqueue && (
            <section>
              <h3>{actionLabel}</h3>
              <SegmentedControl<Action>
                ariaLabel={actionLabel}
                value={action}
                onChange={setAction}
                options={[
                  { value: "run_thread", label: t("Run thread", "运行会话") },
                  {
                    value: "enqueue_todo",
                    label: t("Enqueue task", "加入任务队列"),
                  },
                ]}
              />
            </section>
          )}
          <section>
            <h3>{triggerLabel}</h3>
            <SegmentedControl<Automation["scheduleKind"]>
              ariaLabel={triggerLabel}
              value={trigger}
              onChange={setTrigger}
              options={[
                { value: "cron", label: t("Schedule", "定时") },
                { value: "manual", label: t("Manual", "手动") },
              ]}
            />
            {scheduled && (
              <>
                <div className="ha-presets">
                  {options.map(({ value, label }) => (
                    <button
                      type="button"
                      key={value}
                      aria-pressed={!custom && cron === value}
                      onClick={() => {
                        setCron(value)
                        setCustom(false)
                      }}
                    >
                      {label}
                    </button>
                  ))}
                  <button
                    type="button"
                    aria-pressed={custom}
                    onClick={() => setCustom(true)}
                  >
                    {t("Custom", "自定义")}
                  </button>
                </div>
                {custom && (
                  <Input
                    size="sm"
                    aria-label={t("Cron expression", "Cron 表达式")}
                    placeholder={weekdays}
                    value={cron}
                    error={preview?.valid === false}
                    onChange={(event) => setCron(event.target.value)}
                  />
                )}
                <div className="ha-preview" aria-live="polite">
                  {preview?.valid === false ? (
                    <span role="alert">
                      {t(
                        preview.error || "Invalid cron expression",
                        preview.error?.includes("timezone")
                          ? "无效的时区"
                          : "无法计算下次运行时间，请检查 Cron 表达式。",
                      )}
                    </span>
                  ) : preview?.nextRunAt ? (
                    <>
                      {t("Next run: ", "下次运行：")}
                      {nextLabel(preview.nextRunAt, zone.trim(), t)}
                    </>
                  ) : (
                    t("Checking schedule…", "正在检查计划…")
                  )}
                </div>
              </>
            )}
          </section>
          <section>
            <button
              type="button"
              className="ha-advanced"
              aria-expanded={advanced}
              onClick={() => setAdvanced(!advanced)}
            >
              {advanced ? (
                <ChevronDown size={14} aria-hidden />
              ) : (
                <ChevronRight size={14} aria-hidden />
              )}
              {t("Advanced", "高级选项")}
            </button>
            {advanced && (
              <>
                <Field label={t("Precheck command", "预检命令")}>
                  <Input
                    size="sm"
                    value={precheck}
                    placeholder={t("Scheduled runs only", "仅用于定时运行")}
                    onChange={(event) => setPrecheck(event.target.value)}
                  />
                </Field>
                {scheduled && (
                  <Field label={t("Timezone", "时区")}>
                    <Input
                      size="sm"
                      value={zone}
                      placeholder={t("Daemon default", "守护进程默认时区")}
                      onChange={(event) => setZone(event.target.value)}
                    />
                  </Field>
                )}
              </>
            )}
          </section>
        </aside>
      </div>
    </Dialog>
  )
}
