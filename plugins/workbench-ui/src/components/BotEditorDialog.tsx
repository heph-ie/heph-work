import {
  type AgentProfile,
  type BotConfig,
  type BotWorkerConfig,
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
      <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto p-0.5">
        {names.size === 0 && (
          <span className="text-xs text-ink-muted">
            {skills.status === "loading" ? t.loading : t.noSkillsAvailable}
          </span>
        )}
        {[...names].map((name) => {
          const active = selected.includes(name)
          return (
            <button
              key={name}
              type="button"
              aria-pressed={active}
              title={descriptions.get(name) || name}
              disabled={!active && selected.length >= 32}
              className="max-w-full truncate rounded-full px-2 py-1 text-xs text-ink-secondary shadow-hairline hover:bg-subtle aria-pressed:bg-ink-primary aria-pressed:text-surface disabled:opacity-50"
              onClick={() =>
                onChange(
                  active
                    ? selected.filter((item) => item !== name)
                    : [...selected, name],
                )
              }
            >
              {name}
            </button>
          )
        })}
      </div>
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
  const projects = useStore(stores.workspace).filter(isProjectWorkspace)
  const [projectId, setProjectId] = useState(
    agent?.botConfig?.defaultWorkspaceId,
  )
  const defaultWorkspaceId = projects.find((ws) => ws.id === projectId)?.id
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
      codeWork,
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
  const savedWorker = initial.botConfig.worker
  const nextWorker = fields.botConfig.worker
  if (
    codeWork !== initial.botConfig.codeWork ||
    defaultWorkspaceId !== initial.botConfig.defaultWorkspaceId ||
    skillNames.length !== (initial.botConfig.skillNames?.length ?? 0) ||
    skillNames.some(
      (skill) => !initial.botConfig.skillNames?.includes(skill),
    ) ||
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
      size="lg"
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
        <Field label={t.defaultProject}>
          <Select
            ariaLabel={t.defaultProject}
            testId="bot-default-project-select"
            variant="field"
            value={defaultWorkspaceId ?? ""}
            options={[
              { value: "", label: t.noDefaultProject },
              ...projects.map(({ id, name }) => ({ value: id, label: name })),
            ]}
            onChange={setProjectId}
          />
        </Field>
        <BotSkillsPicker
          workspaceId={defaultWorkspaceId}
          saved={initial.botConfig.skillNames}
          selected={skillNames}
          onChange={setSkillNames}
        />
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
