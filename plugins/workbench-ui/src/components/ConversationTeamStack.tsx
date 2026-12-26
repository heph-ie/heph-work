import type {
  AgentProfile,
  AgentTemplate,
  Channel,
  Thread,
} from "@heph/protocol"
import { Select } from "@heph/ui"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { isImeCompositionKey } from "../lib/ime.js"
import {
  ACCESS_LEVELS,
  accessLevelLabel,
  copyAgentSessionPrefs,
  readDefaultAccessLevel,
} from "../lib/permissions.js"
import {
  isActiveAgent,
  mainRootThreadId,
  PRESET_LABELS,
  upsertEntity,
} from "../lib/project-helpers.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"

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
  const [busy, setBusy] = useState(false)
  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    try {
      await action()
    } catch (error) {
      toast.show({
        title: error instanceof Error ? error.message : String(error),
        tone: "fail",
      })
    } finally {
      setBusy(false)
    }
  }
  return { busy, run }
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
  const { client, stores, t, toast, nav, route, navigate } = useApp()
  const ref = useDismiss(standalone ? onClose : undefined)
  const { busy, run } = useAction()
  const agents = useStore(stores.agent).filter(
    (a) => a.workspaceId === channel.workspaceId && isActiveAgent(a),
  )
  const available = agents.filter((a) => !channel.memberAgentIds.includes(a.id))
  const templates = useStore(stores.agentTemplate)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState("")
  const [providerId, setProvider] = useState("claude-code")

  async function add(agent: AgentProfile) {
    const updated = await client.call<Channel>("channel.addMember", {
      channelId: channel.id,
      agentId: agent.id,
    })
    stores.channel.set((prev) => upsertEntity(prev, updated))
    const current = nav ? nav.route.getSnapshot() : route
    if (
      channel.kind === "dm" &&
      updated.kind === "channel" &&
      current?.kind === "dm" &&
      current.channelId === channel.id
    ) {
      navigate({
        kind: "channel",
        channelId: updated.id,
        threadId:
          current.threadId ??
          mainRootThreadId(stores.thread.getSnapshot(), updated.id),
      })
    }
    toast.show({ title: `✓ ${agent.name}` })
    onClose()
  }

  async function create(tpl?: AgentTemplate) {
    let uniqueName = tpl?.name ?? name.trim()
    if (!uniqueName) return
    if (tpl) {
      const names = new Set(agents.map((a) => a.name.toLowerCase()))
      for (let i = 2; names.has(uniqueName.toLowerCase()); i++)
        uniqueName = `${tpl.name} ${i}`
    }
    const agent = await client.call<AgentProfile>("agent.create", {
      workspaceId: channel.workspaceId,
      name: uniqueName,
      providerId: tpl?.providerId ?? providerId,
      permissionPolicy: tpl?.permissionPolicy ?? readDefaultAccessLevel(),
      ...(tpl && {
        templateId: tpl.id,
        description: tpl.description,
        systemPrompt: tpl.systemPrompt,
        avatar: tpl.avatar,
      }),
    })
    stores.agent.set((prev) => upsertEntity(prev, agent))
    if (tpl) copyAgentSessionPrefs(tpl.id, agent.id)
    await add(agent)
  }

  return (
    <div
      ref={ref}
      data-testid="quick-add-agent-popover"
      className={`${panel} ${className}`}
    >
      <fieldset disabled={busy} className="min-w-0">
        {available.length > 0 && (
          <div className={label}>{t.addFromProject}</div>
        )}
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
        {templates.length > 0 && (
          <div className={label}>{t.addFromLibrary}</div>
        )}
        {templates.map((a) => (
          <button
            type="button"
            key={a.id}
            className={row}
            onClick={() => run(() => create(a))}
          >
            <AgentAvatar {...a} size="sm" />
            <span className="truncate">{a.name}</span>
          </button>
        ))}
        <button
          type="button"
          className={`${row} text-accent-text`}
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
                  void run(() => create())
                }
              }}
            />
            <Select
              ariaLabel={t.agentPreset}
              className="min-w-0"
              size="sm"
              disabled={busy}
              value={providerId}
              onChange={setProvider}
              options={Object.entries(PRESET_LABELS).map(([value, label]) => ({
                value,
                label,
              }))}
            />
            <button
              type="button"
              className={`${row} justify-center bg-hover`}
              disabled={!name.trim()}
              onClick={() => run(() => create())}
            >
              {t.addAgentToThread}
            </button>
          </div>
        )}
      </fieldset>
    </div>
  )
}

export function ConversationTeamStack({
  channel,
  thread,
  onOpenTeamInspector,
}: {
  thread?: Thread
  channel: Channel
  onOpenTeamInspector?: () => void
}) {
  const { client, stores, t } = useApp()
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

  function change(id: string, remove = false) {
    return run(async () => {
      if (thread && !remove) {
        const result = await client.call<{ thread: Thread }>(
          "thread.switchAgent",
          { threadId: thread.id, agentProfileId: id },
        )
        stores.thread.set((prev) => upsertEntity(prev, result.thread))
        close()
        return
      }
      const updated = await client.call<Channel>(
        remove ? "channel.removeMember" : "channel.reassignLead",
        {
          channelId: channel.id,
          ...(remove ? { agentId: id } : { leadAgentId: id }),
        },
      )
      stores.channel.set((prev) => upsertEntity(prev, updated))
      close()
    })
  }

  return (
    <div
      ref={ref}
      data-testid="conversation-team-stack"
      className="relative flex shrink-0 items-center"
    >
      {members.slice(0, 5).map((a) => {
        const lead = a.id === leadId
        const title = [
          a.name,
          lead ? t.lead : null,
          accessLevelLabel(a.permissionPolicy, t),
        ]
          .filter(Boolean)
          .join(" · ")
        return (
          <button
            type="button"
            key={a.id}
            data-testid={lead ? "lead-switcher" : undefined}
            data-value={a.id}
            title={title}
            aria-label={title}
            aria-expanded={agent === a}
            className={circle}
            onClick={() => setOpen(agent === a ? null : { id: a.id })}
          >
            <AgentAvatar
              {...a}
              className={`!size-[26px] rounded-full ${lead ? "ring-1 ring-accent/70" : ""}`}
            />
          </button>
        )
      })}
      {members.length > 5 && (
        <button
          type="button"
          className={`${circle} text-xs`}
          aria-label={t.inThisConversation}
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
                  <div className="text-ink-secondary">
                    {accessLevelLabel(agent.permissionPolicy, t)}
                  </div>
                </div>
              </div>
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
                  onClick={() => change(agent.id)}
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
                  disabled={busy}
                  value={agent.permissionPolicy}
                  options={ACCESS_LEVELS.map((value) => ({
                    value,
                    label: accessLevelLabel(value, t),
                  }))}
                  onChange={(permissionPolicy) => {
                    void run(async () => {
                      const updated = await client.call<AgentProfile>(
                        "agent.update",
                        { agentId: agent.id, permissionPolicy },
                      )
                      stores.agent.set((prev) => upsertEntity(prev, updated))
                    })
                  }}
                />
              </div>
              <button
                type="button"
                role="menuitem"
                disabled={!onOpenTeamInspector}
                className={row}
                onClick={() => {
                  close()
                  onOpenTeamInspector?.()
                }}
              >
                {t.editAgent}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={
                  busy ||
                  isLead ||
                  agent.id === channel.leadAgentId ||
                  channel.memberAgentIds.length <= 1
                }
                className={`${row} text-status-fail-fg`}
                onClick={() => change(agent.id, true)}
              >
                {t.removeFromThread}
              </button>
              {members.length > 1 && (
                <>
                  <div className={`${label} mt-1 border-t border-hairline`}>
                    {t.switchLead}
                  </div>
                  <div role="listbox" aria-label={t.switchLead}>
                    {members.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        role="option"
                        data-value={a.id}
                        aria-selected={a.id === leadId}
                        disabled={busy || a.id === leadId}
                        className={row}
                        onClick={() => change(a.id)}
                      >
                        <AgentAvatar {...a} size="sm" />
                        <span className="truncate">{a.name}</span>
                        {a.id === leadId && "✓"}
                      </button>
                    ))}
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
