import { type AgentProfile, engineLabel, type Thread } from "@heph/protocol"
import { DropdownMenu, Tooltip } from "@heph/ui"
import { Check, ChevronDown, Plus } from "lucide-react"
import { useApp } from "../app-context.js"
import { formatContextUsage, useContextUsage } from "../lib/context-usage.js"
import { useBotHome } from "../lib/useBotHome.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { AgentIcon } from "../primitives/AgentIcon.js"

export function BotHomeHeader({
  bot,
  threads,
  threadId,
}: {
  bot: AgentProfile
  threads: readonly Thread[]
  threadId: string
}) {
  const { t } = useApp()
  const { newChat, switchChat } = useBotHome()
  const usage = useContextUsage(threadId, bot.id)
  const avatar = <AgentAvatar {...bot} size="sm" contextUsage={usage} />
  const coordinating = bot.botConfig?.codeWork === "workers"
  const engine = coordinating
    ? bot.botConfig?.worker?.providerId
    : bot.providerId
  const chats = threads
    .filter((chat) => !chat.parentThreadId)
    .map((chat, index) => ({
      id: chat.id,
      label:
        index === 0
          ? t.botHome
          : chat.title?.trim() || `${t.newChat} ${index + 1}`,
      icon: chat.id === threadId ? <Check size={13} /> : undefined,
      onSelect: () => switchChat(chat),
    }))
  const title = chats.find((chat) => chat.id === threadId)?.label
  return (
    <div
      className="app-no-drag flex min-w-0 items-center gap-2"
      data-testid="bot-home-header"
    >
      {usage ? (
        <Tooltip
          content={
            <div className="grid gap-0.5 text-xs">
              <span className="tabular-nums">
                {t.contextLabel} · {formatContextUsage(usage)}
              </span>
              {usage.modelId && (
                <span className="opacity-80">{usage.modelId}</span>
              )}
            </div>
          }
        >
          <button
            type="button"
            className="inline-flex cursor-help rounded-full p-1"
            aria-label={t.contextLabel}
            onMouseDown={(event) => event.preventDefault()}
          >
            {avatar}
          </button>
        </Tooltip>
      ) : (
        avatar
      )}
      <span
        className="min-w-0 truncate text-heading font-semibold tracking-[-0.015em] text-ink-primary"
        title={bot.name}
      >
        {bot.name}
      </span>
      <span className="inline-flex shrink-0 items-center gap-1 rounded-[var(--r-sm)] bg-hover px-1.5 py-0.5 text-caption text-ink-secondary">
        {coordinating && t.coordinator}
        {coordinating && engine && " · "}
        {engine && (
          <>
            <AgentIcon agentId={engine} size="12" />
            {engineLabel({ id: engine })}
          </>
        )}
      </span>
      <DropdownMenu
        triggerTestId="bot-chat-switcher"
        triggerClassName="inline-flex h-7 min-w-0 items-center gap-1 rounded-[var(--r-sm)] px-2 text-label text-ink-secondary hover:bg-hover hover:text-ink-primary"
        trigger={
          <>
            <span className="max-w-40 truncate">{title}</span>
            <ChevronDown size={12} className="shrink-0" />
          </>
        }
        items={[
          ...chats,
          {
            id: "new-chat",
            label: t.newChat,
            icon: <Plus size={13} />,
            separatorBefore: true,
            onSelect: () => newChat(bot.id),
          },
        ]}
      />
    </div>
  )
}
