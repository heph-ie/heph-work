import {
  type AgentProfile,
  type BotCheckInConfig,
  type BotConfig,
  type BotProjectAccess,
  type BotWorkerConfig,
  isProjectAllowedForBot,
  isProjectWorkspace,
  type PermissionPolicy,
} from "@heph/protocol"
import {
  Button,
  Dialog,
  Field,
  Input,
  isImeCompositionKey,
  SegmentedControl,
  Select,
  Switch,
  Textarea,
  useAsyncResource,
} from "@heph/ui"
import { useId, useState } from "react"
import { useApp, useEndpointGeneration } from "../app-context.js"
import { useStore } from "../hooks.js"
import {
  ACCESS_LEVELS,
  accessLevelLabel,
  readDefaultAccessLevel,
  readDefaultHostToolsPolicy,
} from "../lib/permissions.js"
import {
  DEFAULT_PRESET_PRIORITY,
  engineLabel,
  upsertEntity,
} from "../lib/project-helpers.js"
import { useEnginePresets } from "../lib/useEngineIds.js"
import { AgentIcon } from "../primitives/AgentIcon.js"
import type { InstalledSkill } from "../rpc-client.js"
import { Policy } from "../views/AgentLaunchSettings.js"
import { AvatarPicker } from "./AvatarPicker.js"
import { CliOptionsProbeSection } from "./CliOptionsProbeSection.js"

// Avatar and CLI options are flat records. Re-selecting the same values in a
// different order must not turn a reverted edit into a write.
function sameRecord(
  a: Record<string, string | undefined> | undefined,
  b: Record<string, string | undefined> | undefined,
) {
  return (
    a === b ||
    (Object.keys(a ?? {}).length === Object.keys(b ?? {}).length &&
      Object.entries(a ?? {}).every(([key, value]) => b?.[key] === value))
  )
}

function sameSelection(a: string[] = [], b: string[] = []) {
  return a.length === b.length && a.every((id) => b.includes(id))
}

function ChoicePills({
  options,
  selected,
  onChange,
  limit,
}: {
  options: { id: string; name: string; description?: string }[]
  selected: string[]
  onChange: (ids: string[]) => void
  limit: number
}) {
  return (
    <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto p-0.5">
      {options.map(({ id, name, description }) => {
        const active = selected.includes(id)
        return (
          <button
            key={id}
            type="button"
            aria-pressed={active}
            title={description || name}
            disabled={!active && selected.length >= limit}
            className="max-w-full truncate rounded-full px-2 py-1 text-xs text-ink-secondary shadow-hairline hover:bg-subtle aria-pressed:bg-ink-primary aria-pressed:text-surface disabled:opacity-50"
            onClick={() =>
              onChange(
                active
                  ? selected.filter((item) => item !== id)
                  : [...selected, id],
              )
            }
          >
            {name}
          </button>
        )
      })}
    </div>
  )
}

function CheckInSchedule({
  value,
  onChange,
}: {
  value: BotCheckInConfig
  onChange: (next: BotCheckInConfig) => void
}) {
  const { t } = useApp()
  const { intervalMinutes, quietHours } = value
  const [savedHours, setSavedHours] = useState(
    quietHours ?? { start: "22:00", end: "08:00" },
  )
  const intervals = new Set([15, 30, 60, 240, 1440, intervalMinutes])
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Select
        ariaLabel={t.botCheckInInterval}
        value={String(intervalMinutes)}
        options={[...intervals].map((minutes) => ({
          value: String(minutes),
          label: t.botIntervalLabel(minutes),
        }))}
        onChange={(next) =>
          onChange({ ...value, intervalMinutes: Number(next) })
        }
      />
      <div className="flex items-center gap-2 text-xs text-ink-secondary">
        {t.botQuietHours}
        <Switch
          size="sm"
          ariaLabel={t.botQuietHours}
          checked={!!quietHours}
          onChange={(enabled) => {
            if (quietHours) setSavedHours(quietHours)
            onChange({ ...value, quietHours: enabled ? savedHours : undefined })
          }}
        />
      </div>
      {quietHours && (
        <div className="flex items-center gap-2">
          {(["start", "end"] as const).map((key) => (
            <Input
              key={key}
              type="time"
              required
              aria-label={key === "start" ? t.botQuietStart : t.botQuietEnd}
              value={quietHours[key]}
              onChange={(e) =>
                onChange({
                  ...value,
                  quietHours: { ...quietHours, [key]: e.target.value },
                })
              }
            />
          ))}
          {quietHours.timezone && (
            <span className="text-xs text-ink-muted">
              {quietHours.timezone}
            </span>
          )}
        </div>
      )}
    </div>
  )
}

function BotSkillsPicker({
  workspaceId,
  saved,
  selected,
  onChange,
}: {
  workspaceId?: string
  saved?: string[]
  selected: string[]
  onChange: (names: string[]) => void
}) {
  const { client, t } = useApp()
  const endpoint = useEndpointGeneration()
  const skills = useAsyncResource(
    () => client.call<InstalledSkill[]>("skills.list", { workspaceId }),
    { key: JSON.stringify([endpoint, workspaceId]) },
  )
  const descriptions = new Map(
    Array.isArray(skills.data)
      ? skills.data.map(({ name, description }) => [name, description])
      : [],
  )
  const names = new Set([...descriptions.keys(), ...(saved ?? []), ...selected])
  return (
    <fieldset data-testid="bot-skills-picker" className="min-w-0">
      <legend className="mb-1 text-xs text-ink-secondary">{t.botSkills}</legend>
      {names.size === 0 && (
        <span className="text-xs text-ink-muted">
          {skills.status === "loading" ? t.loading : t.noSkillsAvailable}
        </span>
      )}
      <ChoicePills
        options={[...names].map((name) => ({
          id: name,
          name,
          description: descriptions.get(name),
        }))}
        selected={selected}
        onChange={onChange}
        limit={32}
      />
    </fieldset>
  )
}

export function BotEditorDialog({
  agent,
  close,
}: {
  agent?: AgentProfile
  close: () => void
}) {
  const { client, stores, t, preferences } = useApp()
  const formId = useId()
  const brainLabel = `${t.botBrain} · ${t.agentPreset}`
  const presets = useEnginePresets(false)
  const engines = presets.length
    ? presets.map((engine) => engine.id)
    : DEFAULT_PRESET_PRIORITY
  function engineOptions(providerId: string) {
    return [...new Set(providerId ? [...engines, providerId] : engines)].map(
      (value) => ({
        value,
        label: engineLabel(
          presets.find((engine) => engine.id === value) ?? {
            id: value,
          },
        ),
        icon: (
          <span aria-hidden>
            <AgentIcon agentId={value} size={16} />
          </span>
        ),
      }),
    )
  }
  const permissions = ACCESS_LEVELS.map((value) => ({
    value,
    label: accessLevelLabel(value, t),
  }))
  const [codeWork, setCodeWork] = useState<BotConfig["codeWork"]>(
    agent?.botConfig?.codeWork ?? "self",
  )
  const [worker, setWorker] = useState<BotWorkerConfig | undefined>(
    agent?.botConfig?.worker,
  )
  const workspaces = useStore(stores.workspace)
  const projects = workspaces.filter(isProjectWorkspace)
  const [projectId, setProjectId] = useState(
    agent?.botConfig?.defaultWorkspaceId,
  )
  const [projectAccess, setProjectAccess] = useState<BotProjectAccess>(
    agent?.botConfig?.projectAccess ?? "all",
  )
  const [allowedIds, setAllowedIds] = useState(
    agent?.botConfig?.allowedWorkspaceIds ?? [],
  )
  const [memoryEnabled, setMemoryEnabled] = useState(
    agent?.botConfig?.memoryEnabled ?? false,
  )
  const [savedSchedule] = useState(agent?.botConfig?.checkIns)
  const [checkIns, setCheckIns] = useState<BotCheckInConfig>(
    savedSchedule ?? { enabled: false, intervalMinutes: 60 },
  )
  const allowedWorkspaceIds =
    projectAccess === "selected"
      ? projects.filter((ws) => allowedIds.includes(ws.id)).map((ws) => ws.id)
      : undefined
  const access = { codeWork, projectAccess, allowedWorkspaceIds, memoryEnabled }
  const allowedProjects = projects.filter((ws) =>
    isProjectAllowedForBot({ kind: "role", botConfig: access }, ws.id),
  )
  const defaultWorkspaceId = allowedProjects.find(
    (ws) => ws.id === projectId,
  )?.id
  const botHome = workspaces.find(
    (ws) => agent && ws.kind === "bot_home" && ws.botAgentId === agent.id,
  )
  const [skillNames, setSkillNames] = useState(
    agent?.botConfig?.skillNames ?? [],
  )
  const [name, setName] = useState(agent?.name ?? "")
  const [description, setDescription] = useState(agent?.description ?? "")
  const [systemPrompt, setPrompt] = useState(agent?.systemPrompt ?? "")
  const [avatar, setAvatar] = useState(agent?.avatar)
  const [providerId, setProvider] = useState(
    agent?.providerId || preferences.defaultAgentPresetId || "codex",
  )
  const [permissionPolicy, setPermission] = useState(
    () => agent?.permissionPolicy ?? readDefaultAccessLevel(),
  )
  const [hostToolsPolicy, setPolicy] = useState(() =>
    agent ? agent.hostToolsPolicy : readDefaultHostToolsPolicy(),
  )
  const savedDefaults = {
    modelId: agent?.defaultModel,
    configOptions: agent?.defaultConfigOptions,
  }
  const [defaults, setDefaults] = useState(savedDefaults)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const fields = {
    name: name.trim(),
    botConfig: {
      ...access,
      checkIns: checkIns.enabled
        ? checkIns
        : savedSchedule && { ...savedSchedule, enabled: false },
      defaultWorkspaceId,
      skillNames: skillNames.length ? skillNames : undefined,
      worker: codeWork === "workers" ? worker : undefined,
    },
    description: description.trim(),
    systemPrompt,
    avatar,
    providerId,
    permissionPolicy,
    hostToolsPolicy,
    defaultModel: defaults.modelId ?? (agent ? null : undefined),
    defaultConfigOptions: defaults.configOptions ?? {},
  }
  // Compare with the profile captured on open so live updates to unrelated
  // fields are never overwritten by a stale form.
  const [initial] = useState(fields)
  const patch: Partial<typeof fields> = {}
  if (fields.name !== initial.name) patch.name = fields.name
  if (fields.description !== initial.description)
    patch.description = fields.description
  if (systemPrompt !== initial.systemPrompt) patch.systemPrompt = systemPrompt
  if (!sameRecord(avatar, initial.avatar)) patch.avatar = avatar
  if (providerId !== initial.providerId) patch.providerId = providerId
  if (permissionPolicy !== initial.permissionPolicy)
    patch.permissionPolicy = permissionPolicy
  if (hostToolsPolicy !== initial.hostToolsPolicy)
    patch.hostToolsPolicy = hostToolsPolicy
  if (fields.defaultModel !== initial.defaultModel)
    patch.defaultModel = fields.defaultModel
  if (!sameRecord(fields.defaultConfigOptions, initial.defaultConfigOptions))
    patch.defaultConfigOptions = fields.defaultConfigOptions
  const schedule = fields.botConfig.checkIns
  const savedWorker = initial.botConfig.worker
  const nextWorker = fields.botConfig.worker
  if (
    codeWork !== initial.botConfig.codeWork ||
    projectAccess !== initial.botConfig.projectAccess ||
    memoryEnabled !== initial.botConfig.memoryEnabled ||
    !sameSelection(
      allowedWorkspaceIds,
      initial.botConfig.allowedWorkspaceIds,
    ) ||
    schedule?.enabled !== savedSchedule?.enabled ||
    schedule?.intervalMinutes !== savedSchedule?.intervalMinutes ||
    !sameRecord(schedule?.quietHours, savedSchedule?.quietHours) ||
    defaultWorkspaceId !== initial.botConfig.defaultWorkspaceId ||
    !sameSelection(skillNames, initial.botConfig.skillNames) ||
    savedWorker?.providerId !== nextWorker?.providerId ||
    savedWorker?.model !== nextWorker?.model ||
    savedWorker?.permissionPolicy !== nextWorker?.permissionPolicy ||
    !sameRecord(savedWorker?.configOptions, nextWorker?.configOptions)
  )
    patch.botConfig = fields.botConfig
  const dirty = Object.keys(patch).length > 0
  const canSave = !!fields.name && dirty
  async function save() {
    if (!canSave || saving) return
    setSaving(true)
    setError("")
    try {
      const updated = await client.call<AgentProfile>(
        agent ? "agent.update" : "agent.create",
        agent ? { agentId: agent.id, ...patch } : fields,
      )
      stores.agent.set((prev) => upsertEntity(prev, updated))
      close()
    } catch (e) {
      setError(String(e))
    } finally {
      setSaving(false)
    }
  }
  return (
    <Dialog
      open
      title={agent ? t.editAgent : t.newAgent}
      size={560}
      closeLabel={t.close}
      dismissible={!saving}
      onClose={close}
      footer={
        dirty && (
          <>
            <Button variant="ghost" size="sm" disabled={saving} onClick={close}>
              {t.cancel}
            </Button>
            <Button
              type="submit"
              form={formId}
              size="sm"
              variant="primary"
              disabled={!canSave}
              loading={saving}
            >
              {agent ? t.save : t.create}
            </Button>
          </>
        )
      }
    >
      <form
        id={formId}
        className="@container space-y-3"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
        onKeyDownCapture={(e) => {
          if (e.key === "Enter" && isImeCompositionKey(e)) e.preventDefault()
        }}
      >
        <AvatarPicker
          name={name}
          providerId={providerId}
          value={avatar}
          onChange={setAvatar}
        />
        <div className="grid grid-cols-1 gap-3 @min-[25rem]:grid-cols-2">
          <Field label={t.agentName}>
            <Input
              aria-label={t.agentName}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label={brainLabel}>
            <Select
              ariaLabel={brainLabel}
              variant="field"
              value={providerId}
              options={engineOptions(providerId)}
              onChange={(id) => {
                if (id === providerId) return
                setProvider(id)
                setDefaults(
                  id === agent?.providerId
                    ? savedDefaults
                    : { modelId: undefined, configOptions: undefined },
                )
              }}
            />
          </Field>
        </div>
        <Field label={t.agentDescription}>
          <Input
            aria-label={t.agentDescription}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </Field>
        <CliOptionsProbeSection
          enabled
          providerId={providerId}
          {...defaults}
          onChange={(patch) => setDefaults((prev) => ({ ...prev, ...patch }))}
        />
        <Field label={t.accessLevel}>
          <Select
            ariaLabel={t.accessLevel}
            variant="field"
            value={permissionPolicy}
            options={permissions}
            onChange={setPermission}
          />
        </Field>
        <Policy
          value={hostToolsPolicy}
          onChange={setPolicy}
          onInherit={
            agent && !agent.hostToolsPolicy
              ? () => setPolicy(undefined)
              : undefined
          }
        />
        <Field label={t.systemPrompt}>
          <Textarea
            aria-label={t.systemPrompt}
            rows={4}
            value={systemPrompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </Field>
        <div data-testid="bot-project-access">
          <Field label={t.botProjectAccess}>
            <SegmentedControl<BotProjectAccess>
              ariaLabel={t.botProjectAccess}
              value={projectAccess}
              options={[
                { value: "all", label: t.allProjects },
                { value: "selected", label: t.botSelectedProjects },
                { value: "none", label: t.botNoProjects },
              ]}
              onChange={(next) => {
                setProjectAccess(next)
                if (next === "none") setProjectId(undefined)
              }}
            />
          </Field>
        </div>
        {projectAccess === "selected" && (
          <div data-testid="bot-allowed-projects">
            {projects.length === 0 && (
              <span className="text-xs text-ink-muted">
                {t.botNoProjectsAvailable}
              </span>
            )}
            <ChoicePills
              options={projects}
              selected={allowedWorkspaceIds ?? []}
              limit={64}
              onChange={setAllowedIds}
            />
          </div>
        )}
        {projectAccess !== "none" && (
          <Field label={t.defaultProject}>
            <Select
              ariaLabel={t.defaultProject}
              testId="bot-default-project-select"
              variant="field"
              value={defaultWorkspaceId ?? ""}
              options={[
                { value: "", label: t.noDefaultProject },
                ...allowedProjects.map(({ id, name }) => ({
                  value: id,
                  label: name,
                })),
              ]}
              onChange={setProjectId}
            />
          </Field>
        )}
        <BotSkillsPicker
          workspaceId={defaultWorkspaceId ?? botHome?.id}
          saved={initial.botConfig.skillNames}
          selected={skillNames}
          onChange={setSkillNames}
        />
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-ink-secondary">
          <div className="flex items-center gap-2">
            {t.botMemoryToggle}
            <Switch
              ariaLabel={t.botMemoryToggle}
              testId="bot-memory-toggle"
              checked={memoryEnabled}
              onChange={setMemoryEnabled}
            />
          </div>
          <div className="flex items-center gap-2">
            {t.botCheckInsToggle}
            <Switch
              ariaLabel={t.botCheckInsToggle}
              testId="bot-checkins-toggle"
              checked={checkIns.enabled}
              onChange={(enabled) => setCheckIns({ ...checkIns, enabled })}
            />
          </div>
        </div>
        {checkIns.enabled && (
          <CheckInSchedule value={checkIns} onChange={setCheckIns} />
        )}
        <Field label={t.workMode}>
          <SegmentedControl<BotConfig["codeWork"]>
            ariaLabel={t.workMode}
            value={codeWork}
            options={[
              { value: "self", label: t.workDirectly },
              { value: "workers", label: t.delegateToWorker },
            ]}
            onChange={setCodeWork}
          />
        </Field>
        {codeWork === "workers" && (
          <div className="space-y-3 rounded-[var(--r-md)] p-3 shadow-hairline">
            <div className="grid grid-cols-1 gap-3 @min-[25rem]:grid-cols-2">
              <Field label={t.workAgent}>
                <Select
                  ariaLabel={t.workAgent}
                  testId="bot-worker-engine-select"
                  value={worker?.providerId ?? ""}
                  options={[
                    { value: "", label: t.autoWorker },
                    ...engineOptions(worker?.providerId ?? ""),
                  ]}
                  onChange={(id) => {
                    if (id === worker?.providerId) return
                    setWorker(
                      !id
                        ? undefined
                        : id === savedWorker?.providerId
                          ? savedWorker
                          : { providerId: id },
                    )
                  }}
                />
              </Field>
              {worker && (
                <Field label={t.workPermission}>
                  <Select<PermissionPolicy | "">
                    ariaLabel={t.workPermission}
                    value={worker.permissionPolicy ?? ""}
                    options={[
                      { value: "", label: t.inheritBrain },
                      ...permissions,
                    ]}
                    onChange={(next) =>
                      setWorker({
                        ...worker,
                        permissionPolicy: next || undefined,
                      })
                    }
                  />
                </Field>
              )}
            </div>
            {worker && (
              <CliOptionsProbeSection
                enabled
                testIdPrefix="worker"
                providerId={worker.providerId}
                modelId={worker.model}
                configOptions={worker.configOptions}
                onChange={(patch) =>
                  setWorker({
                    ...worker,
                    ...("modelId" in patch
                      ? { model: patch.modelId }
                      : { configOptions: patch.configOptions }),
                  })
                }
              />
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="break-words text-xs text-status-fail-fg">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  )
}
