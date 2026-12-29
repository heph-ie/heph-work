import type { AgentProfile } from "@heph/protocol"
import {
  Button,
  ConfirmDialog,
  Dialog,
  Field,
  Input,
  isImeCompositionKey,
  Select,
  SettingsCard,
  Switch,
  Textarea,
} from "@heph/ui"
import { Archive, ArchiveRestore, Pencil, Plus } from "lucide-react"
import { useId, useState } from "react"
import { useApp } from "../app-context.js"
import { AvatarPicker } from "../components/AvatarPicker.js"
import { CliOptionsProbeSection } from "../components/CliOptionsProbeSection.js"
import { useStore } from "../hooks.js"
import {
  ACCESS_LEVELS,
  accessLevelLabel,
  readDefaultAccessLevel,
  readDefaultHostToolsPolicy,
} from "../lib/permissions.js"
import { PRESET_LABELS, upsertEntity } from "../lib/project-helpers.js"
import { useEngineIds } from "../lib/useEngineIds.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Policy } from "./AgentLaunchSettings.js"
import { SettingsPage } from "./SettingsPreferencesView.js"

const pill =
  "max-w-48 truncate rounded-md bg-subtle px-1.5 py-0.5 text-[11px] text-ink-secondary"
export function SettingsAgentsView() {
  const { client, stores, t, toast } = useApp()
  const [showArchived, setShowArchived] = useState(false)
  const workspaces = useStore(stores.workspace)
  const allAgents = useStore(stores.agent).filter(
    (a) => showArchived || !a.archivedAt,
  )
  const agents = allAgents.filter((a) => !a.workspaceId)
  const projectAgents = allAgents.filter((a) => Boolean(a.workspaceId))
  const [editor, setEditor] = useState<AgentProfile | "create">()
  const [pending, setPending] = useState<AgentProfile>()
  const [busy, setBusy] = useState(false)
  async function toggleArchive(agent: AgentProfile) {
    if (busy) return
    setBusy(true)
    try {
      const updated = await client.call<AgentProfile>(
        agent.archivedAt ? "agent.unarchive" : "agent.archive",
        { agentId: agent.id },
      )
      stores.agent.set((prev) => upsertEntity(prev, updated))
      setPending(undefined)
    } catch (error) {
      toast.show({ title: String(error), tone: "fail" })
    } finally {
      setBusy(false)
    }
  }
  const action = pending?.archivedAt ? t.unarchiveAgent : t.archiveAgent
  function renderRow(agent: AgentProfile) {
    const label = agent.archivedAt ? t.unarchiveAgent : t.archiveAgent
    const Icon = agent.archivedAt ? ArchiveRestore : Archive
    const wsName = agent.workspaceId
      ? workspaces.find((w) => w.id === agent.workspaceId)?.name
      : undefined
    return (
      <div key={agent.id} className="flex items-center gap-3 px-4 py-3">
        <AgentAvatar {...agent} size="lg" />
        <div
          className={`min-w-0 flex-1 ${agent.archivedAt ? "opacity-60" : ""}`}
        >
          <div className="flex items-baseline gap-2">
            <strong className="truncate font-medium">{agent.name}</strong>
            <span className="truncate text-xs text-ink-muted">
              {agent.description}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {wsName && <span className={pill}>{wsName}</span>}
            <span className={pill}>
              {PRESET_LABELS[agent.providerId] ?? agent.providerId}
            </span>
            <span className={`${pill} font-mono`}>
              {[
                agent.defaultModel ?? t.cliDefaultOption,
                ...Object.values(agent.defaultConfigOptions ?? {}),
              ].join(" · ")}
            </span>
            <span className={pill}>
              {accessLevelLabel(agent.permissionPolicy, t)}
            </span>
          </div>
        </div>
        <Button
          size="icon-sm"
          variant="ghost"
          title={t.editAgent}
          aria-label={`${t.editAgent} ${agent.name}`}
          onClick={() => setEditor(agent)}
        >
          <Pencil size={14} />
        </Button>
        <Button
          size="icon-sm"
          variant="ghost"
          title={label}
          aria-label={`${label} ${agent.name}`}
          onClick={() => setPending(agent)}
        >
          <Icon size={14} />
        </Button>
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
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-medium">{t.agentLibrary}</h2>
        <div className="flex items-center gap-2 text-xs text-ink-secondary">
          {t.showArchived}
          <Switch
            ariaLabel={t.showArchived}
            checked={showArchived}
            onChange={setShowArchived}
          />
        </div>
      </div>
      <SettingsCard className="divide-y-[0.5px]">
        {!agents.length && (
          <div className="px-4 py-8 text-center text-ink-muted">
            {t.noAgents}
          </div>
        )}
        {agents.map(renderRow)}
      </SettingsCard>
      {projectAgents.length > 0 && (
        <>
          <h2 className="pt-2 font-medium">{t.projects}</h2>
          <SettingsCard className="divide-y-[0.5px]">
            {projectAgents.map(renderRow)}
          </SettingsCard>
        </>
      )}
      {editor && (
        <AgentEditor
          agent={editor === "create" ? undefined : editor}
          close={() => setEditor(undefined)}
        />
      )}
      {pending && (
        <ConfirmDialog
          open
          title={`${action} · ${pending.name}`}
          confirmLabel={action}
          cancelLabel={t.cancel}
          closeLabel={t.close}
          pending={busy}
          onCancel={() => setPending(undefined)}
          onConfirm={() => void toggleArchive(pending)}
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
  const engines = useEngineIds(false)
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
  const patch: Partial<typeof fields> = {}
  if (agent) {
    if (fields.name !== agent.name.trim()) patch.name = fields.name
    if (fields.description !== (agent.description ?? "").trim())
      patch.description = fields.description
    if (systemPrompt !== (agent.systemPrompt ?? ""))
      patch.systemPrompt = systemPrompt
    if (!sameRecord(avatar, agent.avatar)) patch.avatar = avatar
    if (providerId !== agent.providerId) patch.providerId = providerId
    if (permissionPolicy !== agent.permissionPolicy)
      patch.permissionPolicy = permissionPolicy
    if (hostToolsPolicy !== agent.hostToolsPolicy)
      patch.hostToolsPolicy = hostToolsPolicy
    if (defaults.modelId !== agent.defaultModel)
      patch.defaultModel = fields.defaultModel
    if (!sameRecord(defaults.configOptions, agent.defaultConfigOptions))
      patch.defaultConfigOptions = fields.defaultConfigOptions
  }
  const canSave = !!fields.name && (!agent || Object.keys(patch).length > 0)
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
      size="sm"
      closeLabel={t.close}
      dismissible={!saving}
      onClose={close}
      footer={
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
      }
    >
      <form
        id={formId}
        className="space-y-3"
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
        <div className="grid grid-cols-2 gap-3">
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
                label: PRESET_LABELS[value] ?? value,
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
        <Field label={t.systemPrompt}>
          <Textarea
            aria-label={t.systemPrompt}
            rows={4}
            value={systemPrompt}
            onChange={(e) => setPrompt(e.target.value)}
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
        {error && (
          <p role="alert" className="break-words text-xs text-status-fail-fg">
            {error}
          </p>
        )}
      </form>
    </Dialog>
  )
}
