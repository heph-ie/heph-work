import type {
  AgentAvatar as AgentAvatarModel,
  AgentProfile,
  AgentTemplate,
  Channel,
  HostToolsPolicy,
} from "@heph/protocol"
import { useMemo, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import type { Dictionary } from "../i18n/index.js"
import { isImeCompositionKey } from "../lib/ime.js"
import {
  ACCESS_LEVELS,
  type AccessLevel,
  accessLevelFromAgent,
  accessLevelLabel,
  agentFieldsFromAccessLevel,
  copyAgentSessionPrefs,
  readAgentSessionPrefs,
  readDefaultAccessLevel,
  writeAgentSessionPrefs,
} from "../lib/permissions.js"
import {
  findWorkspaceChannels,
  isActiveAgent,
  PRESET_LABELS,
  upsertEntity,
} from "../lib/project-helpers.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { AgentIcon, BRANDED_PRESET_IDS } from "../primitives/AgentIcon.js"
import { Button } from "../primitives/Button.js"
import { DropdownMenu } from "../primitives/DropdownMenu.js"
import { Select, type SelectOption } from "../primitives/Select.js"
import { AvatarPicker } from "./AvatarPicker.js"
import { CliOptionsProbeSection } from "./CliOptionsProbeSection.js"

interface MemberDraft {
  name: string
  description: string
  systemPrompt: string
  avatar: AgentAvatarModel | undefined
  accessLevel: AccessLevel
  hostToolsPolicy: HostToolsPolicy
  modelId: string | undefined
  thoughtLevel: string | undefined
}

function accessLevelDescription(level: AccessLevel, t: Dictionary): string {
  switch (level) {
    case "readonly":
      return t.accessReadonlyDesc
    case "ask":
      return t.accessAskDesc
    case "accept_edits":
      return t.accessAcceptEditsDesc
    case "full_access":
      return t.accessFullAccessDesc
  }
}

function draftFromAgent(agent: AgentProfile): MemberDraft {
  const prefs = readAgentSessionPrefs(agent.id)
  return {
    name: agent.name,
    description: agent.description ?? "",
    systemPrompt: agent.systemPrompt ?? "",
    avatar: agent.avatar,
    accessLevel: accessLevelFromAgent(agent),
    hostToolsPolicy: agent.hostToolsPolicy ?? "agent",
    modelId: prefs.modelId,
    thoughtLevel: prefs.thoughtLevel,
  }
}

function avatarsEqual(
  a: AgentAvatarModel | undefined,
  b: AgentAvatarModel | undefined,
): boolean {
  if (a === b) {
    return true
  }
  if (!a || !b || a.kind !== b.kind) {
    return false
  }
  if (a.kind === "notionists" && b.kind === "notionists") {
    return a.seed === b.seed && a.bgTone === b.bgTone
  }
  if (a.kind === "uploaded" && b.kind === "uploaded") {
    return (
      a.avatarId === b.avatarId &&
      a.mimeType === b.mimeType &&
      a.bgTone === b.bgTone
    )
  }
  return false
}

function memberChanged(agent: AgentProfile, draft: MemberDraft) {
  const saved = draftFromAgent(agent)
  return (
    draft.name.trim() !== saved.name ||
    draft.description.trim() !== saved.description ||
    draft.systemPrompt !== saved.systemPrompt ||
    !avatarsEqual(draft.avatar, saved.avatar) ||
    draft.accessLevel !== saved.accessLevel ||
    draft.hostToolsPolicy !== saved.hostToolsPolicy ||
    draft.modelId !== saved.modelId ||
    draft.thoughtLevel !== saved.thoughtLevel
  )
}

function differsFromTemplate(
  agent: AgentProfile,
  draft: MemberDraft,
  tpl: AgentTemplate,
): boolean {
  const tplDescription = tpl.description ?? ""
  const tplPrompt = tpl.systemPrompt ?? ""
  const tplHostTools = tpl.hostToolsPolicy ?? "agent"
  const tplAccess = accessLevelFromAgent(tpl)
  return (
    draft.name !== tpl.name ||
    draft.description !== tplDescription ||
    draft.systemPrompt !== tplPrompt ||
    draft.accessLevel !== tplAccess ||
    draft.hostToolsPolicy !== tplHostTools ||
    !avatarsEqual(draft.avatar, tpl.avatar) ||
    agent.name !== tpl.name ||
    (agent.description ?? "") !== tplDescription ||
    (agent.systemPrompt ?? "") !== tplPrompt ||
    accessLevelFromAgent(agent) !== tplAccess ||
    (agent.hostToolsPolicy ?? "agent") !== tplHostTools ||
    !avatarsEqual(agent.avatar, tpl.avatar)
  )
}

/**
 * Project-scoped Team panel. Cleanly mountable standalone inside
 * `WorkbenchShell` (when `inspector?.kind === "team"`) or embedded inside
 * `ResizableInspector` (`embedded` prop omits the outer floating sheet frame).
 */
export function ProjectTeamPanel({
  workspaceId,
  channelId,
  onClose,
  embedded = false,
}: {
  workspaceId: string
  channelId?: string
  onClose?: () => void
  embedded?: boolean
}) {
  const { client, stores, t } = useApp()
  const workspaces = useStore(stores.workspace)
  const channels = useStore(stores.channel)
  const agents = useStore(stores.agent)
  const templates = useStore(stores.agentTemplate)

  const workspace = workspaces.find((ws) => ws.id === workspaceId)
  const { mainChannel } = findWorkspaceChannels(channels, workspaceId)
  const requestedChannel = channelId
    ? channels.find((ch) => ch.id === channelId)
    : undefined
  const targetChannel =
    (requestedChannel?.kind === "channel" ? requestedChannel : undefined) ??
    mainChannel
  const activeAgents = agents.filter(
    (agent) => agent.workspaceId === workspaceId && isActiveAgent(agent),
  )

  const defaultAccessLevel = useMemo(() => readDefaultAccessLevel(), [])

  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [draft, setDraft] = useState<MemberDraft | null>(null)
  const [memberCliOpen, setMemberCliOpen] = useState(false)
  const [pullOpen, setPullOpen] = useState(false)
  const [customOpen, setCustomOpen] = useState(false)
  const [customPreset, setCustomPreset] = useState<string>("codex")
  const [customName, setCustomName] = useState("")
  const [customPrompt, setCustomPrompt] = useState("")
  const [customAccessLevel, setCustomAccessLevel] =
    useState<AccessLevel>(defaultAccessLevel)
  const [customAdvancedOpen, setCustomAdvancedOpen] = useState(false)
  const [customModelId, setCustomModelId] = useState<string | undefined>(
    undefined,
  )
  const [customThoughtLevel, setCustomThoughtLevel] = useState<
    string | undefined
  >(undefined)
  const [busy, setBusy] = useState(false)
  const [statusNote, setStatusNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const accessLevelOptions = useMemo<SelectOption<AccessLevel>[]>(
    () =>
      ACCESS_LEVELS.map((level) => ({
        value: level,
        label: accessLevelLabel(level, t),
        description: accessLevelDescription(level, t),
      })),
    [t],
  )

  const hostToolsOptions = useMemo<SelectOption<HostToolsPolicy>[]>(
    () => [
      { value: "agent", label: t.hostToolsAgent },
      { value: "host", label: t.hostToolsHost },
    ],
    [t.hostToolsAgent, t.hostToolsHost],
  )

  function isActiveLead(agentId: string): boolean {
    return channels.some(
      (ch) =>
        ch.workspaceId === workspaceId &&
        ch.kind === "channel" &&
        ch.leadAgentId === agentId,
    )
  }

  function openMember(agent: AgentProfile) {
    setError(null)
    setStatusNote(null)
    setMemberCliOpen(false)
    if (expandedId === agent.id) {
      setExpandedId(null)
      setDraft(null)
      return
    }
    setExpandedId(agent.id)
    setDraft(draftFromAgent(agent))
  }

  async function ensureChannelMember(
    channel: Channel,
    agentId: string,
  ): Promise<Channel> {
    if (channel.memberAgentIds.includes(agentId)) {
      return channel
    }
    const updated = await client.call<Channel>("channel.addMember", {
      channelId: channel.id,
      agentId,
    })
    stores.channel.set((prev) => upsertEntity(prev, updated))
    return updated
  }

  async function handleSaveMember(agent: AgentProfile) {
    if (!draft || busy) {
      return
    }
    const trimmedName = draft.name.trim()
    if (!trimmedName) {
      setError(t.agentName)
      return
    }
    setBusy(true)
    setError(null)
    setStatusNote(null)
    try {
      const updated = await client.call<AgentProfile>("agent.update", {
        agentId: agent.id,
        name: trimmedName,
        description: draft.description.trim(),
        systemPrompt: draft.systemPrompt,
        avatar: draft.avatar,
        ...agentFieldsFromAccessLevel(draft.accessLevel),
        hostToolsPolicy: draft.hostToolsPolicy,
      })
      writeAgentSessionPrefs(agent.id, {
        modelId: draft.modelId,
        thoughtLevel: draft.thoughtLevel,
      })
      stores.agent.set((prev) => upsertEntity(prev, updated))
      setDraft(draftFromAgent(updated))
      setStatusNote(t.saved)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  async function handleResetFromTemplate(
    agent: AgentProfile,
    tpl: AgentTemplate,
  ) {
    if (busy) {
      return
    }
    setBusy(true)
    setError(null)
    setStatusNote(null)
    try {
      const updated = await client.call<AgentProfile>("agent.update", {
        agentId: agent.id,
        name: tpl.name,
        description: tpl.description ?? "",
        systemPrompt: tpl.systemPrompt ?? "",
        avatar: tpl.avatar,
        permissionPolicy: tpl.permissionPolicy,
        hostToolsPolicy: tpl.hostToolsPolicy,
      })
      copyAgentSessionPrefs(tpl.id, agent.id)
      stores.agent.set((prev) => upsertEntity(prev, updated))
      setDraft(draftFromAgent(updated))
      setStatusNote(t.resetDone)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  async function handleSaveAsTemplate(agent: AgentProfile) {
    if (!draft || busy) {
      return
    }
    setBusy(true)
    setError(null)
    setStatusNote(null)
    try {
      const created = await client.call<AgentTemplate>("agentTemplate.create", {
        name: draft.name.trim() || agent.name,
        providerId: agent.providerId,
        description: draft.description.trim() || undefined,
        systemPrompt: draft.systemPrompt || undefined,
        avatar: draft.avatar,
        ...agentFieldsFromAccessLevel(draft.accessLevel),
        hostToolsPolicy: draft.hostToolsPolicy,
      })
      if (draft.modelId !== undefined || draft.thoughtLevel !== undefined) {
        writeAgentSessionPrefs(created.id, {
          modelId: draft.modelId,
          thoughtLevel: draft.thoughtLevel,
        })
      }
      stores.agentTemplate.set((prev) => upsertEntity(prev, created))
      setStatusNote(t.savedAsTemplate)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  async function handleSetLead(agent: AgentProfile) {
    if (!targetChannel || busy) {
      return
    }
    setBusy(true)
    setError(null)
    setStatusNote(null)
    try {
      await ensureChannelMember(targetChannel, agent.id)
      const updated = await client.call<Channel>("channel.reassignLead", {
        channelId: targetChannel.id,
        leadAgentId: agent.id,
      })
      stores.channel.set((prev) => upsertEntity(prev, updated))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  async function handleArchive(agent: AgentProfile) {
    if (isActiveLead(agent.id)) {
      setError(t.cannotArchiveLead)
      return
    }
    if (busy) {
      return
    }
    setBusy(true)
    setError(null)
    setStatusNote(null)
    try {
      const archived = await client.call<AgentProfile>("agent.archive", {
        agentId: agent.id,
      })
      stores.agent.set((prev) => upsertEntity(prev, archived))
      if (expandedId === agent.id) {
        setExpandedId(null)
        setDraft(null)
        setMemberCliOpen(false)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  async function handlePullTemplate(tpl: AgentTemplate) {
    if (busy) {
      return
    }
    setBusy(true)
    setError(null)
    setStatusNote(null)
    try {
      const created = await client.call<AgentProfile>("agent.create", {
        workspaceId,
        templateId: tpl.id,
      })
      copyAgentSessionPrefs(tpl.id, created.id)
      stores.agent.set((prev) => upsertEntity(prev, created))
      if (targetChannel) {
        await ensureChannelMember(targetChannel, created.id)
      }
      setPullOpen(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  async function handleCreateCustomAgent() {
    if (busy) {
      return
    }
    const trimmedName = customName.trim()
    if (!trimmedName) {
      setError(t.agentName)
      return
    }
    setBusy(true)
    setError(null)
    setStatusNote(null)
    try {
      const created = await client.call<AgentProfile>("agent.create", {
        workspaceId,
        name: trimmedName,
        providerId: customPreset,
        ...agentFieldsFromAccessLevel(customAccessLevel),
        systemPrompt: customPrompt || undefined,
      })
      if (customModelId !== undefined || customThoughtLevel !== undefined) {
        writeAgentSessionPrefs(created.id, {
          modelId: customModelId,
          thoughtLevel: customThoughtLevel,
        })
      }
      stores.agent.set((prev) => upsertEntity(prev, created))
      if (targetChannel) {
        await ensureChannelMember(targetChannel, created.id)
      }
      setCustomName("")
      setCustomPrompt("")
      setCustomAccessLevel(readDefaultAccessLevel())
      setCustomModelId(undefined)
      setCustomThoughtLevel(undefined)
      setCustomAdvancedOpen(false)
      setCustomOpen(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const customAccessSummary =
    customAccessLevel === defaultAccessLevel &&
    !customModelId &&
    !customThoughtLevel
      ? t.followsGlobalDefault
      : accessLevelLabel(customAccessLevel, t)

  const wrapperClass = embedded
    ? "flex min-h-0 flex-1 flex-col bg-surface"
    : "flex h-full w-[380px] shrink-0 flex-col overflow-hidden rounded-[var(--r-sheet)] bg-surface shadow-sheet"

  return (
    <aside className={wrapperClass} data-testid="project-team-panel">
      {embedded ? (
        workspace ? (
          <div className="flex shrink-0 items-center justify-between border-b border-hairline px-3.5 py-2 text-[12px]">
            <span className="truncate font-medium text-ink-primary">
              {workspace.name}
            </span>
            <span className="shrink-0 text-[11px] text-ink-muted tabular-nums">
              {t.memberCount(activeAgents.length)}
            </span>
          </div>
        ) : null
      ) : (
        <div className="flex h-[46px] shrink-0 items-center justify-between border-b border-hairline px-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[13px] font-semibold text-ink-primary">
              {t.team}
            </span>
            {workspace ? (
              <span className="truncate text-[12px] text-ink-muted">
                {workspace.name}
              </span>
            ) : null}
          </div>
          {onClose ? (
            <Button
              aria-label={t.close}
              data-testid="inspector-close"
              onClick={onClose}
              size="icon-sm"
              variant="ghost"
            >
              ×
            </Button>
          ) : null}
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {error ? (
          <div
            className="rounded-[var(--r-sm)] bg-status-fail px-2.5 py-1.5 text-[12px] text-status-fail-fg"
            data-testid="team-error"
          >
            {error}
          </div>
        ) : null}
        {statusNote ? (
          <div className="rounded-[var(--r-sm)] bg-status-done px-2.5 py-1.5 text-[12px] text-status-done-fg">
            {statusNote}
          </div>
        ) : null}

        {activeAgents.length === 0 ? (
          <div className="py-6 text-center text-[12.5px] text-ink-muted">
            {t.noActiveAgents}
          </div>
        ) : null}

        {activeAgents.map((agent) => {
          const isLead = targetChannel?.leadAgentId === agent.id
          const leadLocked = isActiveLead(agent.id)
          const sourceTemplate = agent.templateId
            ? templates.find((tpl) => tpl.id === agent.templateId)
            : undefined
          const expanded = expandedId === agent.id && draft !== null
          const rowAccess = accessLevelFromAgent(agent)
          return (
            <div
              className="rounded-[var(--r-md)] bg-surface shadow-hairline"
              key={agent.id}
            >
              <button
                aria-expanded={expanded}
                className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-hover"
                data-testid={`team-member-${agent.id}`}
                onClick={() => openMember(agent)}
                type="button"
              >
                <AgentAvatar
                  avatar={agent.avatar}
                  name={agent.name}
                  providerId={agent.providerId}
                  size="md"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-medium text-ink-primary">
                      {agent.name}
                    </span>
                    {isLead ? (
                      <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-accent-soft px-1.5 text-[11px] font-medium text-accent-text">
                        {t.lead}
                      </span>
                    ) : null}
                    <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-subtle px-1.5 text-[11px] text-ink-secondary">
                      {accessLevelLabel(rowAccess, t)}
                    </span>
                  </div>
                  <div className="truncate text-[11.5px] text-ink-muted">
                    {agent.templateId
                      ? `${t.fromTemplate}${sourceTemplate ? ` · ${sourceTemplate.name}` : ""}`
                      : t.projectCustom}
                  </div>
                </div>
              </button>

              {expanded && draft ? (
                <div
                  className="space-y-2.5 border-t border-hairline px-3 py-3"
                  data-testid={`team-member-editor-${agent.id}`}
                >
                  <AvatarPicker
                    name={draft.name || agent.name}
                    onChange={(avatar) => setDraft({ ...draft, avatar })}
                    providerId={agent.providerId}
                    value={draft.avatar}
                  />

                  <label className="block text-[11.5px] text-ink-secondary">
                    {t.agentName}
                    <input
                      className="mt-1 h-7 w-full rounded-[var(--r-sm)] bg-canvas px-2 text-[12.5px] text-ink-primary outline-none shadow-hairline"
                      onChange={(event) =>
                        setDraft({ ...draft, name: event.target.value })
                      }
                      onKeyDown={(event) => {
                        if (
                          isImeCompositionKey(event) &&
                          event.key === "Enter"
                        ) {
                          event.preventDefault()
                        }
                      }}
                      value={draft.name}
                    />
                  </label>

                  <label className="block text-[11.5px] text-ink-secondary">
                    {t.description}
                    <input
                      className="mt-1 h-7 w-full rounded-[var(--r-sm)] bg-canvas px-2 text-[12px] text-ink-primary outline-none shadow-hairline"
                      onChange={(event) =>
                        setDraft({ ...draft, description: event.target.value })
                      }
                      onKeyDown={(event) => {
                        if (
                          isImeCompositionKey(event) &&
                          event.key === "Enter"
                        ) {
                          event.preventDefault()
                        }
                      }}
                      value={draft.description}
                    />
                  </label>

                  <div className="text-[11.5px] text-ink-secondary">
                    <div className="pb-1">{t.accessLevel}</div>
                    <Select
                      ariaLabel={t.accessLevel}
                      className="w-full"
                      onChange={(accessLevel) =>
                        setDraft({ ...draft, accessLevel })
                      }
                      options={accessLevelOptions}
                      size="sm"
                      testId={`team-access-${agent.id}`}
                      value={draft.accessLevel}
                      variant="field"
                    />
                  </div>

                  <div className="rounded-[var(--r-sm)] bg-canvas/60 shadow-hairline">
                    <button
                      aria-expanded={memberCliOpen}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11.5px] text-ink-secondary transition-colors hover:text-ink-primary"
                      data-testid={`team-cli-options-toggle-${agent.id}`}
                      onClick={() => setMemberCliOpen((prev) => !prev)}
                      type="button"
                    >
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <svg
                          aria-hidden="true"
                          className={`h-3 w-3 shrink-0 text-ink-muted transition-transform duration-[var(--t-fast)] ${
                            memberCliOpen ? "rotate-90" : ""
                          }`}
                          fill="none"
                          viewBox="0 0 16 16"
                        >
                          <path
                            d="M6.25 4.25L10 8L6.25 11.75"
                            stroke="currentColor"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            strokeWidth="1.5"
                          />
                        </svg>
                        <span>{t.customCliOptions}</span>
                      </span>
                      <span className="truncate rounded-[4px] bg-subtle px-1.5 py-0.5 text-[10.5px] text-ink-muted">
                        {draft.modelId || t.cliDefaultOption}
                      </span>
                    </button>

                    {memberCliOpen ? (
                      <div className="space-y-2.5 border-t border-hairline px-2.5 py-2.5">
                        <CliOptionsProbeSection
                          cwd={workspace?.rootPath}
                          enabled={memberCliOpen}
                          modelId={draft.modelId}
                          onChange={(patch) =>
                            setDraft((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    ...("modelId" in patch
                                      ? { modelId: patch.modelId }
                                      : {}),
                                    ...("thoughtLevel" in patch
                                      ? { thoughtLevel: patch.thoughtLevel }
                                      : {}),
                                  }
                                : prev,
                            )
                          }
                          providerId={agent.providerId}
                          testIdPrefix={`team-member-${agent.id}`}
                          thoughtLevel={draft.thoughtLevel}
                        />
                        <div className="text-[11.5px] text-ink-secondary">
                          <div className="pb-1">{t.hostToolsPolicy}</div>
                          <Select
                            ariaLabel={t.hostToolsPolicy}
                            className="w-full"
                            onChange={(hostToolsPolicy) =>
                              setDraft({ ...draft, hostToolsPolicy })
                            }
                            options={hostToolsOptions}
                            size="sm"
                            value={draft.hostToolsPolicy}
                            variant="field"
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <label className="block text-[11.5px] text-ink-secondary">
                    {t.systemPrompt}
                    <textarea
                      className="mt-1 min-h-[84px] w-full resize-y rounded-[var(--r-sm)] bg-canvas px-2 py-1.5 font-mono text-[11.5px] leading-[1.45] text-ink-primary outline-none shadow-hairline"
                      data-testid={`team-prompt-${agent.id}`}
                      onChange={(event) =>
                        setDraft({ ...draft, systemPrompt: event.target.value })
                      }
                      onKeyDown={(event) => {
                        if (
                          isImeCompositionKey(event) &&
                          event.key === "Enter"
                        ) {
                          event.preventDefault()
                        }
                      }}
                      value={draft.systemPrompt}
                    />
                  </label>

                  <div className="flex items-center justify-between pt-1">
                    <Button
                      data-testid={`team-save-${agent.id}`}
                      disabled={busy || !memberChanged(agent, draft)}
                      loading={busy}
                      onClick={() => {
                        void handleSaveMember(agent)
                      }}
                      size="sm"
                      variant="primary"
                    >
                      {t.save}
                    </Button>
                    <DropdownMenu
                      align="right"
                      ariaLabel={t.moreActions}
                      triggerTestId={`team-member-more-${agent.id}`}
                      trigger="···"
                      triggerClassName="size-7 rounded-[var(--r-sm)] text-ink-secondary hover:bg-hover hover:text-ink-primary"
                      items={[
                        ...(!isLead && targetChannel
                          ? [
                              {
                                id: "set-lead",
                                label: t.setLead,
                                disabled: busy,
                                onSelect: () => void handleSetLead(agent),
                              },
                            ]
                          : []),
                        {
                          id: "save-template",
                          label: t.saveAsTemplate,
                          disabled: busy,
                          onSelect: () => void handleSaveAsTemplate(agent),
                        },
                        ...(sourceTemplate &&
                        differsFromTemplate(agent, draft, sourceTemplate)
                          ? [
                              {
                                id: "reset-template",
                                label: t.resetFromTemplate,
                                disabled: busy,
                                onSelect: () =>
                                  void handleResetFromTemplate(
                                    agent,
                                    sourceTemplate,
                                  ),
                              },
                            ]
                          : []),
                        {
                          id: "archive",
                          label: t.archiveMember,
                          destructive: true,
                          separatorBefore: true,
                          disabled:
                            busy || leadLocked || activeAgents.length <= 1,
                          onSelect: () => void handleArchive(agent),
                        },
                      ]}
                    />
                  </div>
                  {leadLocked ? (
                    <div className="text-[11px] text-ink-muted">
                      {t.leadGuardNote}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          )
        })}

        <div className="space-y-2 border-t border-hairline pt-3">
          <div className="flex flex-wrap gap-1.5">
            <Button
              data-testid="team-pull-template"
              onClick={() => {
                setPullOpen((prev) => !prev)
                setCustomOpen(false)
                setError(null)
              }}
              size="sm"
              variant="secondary"
            >
              {t.pullFromLibrary}
            </Button>
            <Button
              data-testid="team-new-custom-agent"
              onClick={() => {
                setCustomOpen((prev) => !prev)
                setPullOpen(false)
                setError(null)
              }}
              size="sm"
              variant="secondary"
            >
              + {t.newProjectAgent}
            </Button>
          </div>

          {pullOpen ? (
            <div className="space-y-1 rounded-[var(--r-md)] bg-canvas p-2 shadow-hairline">
              {templates.length === 0 ? (
                <div className="px-2 py-2 text-[12px] text-ink-muted">
                  {t.noTemplates}
                </div>
              ) : (
                templates.map((tpl) => (
                  <button
                    className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--r-sm)] px-2 py-1.5 text-left text-[12.5px] text-ink-primary transition-colors hover:bg-hover"
                    data-testid={`team-pull-${tpl.id}`}
                    disabled={busy}
                    key={tpl.id}
                    onClick={() => {
                      void handlePullTemplate(tpl)
                    }}
                    type="button"
                  >
                    <AgentAvatar
                      avatar={tpl.avatar}
                      name={tpl.name}
                      providerId={tpl.providerId}
                      ringBg="var(--bg-canvas)"
                      size="sm"
                    />
                    <span className="min-w-0 flex-1 truncate">{tpl.name}</span>
                    <span className="text-[11px] text-ink-muted">
                      {accessLevelLabel(accessLevelFromAgent(tpl), t)}
                    </span>
                  </button>
                ))
              )}
            </div>
          ) : null}

          {customOpen ? (
            <form
              className="space-y-2 rounded-[var(--r-md)] bg-canvas p-3 shadow-hairline"
              onKeyDown={(event) => {
                if (isImeCompositionKey(event) && event.key === "Enter") {
                  event.preventDefault()
                }
              }}
              onSubmit={(event) => {
                event.preventDefault()
                void handleCreateCustomAgent()
              }}
            >
              <div className="grid grid-cols-5 gap-1">
                {BRANDED_PRESET_IDS.map((id) => {
                  const selected = customPreset === id
                  return (
                    <button
                      className={`flex cursor-pointer flex-col items-center gap-0.5 rounded-[var(--r-sm)] py-1.5 text-[10px] ${
                        selected
                          ? "bg-accent-soft font-medium text-accent-text shadow-[inset_0_0_0_1px_var(--accent-bg)]"
                          : "bg-surface text-ink-secondary hover:bg-hover"
                      }`}
                      key={id}
                      onClick={() => {
                        setCustomPreset(id)
                        setCustomModelId(undefined)
                        setCustomThoughtLevel(undefined)
                        if (!customName) {
                          setCustomName(id === "claude-code" ? "claude" : id)
                        }
                      }}
                      type="button"
                    >
                      <AgentIcon agentId={id} size="14" />
                      <span className="max-w-full truncate px-0.5">
                        {PRESET_LABELS[id]?.split(" ")[0] ?? id}
                      </span>
                    </button>
                  )
                })}
              </div>
              <input
                className="h-7 w-full rounded-[var(--r-sm)] bg-surface px-2 text-[12.5px] text-ink-primary outline-none shadow-hairline"
                data-testid="team-custom-name"
                onChange={(event) => setCustomName(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeCompositionKey(event) && event.key === "Enter") {
                    event.preventDefault()
                  }
                }}
                placeholder={t.agentName}
                value={customName}
              />
              <textarea
                className="min-h-[60px] w-full resize-y rounded-[var(--r-sm)] bg-surface px-2 py-1.5 font-mono text-[11.5px] text-ink-primary outline-none shadow-hairline"
                onChange={(event) => setCustomPrompt(event.target.value)}
                onKeyDown={(event) => {
                  if (isImeCompositionKey(event) && event.key === "Enter") {
                    event.preventDefault()
                  }
                }}
                placeholder={t.systemPrompt}
                value={customPrompt}
              />

              <div className="rounded-[var(--r-sm)] bg-surface shadow-hairline">
                <button
                  aria-expanded={customAdvancedOpen}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11.5px] text-ink-secondary transition-colors hover:text-ink-primary"
                  data-testid="team-custom-advanced-toggle"
                  onClick={() => setCustomAdvancedOpen((prev) => !prev)}
                  type="button"
                >
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <svg
                      aria-hidden="true"
                      className={`h-3 w-3 shrink-0 text-ink-muted transition-transform duration-[var(--t-fast)] ${
                        customAdvancedOpen ? "rotate-90" : ""
                      }`}
                      fill="none"
                      viewBox="0 0 16 16"
                    >
                      <path
                        d="M6.25 4.25L10 8L6.25 11.75"
                        stroke="currentColor"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth="1.5"
                      />
                    </svg>
                    <span>{t.advancedOptions}</span>
                  </span>
                  <span className="truncate rounded-[4px] bg-subtle px-1.5 py-0.5 text-[10.5px] text-ink-muted">
                    {customAccessSummary}
                  </span>
                </button>

                {customAdvancedOpen ? (
                  <div className="space-y-2.5 border-t border-hairline px-2.5 py-2.5">
                    <div className="text-[11.5px] text-ink-secondary">
                      <div className="pb-1">{t.accessLevel}</div>
                      <Select
                        ariaLabel={t.accessLevel}
                        className="w-full"
                        onChange={setCustomAccessLevel}
                        options={accessLevelOptions}
                        size="sm"
                        testId="team-custom-access-select"
                        value={customAccessLevel}
                        variant="field"
                      />
                    </div>

                    <CliOptionsProbeSection
                      cwd={workspace?.rootPath}
                      enabled={customAdvancedOpen}
                      modelId={customModelId}
                      onChange={(patch) => {
                        if ("modelId" in patch) {
                          setCustomModelId(patch.modelId)
                        }
                        if ("thoughtLevel" in patch) {
                          setCustomThoughtLevel(patch.thoughtLevel)
                        }
                      }}
                      providerId={customPreset}
                      testIdPrefix="team-custom"
                      thoughtLevel={customThoughtLevel}
                    />
                  </div>
                ) : null}
              </div>

              <div className="flex justify-end gap-1.5">
                <Button
                  onClick={() => setCustomOpen(false)}
                  size="sm"
                  variant="ghost"
                >
                  {t.cancel}
                </Button>
                <Button
                  data-testid="team-custom-submit"
                  loading={busy}
                  size="sm"
                  type="submit"
                  variant="primary"
                >
                  {t.create}
                </Button>
              </div>
            </form>
          ) : null}
        </div>
      </div>
    </aside>
  )
}
