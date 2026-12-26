import type {
  AgentAvatar as AgentAvatarModel,
  AgentTemplate,
} from "@heph/protocol"
import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { AvatarPicker } from "../components/AvatarPicker.js"
import { CliOptionsProbeSection } from "../components/CliOptionsProbeSection.js"
import { SheetHeader } from "../components/SheetHeader.js"
import { useStore } from "../hooks.js"
import { isImeCompositionKey } from "../lib/ime.js"
import {
  ACCESS_LEVELS,
  type AccessLevel,
  accessLevelFromAgent,
  accessLevelLabel,
  agentFieldsFromAccessLevel,
  readAgentSessionPrefs,
  readDefaultAccessLevel,
  writeAgentSessionPrefs,
} from "../lib/permissions.js"
import {
  PRESET_LABELS,
  removeEntity,
  upsertEntity,
} from "../lib/project-helpers.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { AgentIcon, BRANDED_PRESET_IDS } from "../primitives/AgentIcon.js"
import { Button } from "../primitives/Button.js"
import { Select } from "../primitives/Select.js"

interface PresetProbeResult {
  id: string
  label: string
  available: boolean
  channel: "binary" | "npx" | "uvx" | "missing"
}
interface DraftAgentForm {
  id: string | null
  name: string
  providerId: string
  description: string
  systemPrompt: string
  avatar: AgentAvatarModel | undefined
  accessLevel: AccessLevel
  hostToolsPolicy: "auto" | "cli_only" | "host_tools"
  modelId: string | undefined
  thoughtLevel: string | undefined
}
function emptyTemplateDraft(): DraftAgentForm {
  return {
    id: null,
    name: "",
    providerId: "claude-code",
    description: "",
    systemPrompt: "",
    avatar: undefined,
    accessLevel: readDefaultAccessLevel(),
    hostToolsPolicy: "auto",
    modelId: undefined,
    thoughtLevel: undefined,
  }
}

function draftFromTemplate(tpl: AgentTemplate): DraftAgentForm {
  const prefs = readAgentSessionPrefs(tpl.id)
  return {
    id: tpl.id,
    name: tpl.name,
    providerId: tpl.providerId,
    description: tpl.description ?? "",
    systemPrompt: tpl.systemPrompt ?? "",
    avatar: tpl.avatar,
    accessLevel: accessLevelFromAgent(tpl),
    hostToolsPolicy:
      tpl.hostToolsPolicy === "host"
        ? "host_tools"
        : tpl.hostToolsPolicy === "agent"
          ? "cli_only"
          : "auto",
    modelId: prefs.modelId,
    thoughtLevel: prefs.thoughtLevel,
  }
}

export function SettingsRolesView() {
  const { client, stores, t, locale } = useApp()
  const templates = useStore(stores.agentTemplate)
  const workspaces = useStore(stores.workspace)
  const [draft, setDraft] = useState<DraftAgentForm | null>(null)
  const [confirm, setConfirm] = useState<string>()
  const [advanced, setAdvanced] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const [probes, setProbes] = useState<PresetProbeResult[]>([])
  useEffect(() => {
    let active = true
    void client
      .call<PresetProbeResult[]>("acp.probePresets")
      .then((results) => {
        if (active && Array.isArray(results)) setProbes(results)
      })
      .catch(() => {
        /* Built-in presets remain selectable offline. */
      })
    return () => {
      active = false
    }
  }, [client])
  const providers = new Map(probes.map((p) => [p.id, p]))
  const providerSelectOptions = Array.from(
    new Set([
      ...providers.keys(),
      ...BRANDED_PRESET_IDS,
      ...(draft ? [draft.providerId] : []),
    ]),
  ).map((id) => ({
    value: id,
    label: providers.get(id)?.label ?? PRESET_LABELS[id] ?? id,
    icon: <AgentIcon agentId={id} size={14} />,
    description:
      providers.get(id)?.available === false ? t.cliMissing : undefined,
  }))
  function edit(next: DraftAgentForm | null) {
    setAdvanced(false)
    setConfirm(undefined)
    setError("")
    setDraft(next)
  }
  async function mutate(action: () => Promise<void>) {
    setSaving(true)
    setError("")
    try {
      await action()
      edit(null)
    } catch (e) {
      setError(String(e))
    } finally {
      setSaving(false)
    }
  }
  async function remove(id: string) {
    await client.call("agentTemplate.delete", { id })
    stores.agentTemplate.set((prev) => removeEntity(prev, id))
  }
  async function save(form: DraftAgentForm) {
    const {
      id,
      name,
      description,
      modelId,
      thoughtLevel,
      accessLevel,
      hostToolsPolicy,
      ...fields
    } = form
    const payload = {
      ...fields,
      name: name.trim(),
      description: description.trim(),
      ...agentFieldsFromAccessLevel(accessLevel),
      hostToolsPolicy:
        hostToolsPolicy === "auto"
          ? undefined
          : hostToolsPolicy === "cli_only"
            ? "agent"
            : "host",
    }
    const saved = id
      ? await client.call<AgentTemplate>("agentTemplate.update", {
          ...payload,
          id,
        })
      : await client.call<AgentTemplate>("agentTemplate.create", payload)
    writeAgentSessionPrefs(saved.id, { modelId, thoughtLevel })
    stores.agentTemplate.set((prev) => upsertEntity(prev, saved))
  }
  const title = locale === "en" ? "New template" : "新建模板"
  const create = (
    <Button
      data-testid="settings-roles-create"
      variant="primary"
      size="sm"
      disabled={saving || !!draft}
      onClick={() =>
        edit({
          ...emptyTemplateDraft(),
          providerId: probes.find((p) => p.available)?.id ?? "claude-code",
        })
      }
    >
      + {title}
    </Button>
  )
  const alert = error && (
    <p role="alert" className="text-status-fail-fg">
      {error}
    </p>
  )
  return (
    <div
      data-testid="settings-roles-view"
      className="flex min-h-0 min-w-0 flex-1 flex-col text-[13px] text-ink-primary"
    >
      <SheetHeader
        left={
          <div>
            <h2 className="font-semibold">{t.settingsRoles}</h2>
            <p className="text-xs text-ink-secondary">{t.settingsRolesDesc}</p>
          </div>
        }
        actions={templates.length ? create : null}
      />
      <div className="relative flex min-h-0 flex-1">
        <div inert={!!draft} className="min-w-0 flex-1 overflow-y-auto p-5">
          <div className="mx-auto max-w-[920px] space-y-3">
            {!draft && alert}
            {!templates.length && (
              <div className="flex flex-col items-center gap-3 py-16 text-ink-secondary">
                {t.noTemplates}
                {create}
              </div>
            )}
            {templates.map((tpl) => (
              <div
                key={tpl.id}
                className="flex items-center gap-2 rounded-xl bg-surface pr-3 shadow-hairline"
              >
                <button
                  type="button"
                  disabled={saving}
                  data-testid={`settings-role-card-${tpl.id}`}
                  onClick={() => edit(draftFromTemplate(tpl))}
                  className="flex min-w-0 flex-1 items-center gap-3 rounded-xl p-4 text-left hover:bg-hover"
                >
                  <AgentAvatar
                    name={tpl.name}
                    avatar={tpl.avatar}
                    providerId={tpl.providerId}
                    size="lg"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-semibold">
                      {tpl.name}
                    </span>
                    <span className="block truncate text-xs text-ink-secondary">
                      {tpl.description}
                    </span>
                    <span className="mt-1 flex flex-wrap gap-2 text-[11px] text-ink-secondary">
                      <span className="rounded bg-subtle px-1.5">
                        {providers.get(tpl.providerId)?.label ??
                          PRESET_LABELS[tpl.providerId] ??
                          tpl.providerId}
                      </span>
                      <span className="rounded-full px-2 shadow-hairline">
                        {accessLevelLabel(accessLevelFromAgent(tpl), t)}
                      </span>
                    </span>
                  </span>
                </button>
                {confirm === tpl.id ? (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={saving}
                      onClick={() => edit(null)}
                    >
                      {t.cancel}
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={saving}
                      onClick={() => mutate(() => remove(tpl.id))}
                    >
                      {t.confirmRemove}
                    </Button>
                  </>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={saving}
                    data-testid={`settings-role-delete-${tpl.id}`}
                    onClick={() => setConfirm(tpl.id)}
                  >
                    {t.delete}
                  </Button>
                )}
              </div>
            ))}
          </div>
        </div>
        {draft && (
          <aside className="max-sm:absolute max-sm:inset-y-0 max-sm:right-0 flex w-[400px] max-w-full flex-col border-l border-hairline bg-surface">
            <h3 className="border-b border-hairline p-4 font-semibold">
              {draft.id ? t.editAgent : title}
            </h3>
            <fieldset
              disabled={saving}
              className="min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto p-4"
              onKeyDown={(event) => {
                if (isImeCompositionKey(event)) event.stopPropagation()
              }}
            >
              <AvatarPicker
                name={draft.name || draft.providerId}
                onChange={(avatar) => setDraft({ ...draft, avatar })}
                providerId={draft.providerId}
                value={draft.avatar}
              />

              <label className="block text-[12px] text-ink-secondary">
                {t.agentName}
                <input
                  className="mt-1 h-8 w-full rounded-[var(--r-sm)] bg-canvas px-2.5 text-[13px] text-ink-primary outline-none shadow-hairline"
                  required
                  data-testid="settings-role-name-input"
                  onChange={(event) =>
                    setDraft({ ...draft, name: event.target.value })
                  }
                  value={draft.name}
                />
              </label>

              <div className="text-[12px] text-ink-secondary">
                <div className="pb-1">{t.agentPreset}</div>
                <Select
                  ariaLabel={t.agentPreset}
                  className="w-full"
                  onChange={(providerId) =>
                    setDraft({
                      ...draft,
                      providerId,
                      modelId: undefined,
                      thoughtLevel: undefined,
                    })
                  }
                  options={providerSelectOptions}
                  size="md"
                  testId="settings-role-provider-select"
                  value={draft.providerId}
                  variant="field"
                />
              </div>

              <label className="block text-[12px] text-ink-secondary">
                {t.description}
                <input
                  className="mt-1 h-8 w-full rounded-[var(--r-sm)] bg-canvas px-2.5 text-[12.5px] text-ink-primary outline-none shadow-hairline"
                  data-testid="settings-role-description-input"
                  onChange={(event) =>
                    setDraft({ ...draft, description: event.target.value })
                  }
                  value={draft.description}
                />
              </label>

              <label className="block text-[12px] text-ink-secondary">
                {t.systemPrompt}
                <textarea
                  className="mt-1 min-h-[120px] w-full resize-y rounded-[var(--r-sm)] bg-canvas px-2.5 py-2 font-mono text-[12px] leading-[1.5] text-ink-primary outline-none shadow-hairline"
                  data-testid="settings-role-prompt-input"
                  onChange={(event) =>
                    setDraft({ ...draft, systemPrompt: event.target.value })
                  }
                  value={draft.systemPrompt}
                />
              </label>

              <div>
                {t.accessLevel}
                <Select<AccessLevel>
                  ariaLabel={t.accessLevel}
                  className="w-full"
                  variant="field"
                  value={draft.accessLevel}
                  options={ACCESS_LEVELS.map((value) => ({
                    value,
                    label: accessLevelLabel(value, t),
                  }))}
                  onChange={(accessLevel) =>
                    setDraft({ ...draft, accessLevel })
                  }
                />
              </div>
              <div>
                {t.hostToolsPolicy}
                <Select<DraftAgentForm["hostToolsPolicy"]>
                  ariaLabel={t.hostToolsPolicy}
                  className="w-full"
                  variant="field"
                  value={draft.hostToolsPolicy}
                  options={[
                    // Template updates preserve omitted fields and cannot clear an explicit policy.
                    {
                      value: "auto",
                      label: "auto",
                      disabled: !!templates.find((tpl) => tpl.id === draft.id)
                        ?.hostToolsPolicy,
                    },
                    { value: "cli_only", label: t.hostToolsAgent },
                    { value: "host_tools", label: t.hostToolsHost },
                  ]}
                  onChange={(hostToolsPolicy) =>
                    setDraft({ ...draft, hostToolsPolicy })
                  }
                />
              </div>
              <details
                open={advanced}
                onToggle={(e) => setAdvanced(e.currentTarget.open)}
              >
                <summary className="cursor-pointer">
                  {t.advancedOptions}
                </summary>
                <CliOptionsProbeSection
                  enabled={advanced}
                  cwd={workspaces[0]?.rootPath}
                  providerId={draft.providerId}
                  modelId={draft.modelId}
                  thoughtLevel={draft.thoughtLevel}
                  testIdPrefix="settings-role"
                  onChange={(patch) =>
                    setDraft((prev) => (prev ? { ...prev, ...patch } : prev))
                  }
                />
              </details>
            </fieldset>
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-hairline p-4">
              {alert}
              <Button
                variant="ghost"
                disabled={saving}
                onClick={() => edit(null)}
              >
                {t.cancel}
              </Button>
              <Button
                variant="primary"
                data-testid="settings-role-save"
                disabled={saving || !draft.name.trim()}
                onClick={() => mutate(() => save(draft))}
              >
                {t.save}
              </Button>
            </div>
          </aside>
        )}
      </div>
    </div>
  )
}
