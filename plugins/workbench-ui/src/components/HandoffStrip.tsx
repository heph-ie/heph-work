import { ArrowRight } from "lucide-react"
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
  if (chain.length === 0) {
    return null
  }
  return (
    <div
      className="mb-1.5 flex min-w-0 items-center gap-2 text-xs text-ink-muted"
      data-testid="handoff-strip"
    >
      {chain.map((hop, index) => (
        <span
          className="inline-flex min-w-0 items-center gap-1.5 rounded-full bg-subtle px-2 py-0.5"
          // biome-ignore lint/suspicious/noArrayIndexKey: hop chains can repeat pairs
          key={`${hop.fromAgentId}-${hop.toAgentId}-${index}`}
        >
          <AgentIcon
            agentId={hop.fromAgentId}
            label={hop.fromLabel}
            size="14"
          />
          <span className="truncate" title={hop.fromLabel}>
            {hop.fromLabel}
          </span>
          <ArrowRight aria-hidden className="shrink-0" size={13} />
          <span className="truncate" title={hop.toLabel}>
            {hop.toLabel}
          </span>
        </span>
      ))}
    </div>
  )
}
