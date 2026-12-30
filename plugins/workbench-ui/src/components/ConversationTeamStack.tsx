import type { AgentProfile, Channel, Thread } from "@heph/protocol"
import { formatErrorMessage, Select } from "@heph/ui"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { formatContextUsage, useContextUsage } from "../lib/context-usage.js"
import { isImeCompositionKey } from "../lib/ime.js"
import {
  ACCESS_LEVELS,
  accessLevelLabel,
  readDefaultAccessLevel,
  readDefaultHostToolsPolicy,
  updateAgentAccess,
} from "../lib/permissions.js"
import {
  engineLabel,
  isActiveAgent,
  upsertEntity,
} from "../lib/project-helpers.js"
import { useEnginePresets } from "../lib/useEngineIds.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { AgentIcon } from "../primitives/AgentIcon.js"

const panel =
  "z-50 max-h-[min(420px,70vh)] w-[280px] overflow-y-auto rounded-[12px] border border-hairline bg-surface p-2 text-left text-xs font-normal text-ink-primary shadow-popover"
const row =
  "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-hover disabled:cursor-default disabled:opacity-50"
const label = "px-2 py-1.5 text-[11px] font-medium text-ink-secondary"
const field = "min-w-0 rounded-md border border-hairline bg-surface px-2 py-1.5"
const circle =
  "relative -ml-1.5 inline-flex size-[26px] cursor-pointer items-center justify-center rounded-full bg-surface ring-2 ring-surface transition-transform duration-150 first:ml-0 hover:z-20 hover:-translate-y-0.5"

function useDismiss(close?: () => void) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!close) return
    function outside(e: MouseEvent) {
      const root = ref.current
      if (!(e.target instanceof Node) || root?.contains(e.target)) return
      // The Select listbox is portalled outside the team popover.
      const menuId = root
        ?.querySelector('[role="combobox"]')
        ?.getAttribute("aria-controls")
      if (menuId && document.getElementById(menuId)?.contains(e.target)) return
      close?.()
    }
    function handleEscape(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.defaultPrevented && !isImeCompositionKey(e))
        close?.()
    }
    document.addEventListener("mousedown", outside)
    document.addEventListener("keydown", handleEscape)
    return () => {
      document.removeEventListener("mousedown", outside)
      document.removeEventListener("keydown", handleEscape)
    }
  }, [close])
  return ref
}

function useAction() {
  const { toast } = useApp()
  const running = useRef(false)
  const [busy, setBusy] = useState(false)
  async function run(action: () => Promise<void>) {
    if (running.current) return
    running.current = true
    setBusy(true)
    try {
      await action()
    } catch (error) {
      toast.show({
        title: formatErrorMessage(error),
        tone: "fail",
      })
    } finally {
      running.current = false
      setBusy(false)
    }
  }
  return { busy, run }
}

function useActiveRoles(workspaceId: string) {
  const { stores } = useApp()
  return useStore(stores.agent).filter(
    (a) =>
      a.kind !== "engine" &&
      isActiveAgent(a) &&
      (!a.workspaceId || a.workspaceId === workspaceId),
  )
}

export function QuickAddAgentPopover({
  channel,
  onClose,
  className = "absolute right-0 top-full mt-2",
  standalone = true,
}: {
  channel: Channel
  onClose: () => void
  className?: string
  standalone?: boolean
}) {
  const { client, stores, t, toast } = useApp()
  const ref = useDismiss(standalone ? onClose : undefined)
  const { busy, run } = useAction()
  const engines = useEnginePresets()
  const available = useActiveRoles(channel.workspaceId).filter(
    (a) => !channel.memberAgentIds.includes(a.id),
  )
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState("")
  const [selectedProvider, setProvider] = useState<string>()
  const providerId = selectedProvider ?? engines[0]?.id
  const pendingJoins = useRef(new Map<string, string>())
  const generation = client.endpointGeneration
  async function add(agent: AgentProfile) {
    const updated = await client.call<Channel>("channel.addMember", {
      channelId: channel.id,
      agentId: agent.id,
    })
    if (generation !== client.endpointGeneration) return
    for (const [key, id] of pendingJoins.current) {
      if (id === agent.id) pendingJoins.current.delete(key)
    }
    stores.channel.set((prev) => upsertEntity(prev, updated))
    toast.show({ title: `✓ ${agent.name}` })
    onClose()
  }

  async function addEngine(providerId: string) {
    const agent = await client.call<AgentProfile>("agent.ensureEngine", {
      providerId,
    })
    if (generation !== client.endpointGeneration) return
    stores.agent.set((prev) => upsertEntity(prev, agent))
    await add(agent)
  }

  async function createRole() {
    if (!name.trim() || !providerId) return
    const key = JSON.stringify([
      generation,
      channel.id,
      providerId,
      name.trim(),
    ])
    const pending = pendingJoins.current.get(key)
    const created = pending && available.find((agent) => agent.id === pending)
    if (created) return add(created)
    const agent = await client.call<AgentProfile>("agent.create", {
      name: name.trim(),
      providerId,
      permissionPolicy: readDefaultAccessLevel(),
      hostToolsPolicy: readDefaultHostToolsPolicy(),
    })
    if (generation !== client.endpointGeneration) return
    pendingJoins.current.set(key, agent.id)
    stores.agent.set((prev) => upsertEntity(prev, agent))
    await add(agent)
  }

  return (
    <div
      ref={ref}
      data-testid="quick-add-agent-popover"
      className={`${panel} ${className}`}
    >
      <fieldset disabled={busy} className="min-w-0">
        {engines.length > 0 && (
          <div className={label}>{t.agentsPermissions}</div>
        )}
        {engines.map((engine) => (
          <button
            type="button"
            key={engine.id}
            aria-label={engineLabel(engine)}
            className={row}
            disabled={channel.memberAgentIds.includes(`engine:${engine.id}`)}
            onClick={() => run(() => addEngine(engine.id))}
          >
            <AgentIcon agentId={engine.id} size="16" />
            {engineLabel(engine)}
          </button>
        ))}
        {available.length > 0 && <div className={label}>{t.agents}</div>}
        {available.map((a) => (
          <button
            type="button"
            key={a.id}
            className={row}
            onClick={() => run(() => add(a))}
          >
            <AgentAvatar {...a} size="sm" />
            <span className="truncate">{a.name}</span>
          </button>
        ))}
        <button
          type="button"
          className={`${row} text-accent-text`}
          disabled={!engines.length}
          aria-expanded={creating}
          onClick={() => setCreating(!creating)}
        >
          + {t.createAndAddAgent}
        </button>
        {creating && (
          <div className="grid gap-2 p-2">
            <input
              className={field}
              aria-label={t.agentName}
              placeholder={t.agentName}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (isImeCompositionKey(e)) return
                if (e.key === "Enter") {
                  e.preventDefault()
                  void run(createRole)
                }
              }}
            />
            <Select
              ariaLabel={t.agentPreset}
              className="min-w-0"
              size="sm"
              disabled={busy}
              value={providerId ?? ""}
              onChange={setProvider}
              options={engines.map((engine) => ({
                value: engine.id,
                label: engineLabel(engine),
              }))}
            />
            <button
              type="button"
              className={`${row} justify-center bg-hover`}
              disabled={!name.trim()}
              onClick={() => run(createRole)}
            >
              {t.addAgentToThread}
            </button>
          </div>
        )}
      </fieldset>
    </div>
  )
}

function TeamMember({
  agent,
  threadId,
  lead,
  expanded,
  onToggle,
}: {
  agent: AgentProfile
  threadId?: string
  lead: boolean
  expanded: boolean
  onToggle: () => void
}) {
  const { t } = useApp()
  const usage = useContextUsage(threadId, agent.id)
  const title = [
    agent.name,
    lead ? t.lead : null,
    accessLevelLabel(agent.permissionPolicy, t),
  ]
    .filter(Boolean)
    .join(" · ")
  return (
    <button
      type="button"
      data-testid={lead ? "lead-switcher" : undefined}
      data-value={agent.id}
      title={
        usage
          ? `${title} · ${t.contextLabel} ${formatContextUsage(usage)}`
          : title
      }
      aria-label={title}
      aria-expanded={expanded}
      className={`${circle} ${lead && !usage ? "z-10 outline outline-1 outline-accent/70" : ""}`}
      onClick={onToggle}
    >
      <AgentAvatar
        {...agent}
        contextUsage={usage}
        size={usage ? "sm" : "md"}
        className={usage ? undefined : "!size-[26px] rounded-full"}
      />
    </button>
  )
}

export function ConversationTeamStack({
  channel,
  thread,
}: {
  thread?: Thread
  channel: Channel
}) {
  const { client, stores, t, navigate } = useApp()
  const generation = client.endpointGeneration
  const roles = useActiveRoles(channel.workspaceId)
  const { busy, run } = useAction()
  const leadId = thread?.activeAgentProfileId ?? channel.leadAgentId
  const members = useStore(stores.agent)
    .filter((a) => isActiveAgent(a) && channel.memberAgentIds.includes(a.id))
    .sort((a, b) => Number(b.id === leadId) - Number(a.id === leadId))
  const [open, setOpen] = useState<{ id: string } | "add" | null>(null)
  const close = () => setOpen(null)
  const ref = useDismiss(open ? close : undefined)
  // The header scrolls horizontally. Keep menus outside its clipping area.
  const popup = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!open) return
    function place() {
      const rect = ref.current?.getBoundingClientRect()
      if (!rect || !popup.current) return
      popup.current.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 288))}px`
      popup.current.style.top = `${rect.bottom + 8}px`
    }
    place()
    window.addEventListener("resize", place)
    document.addEventListener("scroll", place, true)
    return () => {
      window.removeEventListener("resize", place)
      document.removeEventListener("scroll", place, true)
    }
  }, [open, ref])
  const agent = members.find((a) => open && open !== "add" && a.id === open.id)
  const isLead = agent?.id === leadId
  const usage = useContextUsage(thread?.id, agent?.id)

  const engines = useEnginePresets(true, !!thread && !!isLead)
  const ceiling = thread?.permissionPolicyCeiling
  const levels = ceiling
    ? ACCESS_LEVELS.slice(0, ACCESS_LEVELS.indexOf(ceiling) + 1)
    : ACCESS_LEVELS

  function switchLead(
    target: { agentProfileId: string } | { providerId: string },
  ) {
    return run(async () => {
      if (thread) {
        const result = await client.call<{
          thread: Thread
          channel: Channel
          agent: AgentProfile
        }>("thread.switchAgent", { threadId: thread.id, ...target })
        if (generation !== client.endpointGeneration) return
        stores.agent.set((prev) => upsertEntity(prev, result.agent))
        stores.channel.set((prev) => upsertEntity(prev, result.channel))
        stores.thread.set((prev) => upsertEntity(prev, result.thread))
      } else if ("agentProfileId" in target) {
        const updated = await client.call<Channel>("channel.reassignLead", {
          channelId: channel.id,
          leadAgentId: target.agentProfileId,
        })
        if (generation !== client.endpointGeneration) return
        stores.channel.set((prev) => upsertEntity(prev, updated))
      }
      close()
    })
  }

  function removeMember(agentId: string) {
    return run(async () => {
      const updated = await client.call<Channel>("channel.removeMember", {
        channelId: channel.id,
        agentId,
      })
      if (generation !== client.endpointGeneration) return
      stores.channel.set((prev) => upsertEntity(prev, updated))
      close()
    })
  }

  return (
    <div
      ref={ref}
      data-testid="conversation-team-stack"
      className="relative flex shrink-0 items-center has-[[data-context-percent]]:gap-3 has-[[data-context-percent]]:p-1"
    >
      {members.slice(0, 5).map((member) => (
        <TeamMember
          key={member.id}
          agent={member}
          threadId={thread?.id}
          lead={member.id === leadId}
          expanded={agent === member}
          onToggle={() => setOpen(agent === member ? null : { id: member.id })}
        />
      ))}
      {members.length > 5 && (
        <button
          type="button"
          className={`${circle} text-xs`}
          aria-label={t.inThisConversation}
          title={t.inThisConversation}
          onClick={() => setOpen({ id: leadId })}
        >
          +{members.length - 5}
        </button>
      )}
      <button
        type="button"
        data-testid="channel-add-agent-button"
        aria-label={t.addAgentToThread}
        title={t.addAgentToThread}
        aria-expanded={open === "add"}
        className="inline-flex h-[26px] w-[26px] -ml-1.5 first:ml-0 cursor-pointer items-center justify-center rounded-full border border-hairline bg-surface text-[14px] font-medium text-accent-text shadow-[var(--shadow-button)] ring-2 ring-surface transition-colors hover:border-border-strong hover:bg-hover hover:text-ink-primary"
        onClick={() => setOpen(open === "add" ? null : "add")}
      >
        +
      </button>
      {open && (
        <div ref={popup} className="fixed z-50">
          {open === "add" && (
            <QuickAddAgentPopover
              channel={channel}
              onClose={close}
              standalone={false}
              className=""
            />
          )}
          {agent && (
            <div role="menu" aria-label={agent.name} className={panel}>
              <div className="flex items-center gap-2 p-2">
                <AgentAvatar {...agent} />
                <div className="min-w-0">
                  <div className="truncate font-medium">
                    {agent.name}{" "}
                    {isLead && (
                      <span className="rounded bg-accent/10 px-1 text-accent-text">
                        {t.lead}
                      </span>
                    )}
                  </div>
                </div>
              </div>
              {usage && (
                <div className="flex justify-between gap-2 px-2 pb-2 text-ink-secondary">
                  <span>{t.contextLabel}</span>
                  <span className="tabular-nums">
                    {formatContextUsage(usage)}
                  </span>
                </div>
              )}
              {agent.description && (
                <p className="break-words px-2 pb-2 text-ink-secondary">
                  {agent.description}
                </p>
              )}
              {!isLead && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={busy}
                  className={row}
                  onClick={() =>
                    switchLead(
                      thread && agent.kind === "engine"
                        ? { providerId: agent.providerId }
                        : { agentProfileId: agent.id },
                    )
                  }
                >
                  {t.setLead}
                </button>
              )}
              <div className="flex items-center justify-between gap-2 p-2">
                {t.accessLevel}
                <Select
                  ariaLabel={t.accessLevel}
                  size="sm"
                  className="min-w-0"
                  disabled={
                    busy || (agent.kind === "engine" && !!agent.workspaceId)
                  }
                  value={
                    levels.includes(agent.permissionPolicy)
                      ? agent.permissionPolicy
                      : (ceiling ?? agent.permissionPolicy)
                  }
                  options={levels.map((value) => ({
                    value,
                    label: accessLevelLabel(value, t),
                  }))}
                  onChange={(permissionPolicy) => {
                    void run(async () => {
                      const updated = await updateAgentAccess(
                        client,
                        agent,
                        permissionPolicy,
                      )
                      if (generation !== client.endpointGeneration) return
                      stores.agent.set((prev) => upsertEntity(prev, updated))
                    })
                  }}
                />
              </div>
              {!isLead ? (
                <button
                  type="button"
                  role="menuitem"
                  disabled={
                    busy ||
                    agent.id === channel.leadAgentId ||
                    channel.memberAgentIds.length <= 1
                  }
                  className={`${row} text-status-fail-fg`}
                  onClick={() => removeMember(agent.id)}
                >
                  {t.removeFromThread}
                </button>
              ) : (
                <>
                  <div
                    role="listbox"
                    aria-label={t.switchLead}
                    className="mt-1 border-t border-hairline pt-1"
                  >
                    {engines.length > 0 && (
                      <div className={label}>{t.agentsPermissions}</div>
                    )}
                    {engines.map((engine) => {
                      const selected =
                        agent.kind === "engine" &&
                        agent.providerId === engine.id
                      return (
                        <button
                          key={engine.id}
                          type="button"
                          role="option"
                          aria-label={engineLabel(engine)}
                          data-value={`engine:${engine.id}`}
                          aria-selected={selected}
                          disabled={busy || selected}
                          className={row}
                          onClick={() => switchLead({ providerId: engine.id })}
                        >
                          <AgentIcon agentId={engine.id} size="16" />
                          <span className="truncate">
                            {engineLabel(engine)}
                          </span>
                          {selected && <span aria-hidden>✓</span>}
                        </button>
                      )
                    })}
                    {thread && roles.length > 0 && (
                      <div className={label}>{t.agents}</div>
                    )}
                    {(thread ? roles : members).map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        role="option"
                        aria-label={a.name}
                        data-value={a.id}
                        aria-selected={a.id === leadId}
                        disabled={busy || a.id === leadId}
                        className={row}
                        onClick={() => switchLead({ agentProfileId: a.id })}
                      >
                        <AgentAvatar {...a} size="sm" />
                        <span className="truncate">{a.name}</span>
                        {a.id === leadId && <span aria-hidden>✓</span>}
                      </button>
                    ))}
                  </div>
                  <div className="mt-1 border-t border-hairline pt-1">
                    <button
                      type="button"
                      role="menuitem"
                      className={`${row} text-accent-text`}
                      onClick={() => {
                        close()
                        navigate({ kind: "settings-agents" })
                      }}
                    >
                      + {t.manageRoles}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
