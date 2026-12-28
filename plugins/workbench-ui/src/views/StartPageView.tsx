import type {
  AgentProfile,
  AgentTemplate,
  Channel,
  Thread,
  Workspace,
  Worktree,
} from "@heph/protocol"
import { ChevronDown, Folder, GitBranch } from "lucide-react"
import { useEffect, useReducer, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import {
  ChatComposer,
  type DraftSubmitPayload,
} from "../components/ChatComposer.js"
import { SheetHeader } from "../components/SheetHeader.js"
import { useStore } from "../hooks.js"
import {
  accessLevelFromAgent,
  agentFieldsFromAccessLevel,
  readDefaultAccessLevel,
  readDefaultHostToolsPolicy,
  writeAgentSessionPrefs,
} from "../lib/permissions.js"
import {
  DEFAULT_PRESET_PRIORITY,
  deriveConversationTitle,
  findWorkspaceChannels,
  isActiveAgent,
  PRESET_LABELS,
  resolveDefaultPresetId,
  upsertEntity,
} from "../lib/project-helpers.js"
import {
  type DraftEvent,
  type StartDraftPhase,
  startDraftReducer,
} from "../lib/ui-lifecycles.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"

type DraftAgentCandidate =
  | ({ kind: "existing"; agentId: string } & Pick<
      AgentProfile,
      "name" | "providerId" | "avatar"
    >)
  | ({ kind: "template"; templateId: string } & Omit<
      AgentTemplate,
      "id" | "createdAt" | "updatedAt"
    >)
  | { kind: "preset"; providerId: string; name: string }

function keyOf(c: DraftAgentCandidate) {
  return c.kind === "existing"
    ? `agent:${c.agentId}`
    : c.kind === "template"
      ? `template:${c.templateId}`
      : `preset:${c.providerId}`
}
function preset(providerId: string): DraftAgentCandidate {
  return {
    kind: "preset",
    providerId,
    name: providerId === "claude-code" ? "claude" : providerId,
  }
}
function avatar(c: DraftAgentCandidate) {
  return (
    <AgentAvatar
      key={keyOf(c)}
      size="xs"
      name={c.name}
      providerId={c.providerId}
      avatar={c.kind === "preset" ? undefined : c.avatar}
    />
  )
}
interface Progress {
  agentsByKey: Map<string, AgentProfile>
  channel?: Channel
  thread?: Thread
  worktree?: Worktree
  uploads: Map<File, string>
}
const pill =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-50"
const menu =
  "absolute z-50 max-h-[36vh] w-64 overflow-auto rounded-xl border border-hairline bg-surface p-1.5 text-[13px] text-ink-primary shadow-[var(--shadow-popover)]"
const row =
  "flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover"
const chevron = <ChevronDown aria-hidden size={12} strokeWidth={1.75} />

export function StartPageView({
  workspaceId,
  onOpenSessionImport,
  onOpenCreateProject,
}: {
  workspaceId?: string
  onOpenSessionImport?: () => void
  onOpenCreateProject?: () => void
}) {
  const { stores, t, navigate, client, sidebarCollapsed } = useApp()
  const channels = useStore(stores.channel)
  const workspaces = useStore(stores.workspace)
  const workspace =
    workspaces.find((w) => w.id === workspaceId) ?? workspaces[0]
  const [available, setAvailable] = useState<readonly string[]>(
    DEFAULT_PRESET_PRIORITY,
  )
  const [open, setOpen] = useState(false)
  const [phase, dispatch] = useReducer(startDraftReducer, "editing")
  const [draftId, setDraftId] = useState(workspace?.id)
  if (draftId !== workspace?.id) {
    setDraftId(workspace?.id)
    dispatch({ type: "reset" })
  }
  useEffect(() => {
    let cancelled = false
    void client
      .call<{ id: string; available: boolean; enabled?: boolean }[]>(
        "acp.probePresets",
      )
      .then((results) => {
        const ids = results
          .filter(
            (p) => p.available && p.enabled !== false && PRESET_LABELS[p.id],
          )
          .map((p) => p.id)
        if (!cancelled && ids.length) setAvailable(ids)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [client])
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-surface">
      <SheetHeader borderless left={null} />
      <div className="flex flex-1 flex-col items-center justify-center px-8 pb-16">
        {workspace ? (
          <>
            <fieldset
              className="relative mb-5"
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false)
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") setOpen(false)
              }}
            >
              <button
                type="button"
                disabled={phase === "submitting"}
                data-testid="start-project-switcher"
                className={`${pill} bg-subtle`}
                aria-expanded={open}
                onClick={() => setOpen(!open)}
              >
                <Folder aria-hidden size={15} strokeWidth={1.75} />
                {workspace.name}
                {chevron}
              </button>
              {open && (
                <div
                  className={`${menu} left-1/2 top-full mt-1 -translate-x-1/2`}
                >
                  {workspaces.map((w) => (
                    <button
                      type="button"
                      key={w.id}
                      className={`${row} w-full`}
                      onClick={() => {
                        setOpen(false)
                        navigate({ kind: "start", workspaceId: w.id })
                      }}
                    >
                      {w.name}
                    </button>
                  ))}
                  <button
                    type="button"
                    className={`${row} w-full text-ink-secondary`}
                    onClick={() => {
                      setOpen(false)
                      onOpenCreateProject?.()
                    }}
                  >
                    + {t.newProject}
                  </button>
                </div>
              )}
            </fieldset>
            <h1 className="mb-6 text-center text-[26px] font-semibold tracking-[-0.025em] text-ink-primary">
              {t.startPageHeadline}
            </h1>
            <ProjectDraft
              key={workspace.id}
              workspace={workspace}
              available={available}
              phase={phase}
              dispatch={dispatch}
            />
          </>
        ) : (
          <>
            <h1 className="mb-5 text-xl font-semibold">
              {t.startPageNoProject}
            </h1>
            <button
              type="button"
              className={`${pill} bg-subtle`}
              onClick={onOpenCreateProject}
            >
              + {t.newProject}
            </button>
          </>
        )}
        {onOpenSessionImport && (sidebarCollapsed || channels.length === 0) && (
          <button
            type="button"
            className={`${pill} mt-3 text-ink-secondary hover:bg-hover`}
            data-testid="start-import-session"
            onClick={onOpenSessionImport}
          >
            {t.sessionImport.button}
          </button>
        )}
      </div>
    </div>
  )
}

function ProjectDraft({
  workspace,
  available,
  phase,
  dispatch,
}: {
  workspace: Workspace
  available: readonly string[]
  phase: StartDraftPhase
  dispatch: (event: DraftEvent) => void
}) {
  const { client, stores, t, navigate, preferences, toast } = useApp()
  const workspaceId = workspace.id
  const agents = useStore(stores.agent).filter(
    (a) => a.workspaceId === workspaceId && isActiveAgent(a),
  )
  const { mainChannel } = findWorkspaceChannels(
    useStore(stores.channel),
    workspaceId,
  )
  const existing = agents.map(
    (a): DraftAgentCandidate => ({
      kind: "existing",
      agentId: a.id,
      name: a.name,
      providerId: a.providerId,
      avatar: a.avatar,
    }),
  )
  const templates = useStore(stores.agentTemplate).map(
    (a): DraftAgentCandidate => ({
      kind: "template",
      templateId: a.id,
      name: a.name,
      providerId: a.providerId,
      avatar: a.avatar,
      description: a.description,
      systemPrompt: a.systemPrompt,
      permissionPolicy: a.permissionPolicy,
      hostToolsPolicy: a.hostToolsPolicy,
    }),
  )
  const preferred = preferences.defaultAgentPresetId
  const initial =
    existing.find((a) => a.providerId === preferred) ??
    existing.find(
      (a) => a.kind === "existing" && a.agentId === mainChannel?.leadAgentId,
    ) ??
    existing[0] ??
    preset(resolveDefaultPresetId(preferred, available))
  const [selection, setSelection] = useState<DraftAgentCandidate[]>()
  const selectedCandidates = selection ?? [initial]
  const lead = selectedCandidates[0]
  const [open, setOpen] = useState(false)
  const [useWorktree, setUseWorktree] = useState(false)

  const progressRef = useRef<Progress | null>(null)

  async function submit(payload: DraftSubmitPayload) {
    dispatch({ type: "submit" })
    setOpen(false)
    setSelection(selectedCandidates)
    const progress: Progress = progressRef.current ?? {
      agentsByKey: new Map(),
      uploads: new Map(),
    }
    progressRef.current = progress
    try {
      const team: AgentProfile[] = []
      const patch = agentFieldsFromAccessLevel(payload.accessLevel)
      for (const candidate of selectedCandidates) {
        const key = keyOf(candidate)
        let agent = progress.agentsByKey.get(key)
        if (!agent) {
          if (candidate.kind === "existing") {
            agent = agents.find((a) => a.id === candidate.agentId)
            if (!agent) throw new Error(t.noActiveAgents)
          } else {
            agent = await client.call<AgentProfile>("agent.create", {
              workspaceId,
              ...(candidate.kind === "template"
                ? { templateId: candidate.templateId }
                : {
                    name: candidate.name,
                    providerId: candidate.providerId,
                    permissionPolicy: readDefaultAccessLevel(),
                    hostToolsPolicy: readDefaultHostToolsPolicy(),
                  }),
              ...(candidate === lead ? patch : {}),
            })
          }
        }
        if (
          candidate === lead &&
          accessLevelFromAgent(agent) !== payload.accessLevel
        ) {
          progress.agentsByKey.set(key, agent)
          agent = await client.call<AgentProfile>("agent.update", {
            agentId: agent.id,
            ...patch,
          })
        }
        progress.agentsByKey.set(key, agent)
        const member = agent
        stores.agent.set((prev) => upsertEntity(prev, member))
        team.push(member)
      }
      const leader = team[0]
      writeAgentSessionPrefs(leader.id, {
        ...(payload.modelId ? { modelId: payload.modelId } : {}),
        ...(payload.thoughtLevel ? { thoughtLevel: payload.thoughtLevel } : {}),
      })
      const title = deriveConversationTitle(payload.body, leader.name)
      const channel =
        progress.channel ??
        (await client.call<Channel>("channel.create", {
          workspaceId,
          kind: team.length === 1 ? "dm" : "channel",
          name: title,
          leadAgentId: leader.id,
          memberAgentIds: team.map((a) => a.id),
        }))
      progress.channel = channel
      stores.channel.set((prev) => upsertEntity(prev, channel))
      const thread =
        progress.thread ??
        (await client.call<Thread>("thread.create", {
          workspaceId,
          channelId: channel.id,
          title: channel.name,
        }))
      progress.thread = thread
      stores.thread.set((prev) => upsertEntity(prev, thread))
      if (useWorktree && !progress.worktree) {
        try {
          progress.worktree = await client.call<Worktree>("worktree.create", {
            workspaceId,
            repoPath: workspace.rootPath,
            threadId: thread.id,
            baseRef: "HEAD",
          })
        } catch (error) {
          if (!/not a git|non-git/i.test(String(error))) throw error
          setUseWorktree(false)
          toast.show({ title: t.nonGitWorktreeHint, tone: "warn" })
        }
      }
      const worktree = progress.worktree
      if (worktree) {
        stores.worktree.set((prev) => upsertEntity(prev, worktree))
        stores.thread.set((prev) =>
          upsertEntity(prev, { ...thread, worktreeId: worktree.id }),
        )
      }
      const attachmentArtifactIds: string[] = []
      for (const file of payload.files) {
        let id = progress.uploads.get(file)
        if (!id) {
          const artifact = await client.uploadAttachment(file, {
            workspaceId,
            threadId: thread.id,
            kind: file.type.startsWith("image/") ? "image" : "file",
            label: file.name,
            filename: file.name,
          })
          id = artifact.id
          progress.uploads.set(file, id)
        }
        attachmentArtifactIds.push(id)
      }
      // Dispatch the turn without awaiting completion: `channels.postHumanMessage`
      // resolves only after the full ACP turn finishes, so we navigate into the
      // live conversation immediately to stream output and surface any gates.
      void client
        .call("channels.postHumanMessage", {
          threadId: thread.id,
          body: payload.body || payload.files.map((f) => f.name).join(", "),
          mode: "queue",
          ...(attachmentArtifactIds.length ? { attachmentArtifactIds } : {}),
          ...(payload.mentionedAgentIds.length
            ? { mentionedAgentIds: payload.mentionedAgentIds }
            : {}),
        })
        .catch((cause: unknown) => {
          toast.show({
            title:
              cause instanceof Error && cause.message.trim().length > 0
                ? cause.message
                : t.requestFailed,
            tone: "fail",
          })
        })
      progressRef.current = null
      navigate({
        kind: "channel",
        channelId: channel.id,
        threadId: thread.id,
      })
      dispatch({ type: "posted" })
    } catch (error) {
      dispatch({ type: "failed", channelCreated: !!progress.channel })
      throw error
    }
  }

  function section(label: string, items: DraftAgentCandidate[]) {
    if (!items.length) return null
    return (
      <>
        <div className="px-2 pb-1 pt-2 text-[11px] font-medium text-ink-muted">
          {label}
        </div>
        {items.map((c) => {
          const key = keyOf(c)
          const selected = selectedCandidates.some((a) => keyOf(a) === key)
          const isLead = key === keyOf(lead)
          const others = selectedCandidates.filter((a) => keyOf(a) !== key)
          return (
            <div key={key} className="flex items-center">
              <button
                type="button"
                aria-pressed={isLead}
                className={`${row} aria-pressed:bg-subtle`}
                onClick={() => {
                  setSelection(
                    c.kind === "preset"
                      ? [c]
                      : [
                          c,
                          ...selectedCandidates
                            .slice(1)
                            .filter((a) => keyOf(a) !== key),
                        ],
                  )
                  setOpen(false)
                }}
              >
                {avatar(c)}
                <span className="truncate">
                  {c.kind === "preset" ? PRESET_LABELS[c.providerId] : c.name}
                </span>
              </button>
              {c.kind !== "preset" && !isLead && (
                <button
                  type="button"
                  className="size-7 cursor-pointer rounded-md text-ink-secondary transition-colors hover:bg-hover"
                  aria-label={`${t.startPageAddTeammate} ${c.name}`}
                  title={`${t.startPageAddTeammate} ${c.name}`}
                  aria-pressed={selected}
                  onClick={() =>
                    setSelection(selected ? others : [...selectedCandidates, c])
                  }
                >
                  {selected ? "✓" : "+"}
                </button>
              )}
            </div>
          )
        })}
      </>
    )
  }
  const picker = (
    <fieldset
      className="relative"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false)
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") setOpen(false)
      }}
    >
      <button
        type="button"
        disabled={phase !== "editing"}
        data-testid="start-agent-picker"
        aria-expanded={open}
        title={t.startPageSwitchAgent}
        className={`${pill} bg-subtle`}
        onClick={() => setOpen(!open)}
      >
        <span className="flex -space-x-1">
          {selectedCandidates.slice(0, 3).map(avatar)}
        </span>
        <span className="max-w-28 truncate">{lead.name}</span>
        {selectedCandidates.length > 1 && (
          <span>+{selectedCandidates.length - 1}</span>
        )}
        {chevron}
      </button>
      {open && (
        <div className={`${menu} bottom-full right-0 mb-2`}>
          {section(t.startPageProjectAgents, existing)}
          {section(t.startPageRoleTemplates, templates)}
          {section(t.startPageCliPresets, available.map(preset))}
        </div>
      )}
    </fieldset>
  )
  const toggle = (
    <button
      type="button"
      data-testid="start-worktree-toggle"
      aria-pressed={useWorktree}
      disabled={phase !== "editing" && !!progressRef.current?.worktree}
      title={useWorktree ? t.startPageWorktreeOn : t.startPageWorktreeOff}
      className="mr-auto inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-ink-muted transition-colors hover:bg-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-50 aria-pressed:bg-[var(--m-teal)]/15 aria-pressed:text-[var(--m-teal)]"
      onClick={() => setUseWorktree(!useWorktree)}
    >
      <GitBranch aria-hidden size={14} strokeWidth={1.75} />
      {t.startPageWorktree}
    </button>
  )
  return (
    <div className="w-full max-w-[820px]">
      <ChatComposer
        draftMode
        threadId=""
        workspaceId={workspaceId}
        workspacePath={workspace.rootPath}
        memberAgentIds={selectedCandidates.flatMap((a) =>
          a.kind === "existing" ? [a.agentId] : [],
        )}
        leadAgentId={lead.kind === "existing" ? lead.agentId : undefined}
        draftProviderId={lead.providerId}
        draftDefaultAccessLevel={
          lead.kind === "template" ? lead.permissionPolicy : undefined
        }
        draftCandidateKey={keyOf(lead)}
        onSubmitDraft={submit}
        draftTargetSlot={picker}
        draftFooterSlot={toggle}
        placeholder={t.startPagePlaceholder}
      />
    </div>
  )
}
