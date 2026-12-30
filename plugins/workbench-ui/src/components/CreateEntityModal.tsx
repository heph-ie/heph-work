import {
  type Channel,
  isProjectWorkspace,
  type Thread,
  type Workspace,
} from "@heph/protocol"
import {
  Button,
  Dialog,
  Field,
  formatErrorMessage,
  Input,
  isImeCompositionKey,
  Select,
} from "@heph/ui"
import { useId, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"

import { isActiveAgent } from "../lib/project-helpers.js"
import { AgentIcon } from "../primitives/AgentIcon.js"
import { BotEditorDialog } from "./BotEditorDialog.js"

export type CreateEntityMode = "agent" | "channel"

export function CreateEntityModal({
  mode,
  workspaceId,
  onClose,
}: {
  workspaceId?: string
  mode: CreateEntityMode
  onClose: () => void
}) {
  if (mode === "agent") return <BotEditorDialog close={onClose} />
  return <CreateChannelDialog workspaceId={workspaceId} onClose={onClose} />
}

function CreateChannelDialog({
  workspaceId,
  onClose,
}: {
  workspaceId?: string
  onClose: () => void
}) {
  const { client, stores, t, navigate } = useApp()
  const workspaces = useStore(stores.workspace).filter(isProjectWorkspace)
  const activeWorkspace =
    workspaces.find((w) => w.id === workspaceId) ?? workspaces[0]
  const agents = useStore(stores.agent).filter(
    (a) =>
      isActiveAgent(a) &&
      (a.kind !== "engine" || !a.workspaceId) &&
      (!a.workspaceId || a.workspaceId === activeWorkspace?.id),
  )
  const [wsName, setWsName] = useState("workspace")
  const [wsPath, setWsPath] = useState("")

  const [channelName, setChannelName] = useState("")
  const [memberIds, setMemberIds] = useState<string[]>(() =>
    agents.map((a) => a.id),
  )
  const [leadId, setLeadId] = useState<string>(() => agents[0]?.id ?? "")

  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const formId = useId()

  async function ensureWorkspace(): Promise<Workspace> {
    if (activeWorkspace) {
      return activeWorkspace
    }
    const trimmedPath = wsPath.trim()
    if (!trimmedPath) {
      throw new Error(t.workspacePathRequired)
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
      const trimmedName = channelName.trim().replace(/^#/, "")
      if (!trimmedName) {
        throw new Error(t.channelNameRequired)
      }
      const members = memberIds.filter((id) => agents.some((a) => a.id === id))
      if (members.length === 0) {
        throw new Error(t.channelMemberRequired)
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
    } catch (cause) {
      setError(formatErrorMessage(cause))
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

  return (
    <Dialog
      open
      dismissible={!submitting}
      onClose={onClose}
      size="sm"
      closeLabel={t.close}
      title={t.newChannel}
      footer={
        <>
          <Button
            disabled={submitting}
            onClick={onClose}
            size="sm"
            variant="ghost"
          >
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
        data-testid="create-modal-channel"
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
              value={memberIds.includes(leadId) ? leadId : (memberIds[0] ?? "")}
              options={agents
                .filter((agent) => memberIds.includes(agent.id))
                .map((agent) => ({ value: agent.id, label: agent.name }))}
            />
          </div>
        </div>

        {error ? (
          <div
            role="alert"
            className="mt-3 rounded-[var(--r-sm)] bg-status-fail px-2.5 py-1.5 text-[12px] text-status-fail-fg"
          >
            {error}
          </div>
        ) : null}
      </form>
    </Dialog>
  )
}
