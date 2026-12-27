import type { AgentProfile, Channel, Thread, Workspace } from "@heph/protocol"
import {
  Button,
  Dialog,
  Field,
  Input,
  isImeCompositionKey,
  Select,
  type SelectOption,
  Textarea,
} from "@heph/ui"
import { ChevronRight } from "lucide-react"
import { useId, useMemo, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import type { Dictionary } from "../i18n/index.js"
import {
  ACCESS_LEVELS,
  type AccessLevel,
  agentFieldsFromAccessLevel,
  readDefaultAccessLevel,
  readDefaultHostToolsPolicy,
  writeAgentSessionPrefs,
} from "../lib/permissions.js"
import { isActiveAgent } from "../lib/project-helpers.js"
import { AgentIcon, BRANDED_PRESET_IDS } from "../primitives/AgentIcon.js"
import { CliOptionsProbeSection } from "./CliOptionsProbeSection.js"

export type CreateEntityMode = "agent" | "channel"

const PRESET_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  pi: "Pi",
  antigravity: "Antigravity",
}

function accessLevelLabel(level: AccessLevel, t: Dictionary): string {
  switch (level) {
    case "readonly":
      return t.accessReadonly
    case "ask":
      return t.accessAsk
    case "accept_edits":
      return t.accessAcceptEdits
    case "full_access":
      return t.accessFullAccess
  }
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

/**
 * Lightweight modal to create a Workspace (when none exists), an Agent
 * (+ its 1v1 DM channel & starter thread), or a multi-agent Channel
 * (with non-null Lead Agent — Red Line #2). All text inputs carry the
 * shared CJK IME composition Enter guard (Red Line #6).
 */
export function CreateEntityModal({
  mode,
  onClose,
}: {
  mode: CreateEntityMode
  onClose: () => void
}) {
  const { client, stores, t, navigate } = useApp()
  const workspaces = useStore(stores.workspace)
  const agents = useStore(stores.agent).filter(isActiveAgent)
  const activeWorkspace = workspaces[0]

  const defaultAccessLevel = useMemo(() => readDefaultAccessLevel(), [])

  const [wsName, setWsName] = useState("workspace")
  const [wsPath, setWsPath] = useState("")

  const [agentName, setAgentName] = useState("codex")
  const [providerId, setProviderId] = useState<string>("codex")
  const [agentPrompt, setAgentPrompt] = useState("")
  const [accessLevel, setAccessLevel] =
    useState<AccessLevel>(defaultAccessLevel)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [modelId, setModelId] = useState<string | undefined>(undefined)
  const [thoughtLevel, setThoughtLevel] = useState<string | undefined>(
    undefined,
  )

  const [channelName, setChannelName] = useState("")
  const [memberIds, setMemberIds] = useState<string[]>(() =>
    agents.map((a) => a.id),
  )
  const [leadId, setLeadId] = useState<string>(() => agents[0]?.id ?? "")

  const [submitting, setSubmitting] = useState(false)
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

  const formId = useId()

  async function ensureWorkspace(): Promise<Workspace> {
    if (activeWorkspace) {
      return activeWorkspace
    }
    const trimmedPath = wsPath.trim()
    if (!trimmedPath) {
      throw new Error("Repository path is required")
    }
    const created = await client.call<Workspace>("workspace.create", {
      name: wsName.trim() || "workspace",
      rootPath: trimmedPath,
    })
    stores.workspace.set((prev) =>
      prev.some((w) => w.id === created.id) ? prev : [...prev, created],
    )
    return created
  }

  async function handleSubmit() {
    if (submitting) {
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const ws = await ensureWorkspace()
      if (mode === "agent") {
        const trimmedName = agentName.trim()
        if (!trimmedName) {
          throw new Error("Agent name is required")
        }
        const trimmedPrompt = agentPrompt.trim()
        const agent = await client.call<AgentProfile>("agent.create", {
          workspaceId: ws.id,
          name: trimmedName,
          providerId,
          ...agentFieldsFromAccessLevel(accessLevel),
          hostToolsPolicy: readDefaultHostToolsPolicy(),
          ...(trimmedPrompt ? { systemPrompt: trimmedPrompt } : {}),
        })
        if (modelId !== undefined || thoughtLevel !== undefined) {
          writeAgentSessionPrefs(agent.id, { modelId, thoughtLevel })
        }
        const dm = await client.call<Channel>("channel.create", {
          workspaceId: ws.id,
          kind: "dm",
          name: `dm-${agent.name}`,
          leadAgentId: agent.id,
          memberAgentIds: [agent.id],
        })
        const thread = await client.call<Thread>("thread.create", {
          workspaceId: ws.id,
          channelId: dm.id,
          title: `DM · ${agent.name}`,
        })
        navigate({ kind: "channel", channelId: dm.id, threadId: thread.id })
        onClose()
      } else {
        const trimmedName = channelName.trim().replace(/^#/, "")
        if (!trimmedName) {
          throw new Error("Channel name is required")
        }
        const members = memberIds.filter((id) =>
          agents.some((a) => a.id === id),
        )
        if (members.length === 0) {
          throw new Error("Select at least one member")
        }
        const effectiveLead = members.includes(leadId) ? leadId : members[0]
        const channel = await client.call<Channel>("channel.create", {
          workspaceId: ws.id,
          kind: "channel",
          name: trimmedName,
          leadAgentId: effectiveLead,
          memberAgentIds: members,
        })
        const thread = await client.call<Thread>("thread.create", {
          workspaceId: ws.id,
          channelId: channel.id,
          title: trimmedName,
        })
        navigate({
          kind: "channel",
          channelId: channel.id,
          threadId: thread.id,
        })
        onClose()
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSubmitting(false)
    }
  }

  function toggleMember(agentId: string) {
    setMemberIds((prev) => {
      if (prev.includes(agentId)) {
        const next = prev.filter((id) => id !== agentId)
        if (leadId === agentId && next.length > 0) {
          setLeadId(next[0])
        }
        return next
      }
      return [...prev, agentId]
    })
  }

  const accessSummary =
    accessLevel === defaultAccessLevel && !modelId && !thoughtLevel
      ? t.followsGlobalDefault
      : accessLevelLabel(accessLevel, t)

  return (
    <Dialog
      open
      onClose={onClose}
      size="sm"
      closeLabel={t.close}
      title={mode === "agent" ? t.newAgent : t.newChannel}
      footer={
        <>
          <Button onClick={onClose} size="sm" variant="ghost">
            {t.cancel}
          </Button>
          <Button
            data-testid="create-modal-submit"
            loading={submitting}
            size="sm"
            form={formId}
            type="submit"
            variant="primary"
          >
            {submitting ? t.creating : t.create}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        data-testid={`create-modal-${mode}`}
        onKeyDownCapture={(event) => {
          // Guard implicit submit before text controls stop IME propagation.
          if (isImeCompositionKey(event) && event.key === "Enter") {
            event.preventDefault()
          }
        }}
        onSubmit={(event) => {
          event.preventDefault()
          void handleSubmit()
        }}
      >
        {!activeWorkspace ? (
          <div className="mb-3 space-y-2 border-b border-hairline pb-3">
            <div className="text-[11px] font-medium uppercase tracking-wide text-ink-muted">
              {t.newWorkspace}
            </div>
            <Field label={t.workspaceName}>
              <Input
                onChange={(event) => setWsName(event.target.value)}
                value={wsName}
              />
            </Field>
            <Field label={t.workspacePath}>
              <Input
                className="font-mono"
                onChange={(event) => setWsPath(event.target.value)}
                placeholder="/path/to/repo"
                value={wsPath}
              />
            </Field>
          </div>
        ) : null}

        {mode === "agent" ? (
          <div className="space-y-3">
            <div className="text-[12px] text-ink-secondary">
              <div className="pb-1.5">{t.agentPreset}</div>
              <div className="grid grid-cols-5 gap-1.5">
                {BRANDED_PRESET_IDS.map((id) => {
                  const selected = providerId === id
                  return (
                    <button
                      className={`flex cursor-pointer flex-col items-center gap-1 rounded-[var(--r-sm)] py-2 text-[11px] transition-all ${
                        selected
                          ? "bg-accent-soft font-medium text-accent-text shadow-[inset_0_0_0_1px_var(--accent-bg)]"
                          : "bg-canvas text-ink-secondary hover:bg-hover hover:text-ink-primary"
                      }`}
                      key={id}
                      onClick={() => {
                        setProviderId(id)
                        setAgentName(id === "claude-code" ? "claude" : id)
                        setModelId(undefined)
                        setThoughtLevel(undefined)
                      }}
                      type="button"
                    >
                      <AgentIcon agentId={id} size="16" />
                      <span className="max-w-full truncate px-1">
                        {PRESET_LABELS[id]?.split(" ")[0] ?? id}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>

            <Field label={t.agentName}>
              <Input
                data-testid="create-agent-name"
                onChange={(event) => setAgentName(event.target.value)}
                value={agentName}
              />
            </Field>

            <Field label={t.instructions}>
              <Textarea
                data-testid="create-agent-prompt"
                onChange={(event) => setAgentPrompt(event.target.value)}
                placeholder={t.systemPrompt}
                value={agentPrompt}
              />
            </Field>

            <div className="rounded-[var(--r-md)] bg-canvas/60 shadow-hairline">
              <button
                aria-expanded={advancedOpen}
                className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-[12px] text-ink-secondary transition-colors hover:text-ink-primary"
                data-testid="agent-advanced-toggle"
                onClick={() => setAdvancedOpen((prev) => !prev)}
                type="button"
              >
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <ChevronRight
                    aria-hidden
                    className={`shrink-0 text-ink-muted transition-transform duration-[var(--t-fast)] ${
                      advancedOpen ? "rotate-90" : ""
                    }`}
                    size={12}
                    strokeWidth={1.75}
                  />
                  <span>{t.advancedOptions}</span>
                </span>
                <span className="truncate rounded-[5px] bg-subtle px-1.5 py-0.5 text-[11px] text-ink-muted">
                  {accessSummary}
                </span>
              </button>

              {advancedOpen ? (
                <div className="space-y-3 border-t border-hairline px-3 py-3">
                  <div className="text-[11.5px] text-ink-secondary">
                    <div className="pb-1">{t.accessLevel}</div>
                    <Select
                      ariaLabel={t.accessLevel}
                      className="w-full"
                      onChange={setAccessLevel}
                      options={accessLevelOptions}
                      size="sm"
                      testId="create-agent-access-select"
                      value={accessLevel}
                      variant="field"
                    />
                  </div>

                  <CliOptionsProbeSection
                    cwd={activeWorkspace?.rootPath}
                    enabled={advancedOpen}
                    modelId={modelId}
                    onChange={(patch) => {
                      if ("modelId" in patch) {
                        setModelId(patch.modelId)
                      }
                      if ("thoughtLevel" in patch) {
                        setThoughtLevel(patch.thoughtLevel)
                      }
                    }}
                    providerId={providerId}
                    testIdPrefix="create-agent"
                    thoughtLevel={thoughtLevel}
                  />
                </div>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <Field label={t.channelName}>
              <Input
                data-testid="create-channel-name"
                onChange={(event) => setChannelName(event.target.value)}
                placeholder="architecture"
                value={channelName}
              />
            </Field>
            <div className="text-[12px] text-ink-secondary">
              <div className="pb-1.5">{t.selectMembers}</div>
              <div className="flex flex-wrap gap-1.5">
                {agents.map((agent) => {
                  const checked = memberIds.includes(agent.id)
                  return (
                    <button
                      className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[var(--r-sm)] px-2 text-[12px] transition-all ${
                        checked
                          ? "bg-accent-soft font-medium text-accent-text shadow-[inset_0_0_0_1px_var(--accent-bg)]"
                          : "bg-canvas text-ink-secondary hover:bg-hover"
                      }`}
                      key={agent.id}
                      onClick={() => toggleMember(agent.id)}
                      type="button"
                    >
                      <AgentIcon agentId={agent.providerId} size="13" />
                      <span>{agent.name}</span>
                    </button>
                  )
                })}
              </div>
            </div>
            <div className="grid gap-1.5 text-label">
              <span className="font-medium">{t.selectLead}</span>
              <Select
                ariaLabel={t.selectLead}
                className="w-full"
                disabled={!memberIds.length}
                placeholder={t.selectLead}
                onChange={setLeadId}
                value={
                  memberIds.includes(leadId) ? leadId : (memberIds[0] ?? "")
                }
                options={agents
                  .filter((agent) => memberIds.includes(agent.id))
                  .map((agent) => ({ value: agent.id, label: agent.name }))}
              />
            </div>
          </div>
        )}

        {error ? (
          <div className="mt-3 rounded-[var(--r-sm)] bg-status-fail px-2.5 py-1.5 text-[12px] text-status-fail-fg">
            {error}
          </div>
        ) : null}
      </form>
    </Dialog>
  )
}
