import type { AgentProfile, HostToolsPolicy } from "@heph/protocol"
import {
  Button,
  ConfirmDialog,
  Dialog,
  DropdownMenu,
  Field,
  Input,
  isImeCompositionKey,
  Select,
  SettingsCard,
  SettingsRow,
  Switch,
  Textarea,
} from "@heph/ui"
import { Archive, ArchiveRestore, Ellipsis, Plus, Trash2 } from "lucide-react"
import { useId, useState } from "react"
import { useApp } from "../app-context.js"
import { AvatarPicker } from "../components/AvatarPicker.js"
import { CliOptionsProbeSection } from "../components/CliOptionsProbeSection.js"
import { SettingsPage } from "../components/SettingsPage.js"
import { useStore } from "../hooks.js"
import {
  ACCESS_LEVELS,
  accessLevelLabel,
  readDefaultAccessLevel,
  readDefaultHostToolsPolicy,
  writeDefaultAccessLevel,
  writeDefaultHostToolsPolicy,
} from "../lib/permissions.js"
import {
  DEFAULT_PRESET_PRIORITY,
  engineLabel,
  upsertEntity,
} from "../lib/project-helpers.js"
import { useEnginePresets } from "../lib/useEngineIds.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { AgentIcon } from "../primitives/AgentIcon.js"
import { PermissionDefault, Policy } from "./AgentLaunchSettings.js"

type ProfileAction = "archive" | "unarchive" | "remove"

export function SettingsAgentsView() {
  const { client, stores, t } = useApp()
  const [showArchived, setShowArchived] = useState(false)
  const workspaces = useStore(stores.workspace)
  const profiles = Map.groupBy(
    useStore(stores.agent).filter(
      (a) => a.kind !== "engine" && (showArchived || !a.archivedAt),
    ),
    (agent) => agent.workspaceId ?? undefined,
  )
  const globals = profiles.get(undefined) ?? []
  const [editor, setEditor] = useState<AgentProfile | "create">()
  const [pending, setPending] = useState<{
    agent: AgentProfile
    action: ProfileAction
  }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const labels = {
    archive: t.archiveAgent,
    unarchive: t.unarchiveAgent,
    remove: t.deleteAgent,
  }
  async function confirmAction() {
    if (busy || !pending) return
    const { agent, action } = pending
    setBusy(true)
    setError("")
    try {
      const updated = await client.call<AgentProfile>(`agent.${action}`, {
        agentId: agent.id,
      })
      stores.agent.set((prev) =>
        action === "remove"
          ? prev.filter((a) => a.id !== agent.id)
          : upsertEntity(prev, updated),
      )
      setPending(undefined)
    } catch (error) {
      setError(String(error))
    } finally {
      setBusy(false)
    }
  }
  function renderRow(agent: AgentProfile) {
    const action = agent.archivedAt ? "unarchive" : "archive"
    const Icon = agent.archivedAt ? ArchiveRestore : Archive
    const summary = [
      engineLabel({ id: agent.providerId }),
      agent.defaultModel ?? t.cliDefaultOption,
      accessLevelLabel(agent.permissionPolicy, t),
    ].join(" · ")
    return (
      <div key={agent.id} className="flex items-center gap-3 px-4 py-3">
        <AgentAvatar {...agent} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <strong className="truncate font-medium" title={agent.name}>
              {agent.name}
            </strong>
            {agent.archivedAt && (
              <span className="shrink-0 text-xs text-ink-muted">
                {t.archivedProfile}
              </span>
            )}
          </div>
          <p className="truncate text-xs text-ink-secondary" title={summary}>
            {summary}
          </p>
        </div>
        <Button
          size="sm"
          variant="ghost"
          aria-label={`${t.editAgent} ${agent.name}`}
          onClick={() => setEditor(agent)}
        >
          {t.editProfile}
        </Button>
        <DropdownMenu
          trigger={<Ellipsis size={16} aria-hidden />}
          align="right"
          ariaLabel={`${t.moreActions} ${agent.name}`}
          items={[
            {
              id: action,
              label: labels[action],
              icon: <Icon size={14} />,
              onSelect: () => setPending({ agent, action }),
            },
            {
              id: "remove",
              label: labels.remove,
              icon: <Trash2 size={14} />,
              destructive: true,
              onSelect: () => setPending({ agent, action: "remove" }),
            },
          ]}
        />
      </div>
    )
  }
  return (
    <SettingsPage
      id="settings-agents-view"
      title={t.agents}
      actions={
        <Button size="sm" variant="primary" onClick={() => setEditor("create")}>
          <Plus size={14} />
          {t.newAgent}
        </Button>
      }
    >
      <SettingsCard
        title={t.globalProfiles}
        actions={
          <div className="flex items-center gap-2 text-xs text-ink-secondary">
            {t.showArchived}
            <Switch
              ariaLabel={t.showArchived}
              checked={showArchived}
              onChange={setShowArchived}
            />
          </div>
        }
      >
        {!profiles.size && (
          <div className="px-4 py-8 text-center text-ink-muted">
            {t.noAgents}
          </div>
        )}
        {globals.map(renderRow)}
      </SettingsCard>
      {workspaces.map((workspace) => {
        const group = profiles.get(workspace.id)
        return (
          group && (
            <SettingsCard key={workspace.id} title={workspace.name}>
              {group.map(renderRow)}
            </SettingsCard>
          )
        )
      })}
      <RoleDefaults />
      {editor && (
        <AgentEditor
          agent={editor === "create" ? undefined : editor}
          close={() => setEditor(undefined)}
        />
      )}
      {pending && (
        <ConfirmDialog
          open
          title={`${labels[pending.action]} · ${pending.agent.name}`}
          description={
            error ? (
              <span role="alert" className="text-status-fail-fg">
                {error}
              </span>
            ) : pending.action === "remove" ? (
              t.deleteAgentHint
            ) : undefined
          }
          tone={pending.action === "remove" ? "danger" : "default"}
          confirmLabel={labels[pending.action]}
          cancelLabel={t.cancel}
          closeLabel={t.close}
          pending={busy}
          onCancel={() => {
            setPending(undefined)
            setError("")
          }}
          onConfirm={() => void confirmAction()}
        />
      )}
    </SettingsPage>
  )
}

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

function AgentEditor({
  agent,
  close,
}: {
  agent?: AgentProfile
  close: () => void
}) {
  const { client, stores, t, preferences } = useApp()
  const formId = useId()
  const presets = useEnginePresets(false)
  const engines = presets.length
    ? presets.map((engine) => engine.id)
    : DEFAULT_PRESET_PRIORITY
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
          <Field label={t.agentPreset}>
            <Select
              ariaLabel={t.agentPreset}
              variant="field"
              value={providerId}
              options={[...new Set([...engines, providerId])].map((value) => ({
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
              }))}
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
            options={ACCESS_LEVELS.map((value) => ({
              value,
              label: accessLevelLabel(value, t),
            }))}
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
        {error && (
          <p role="alert" className="break-words text-xs text-status-fail-fg">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  )
}

function RoleDefaults() {
  const { t } = useApp()
  const [level, setLevel] = useState(readDefaultAccessLevel)
  return (
    <details>
      <summary className="cursor-pointer text-label text-ink-secondary">
        {t.roleDefaults}
      </summary>
      <SettingsCard>
        <PermissionDefault
          level={level}
          testId="default-permission-policy"
          onChange={(next) => {
            writeDefaultAccessLevel(next)
            setLevel(next)
          }}
        />
        <HostToolsDefault />
      </SettingsCard>
    </details>
  )
}
function HostToolsDefault() {
  const { t } = useApp()
  const [tools, setTools] = useState(readDefaultHostToolsPolicy)
  const toolsOptions = [
    { value: "agent", label: t.hostToolsAgent },
    { value: "host", label: t.hostToolsHost },
  ] as const

  return (
    <SettingsRow
      label={t.defaultHostToolsPolicy}
      description={t.hostToolsPolicyDesc}
    >
      <Select<HostToolsPolicy>
        testId="default-host-tools-policy"
        ariaLabel={t.defaultHostToolsPolicy}
        options={toolsOptions}
        value={tools}
        onChange={(next) => {
          writeDefaultHostToolsPolicy(next)
          setTools(next)
        }}
      />
    </SettingsRow>
  )
}
