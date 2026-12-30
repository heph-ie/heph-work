import { type AgentProfile, isBotProfile } from "@heph/protocol"
import { Button, DropdownMenu, formatErrorMessage } from "@heph/ui"
import { Archive, Ellipsis, Pencil, Pin, Plus } from "lucide-react"
import { useMemo, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { isActiveAgent, upsertEntity } from "../lib/project-helpers.js"
import { homeThreadIds, selectThreadActivity } from "../lib/thread-activity.js"
import { useBotHome } from "../lib/useBotHome.js"
import { useBotPinItem } from "../lib/useBotPinItem.js"
import { useActivityInput } from "../lib/useThreadActivity.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { BotEditorDialog } from "./BotEditorDialog.js"

export function SidebarBots() {
  const { client, stores, t, route, navigate, toast } = useApp()
  const { openBotHome, newChat } = useBotHome()
  const botPinItem = useBotPinItem()
  const [editor, setEditor] = useState<AgentProfile | "create">()
  const agents = useStore(stores.agent)
  const bots = useMemo(
    () =>
      agents
        .filter((a) => isBotProfile(a) && isActiveAgent(a))
        .sort(
          (a, b) =>
            (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? "") ||
            a.name.localeCompare(b.name),
        ),
    [agents],
  )
  const workspaces = useStore(stores.workspace)
  const homes = new Map(
    workspaces
      .filter((ws) => ws.kind === "bot_home")
      .map((ws) => [ws.botAgentId, ws.id]),
  )
  const channels = useStore(stores.channel)
  const selected =
    route?.kind === "channel"
      ? channels.find((ch) => ch.id === route.channelId)?.workspaceId
      : undefined
  const activity = useActivityInput()

  async function archive(agentId: string) {
    try {
      const updated = await client.call<AgentProfile>("agent.archive", {
        agentId,
      })
      stores.agent.set((prev) => upsertEntity(prev, updated))
      if (selected && selected === homes.get(agentId))
        navigate({ kind: "start" })
    } catch (error) {
      toast.show({ title: formatErrorMessage(error), tone: "fail" })
    }
  }

  return (
    <section
      className="flex shrink-0 flex-col gap-0.5"
      aria-label={t.agents}
      data-testid="sidebar-bots"
    >
      <div className="flex items-center justify-between pl-2.5 pr-1 pt-2 text-xs font-medium text-ink-muted">
        {bots.length > 0 && <span>{t.agents}</span>}
        <Button
          size={bots.length ? "icon-sm" : "sm"}
          variant="ghost"
          className={bots.length ? "" : "-ml-2.5 w-full justify-start"}
          data-testid="sidebar-new-bot-button"
          aria-label={t.newAgent}
          title={t.newAgent}
          onClick={() => setEditor("create")}
        >
          <Plus size={15} aria-hidden />
          {!bots.length && t.newAgent}
        </Button>
      </div>
      {bots.map((bot) => {
        const homeId = homes.get(bot.id)
        const active = !!homeId && homeId === selected
        const summary = homeId
          ? selectThreadActivity(activity, homeThreadIds(activity, homeId))
          : undefined
        return (
          <div
            key={bot.id}
            className={`group relative flex h-9 items-center rounded-lg pl-2.5 pr-2 hover:bg-hover has-[[aria-expanded=true]]:bg-hover ${active ? "bg-active text-ink-primary" : ""}`}
          >
            <button
              type="button"
              className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 text-left text-sm text-ink-primary"
              data-testid={`sidebar-bot-row-${bot.id}`}
              aria-current={active ? "page" : undefined}
              title={bot.name}
              onClick={() => void openBotHome(bot.id)}
            >
              <AgentAvatar {...bot} size="sm" />
              <span className="truncate">{bot.name}</span>
              {bot.pinnedAt && (
                <Pin
                  aria-hidden
                  size={12}
                  className="shrink-0 text-ink-muted"
                />
              )}
              {summary && (
                <span className="ml-auto inline-flex shrink-0 items-center group-hover:invisible group-focus-within:invisible group-has-[[aria-expanded=true]]:invisible [@media(hover:none)]:mr-6 [@media(hover:none)]:visible!">
                  <BotActivityBadge
                    humanGateCount={summary.humanGateCount}
                    busy={summary.busy}
                  />
                </span>
              )}
            </button>
            <div className="absolute right-1">
              <DropdownMenu
                trigger={<Ellipsis aria-hidden size={15} />}
                align="right"
                triggerTestId={`sidebar-bot-menu-${bot.id}`}
                ariaLabel={`${t.moreActions} ${bot.name}`}
                triggerClassName="size-6 rounded text-ink-muted opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 aria-expanded:opacity-100 hover:bg-active [@media(hover:none)]:opacity-100"
                items={[
                  {
                    id: "new-chat",
                    label: t.newChat,
                    icon: <Plus aria-hidden size={14} />,
                    onSelect: () => void newChat(bot.id),
                  },
                  botPinItem(bot),
                  {
                    id: "edit",
                    label: t.editAgent,
                    icon: <Pencil aria-hidden size={14} />,
                    onSelect: () => setEditor(bot),
                  },
                  {
                    id: "archive",
                    label: t.archiveAgent,
                    icon: <Archive aria-hidden size={14} />,
                    onSelect: () => void archive(bot.id),
                  },
                ]}
              />
            </div>
          </div>
        )
      })}
      {editor && (
        <BotEditorDialog
          agent={editor === "create" ? undefined : editor}
          close={() => setEditor(undefined)}
        />
      )}
    </section>
  )
}

export function BotActivityBadge({
  humanGateCount,
  busy,
}: {
  humanGateCount: number
  busy: boolean
}) {
  const { t } = useApp()
  return humanGateCount ? (
    <span
      className="ml-auto rounded bg-status-warn px-1.5 text-xs text-status-warn-fg tabular-nums"
      title={t.needsYou}
    >
      {humanGateCount}
    </span>
  ) : busy ? (
    <span
      role="img"
      aria-label={t.running}
      title={t.running}
      className="ml-auto size-1.5 shrink-0 animate-pulse rounded-full bg-[var(--status-run-dot)]"
    />
  ) : null
}
