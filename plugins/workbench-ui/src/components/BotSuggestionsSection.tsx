import type { AgentProfile, BotSuggestionStartResult } from "@heph/protocol"
import { Button, IconButton } from "@heph/ui"
import { RefreshCw } from "lucide-react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { formatRelativeTime } from "../lib/format.js"
import { useNow } from "../lib/useNow.js"
import { Section } from "./OverviewSection.js"
import { useOverviewAction } from "./useOverviewAction.js"

export function BotSuggestionsSection({ bot }: { bot: AgentProfile }) {
  const { stores, client, navigate, t, locale } = useApp()
  const labels = t.botSuggestions
  const { perform, isPending } = useOverviewAction()
  const projects = useStore(stores.workspace)
  const suggestions = useStore(stores.botSuggestions).filter(
    (item) => item.agentProfileId === bot.id && item.status === "open",
  )
  const state = useStore(stores.botCheckIns).find(
    (row) => row.agentProfileId === bot.id,
  )
  const now = useNow(!!state?.lastCheckedAt)
  const status = state?.lastStatus ?? "idle"
  async function start(suggestionId: string) {
    const { channelId, threadId } = await client.call<BotSuggestionStartResult>(
      "bot.suggestions.start",
      { suggestionId },
    )
    navigate({ kind: "channel", channelId, threadId })
  }
  return (
    <Section
      title={labels.title}
      count={suggestions.length}
      action={
        <IconButton
          size="icon-sm"
          variant="ghost"
          aria-label={labels.check}
          title={labels.check}
          data-testid="bot-checkin-run-now"
          disabled={isPending("check") || status === "running"}
          onClick={() =>
            perform("check", () =>
              client.call("bot.checkIn.runNow", { agentId: bot.id }),
            )
          }
        >
          <RefreshCw size={14} aria-hidden />
        </IconButton>
      }
    >
      {state || bot.botConfig?.checkIns?.enabled ? (
        <p
          className="text-ink-muted"
          title={state?.lastError ?? state?.lastSummary}
        >
          {labels[status]}
          {state?.lastCheckedAt &&
            ` · ${formatRelativeTime(state.lastCheckedAt, locale, now)}`}
        </p>
      ) : (
        suggestions.length === 0 && (
          <p className="text-ink-muted">{labels.empty}</p>
        )
      )}
      {suggestions.map(({ id, title, why, targetWorkspaceId }) => {
        const project = projects.find((ws) => ws.id === targetWorkspaceId)
        return (
          <article
            key={id}
            data-testid={`bot-suggestion-${id}`}
            className="mt-2 space-y-1.5 rounded-lg p-2.5 shadow-hairline"
          >
            <h4 className="break-words font-medium text-ink-primary">
              {title}
            </h4>
            <p className="line-clamp-2 break-words" title={why}>
              {why}
            </p>
            {project && (
              <span className="inline-block max-w-full truncate rounded-full bg-subtle px-2">
                {project.name}
              </span>
            )}
            <div className="flex gap-1">
              <Button
                size="sm"
                data-testid={`bot-suggestion-start-${id}`}
                disabled={isPending(id)}
                onClick={() => perform(id, () => start(id))}
              >
                {labels.start}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                data-testid={`bot-suggestion-dismiss-${id}`}
                disabled={isPending(id)}
                onClick={() =>
                  perform(id, () =>
                    client.call("bot.suggestions.dismiss", {
                      suggestionId: id,
                    }),
                  )
                }
              >
                {labels.dismiss}
              </Button>
            </div>
          </article>
        )
      })}
    </Section>
  )
}
