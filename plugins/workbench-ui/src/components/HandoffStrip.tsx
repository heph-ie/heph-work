import { useApp } from "../app-context.js"
import { AgentIcon } from "../primitives/AgentIcon.js"

/**
 * Inline handoff strip (`.handoff-strip`): `@a → @b` chain
 * rendered from message hop metadata within one root request.
 */
export function HandoffStrip({
  chain,
}: {
  chain: readonly {
    fromAgentId: string
    fromLabel: string
    toAgentId: string
    toLabel: string
  }[]
}) {
  const { t } = useApp()
  if (chain.length === 0) {
    return null
  }
  return (
    <div
      className="my-1.5 flex items-center justify-between gap-3 rounded-[8px] bg-tray px-3 py-2 text-[12px] shadow-[inset_0_0_0_0.5px_var(--border-hairline)]"
      data-testid="handoff-strip"
    >
      <div className="flex flex-wrap items-center gap-1.5 font-medium text-ink-primary">
        {chain.map((hop, index) => (
          <span
            className="inline-flex items-center gap-1.5"
            // biome-ignore lint/suspicious/noArrayIndexKey: hop chains can repeat pairs
            key={`${hop.fromAgentId}-${hop.toAgentId}-${index}`}
          >
            <AgentIcon
              agentId={hop.fromAgentId}
              label={hop.fromLabel}
              size="14"
            />
            <span>{hop.fromLabel}</span>
            <span aria-hidden className="text-ink-muted">
              →
            </span>
            <AgentIcon agentId={hop.toAgentId} label={hop.toLabel} size="14" />
            <span>{hop.toLabel}</span>
          </span>
        ))}
      </div>
      <span className="shrink-0 text-ink-muted">{t.handoff}</span>
    </div>
  )
}
