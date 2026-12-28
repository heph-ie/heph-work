import type { AgentAvatar as AgentAvatarModel } from "@heph/protocol"
import { FileDiff } from "lucide-react"
import { useApp } from "../app-context.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import { StatusBadge, type StatusKind } from "../primitives/StatusBadge.js"

export interface ChildWorktreeCardData {
  threadId: string
  title: string
  agentId: string
  agentLabel: string
  avatar?: AgentAvatarModel
  workspaceId?: string
  channelId?: string
  status: StatusKind
  /** Bound worktree directory (shown as `wt/…`); undefined when read-only. */
  worktreePath?: string
}

/**
 * Compact single-line worktree task stack (`.task-stack` /
 * `.task-row`): spawned writer fan-outs with `AgentAvatar sm` + ACP corner
 * badge, title, mono worktree subtext, status badge, and `Open Diff` shortcut.
 */
export function ChildWorktreeCards({
  cards,
}: {
  cards: readonly ChildWorktreeCardData[]
}) {
  const { t, setInspector } = useApp()
  const statusLabel = {
    running: t.running,
    "needs-you": t.waitingGate,
    done: t.done,
    failed: t.failed,
    queued: t.queued,
    idle: t.idle,
  }
  if (cards.length === 0) {
    return null
  }
  return (
    <div className="my-2 overflow-hidden rounded-[10px] bg-surface shadow-hairline">
      {cards.map((card) => (
        <div
          className="flex items-center justify-between gap-3 border-b border-hairline px-3.5 py-2.5 transition-colors last:border-b-0 hover:bg-subtle"
          data-testid={`child-worktree-card-${card.threadId}`}
          key={card.threadId}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {card.agentId !== "?" ? (
              <AgentAvatar
                avatar={card.avatar}
                name={card.agentLabel || card.agentId}
                providerId={card.agentId}
                size="sm"
              />
            ) : null}
            <div className="min-w-0">
              <div className="truncate text-[13px] font-medium text-ink-primary">
                {card.title}
              </div>
              {card.worktreePath ? (
                <div className="truncate font-mono text-[12px] text-ink-muted">
                  wt/{card.worktreePath.split("/").pop()}
                </div>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2.5">
            <StatusBadge kind={card.status} label={statusLabel[card.status]} />
            {card.worktreePath ? (
              <Button
                aria-label={t.openDiff}
                title={t.openDiff}
                onClick={() =>
                  setInspector({
                    kind: "diff",
                    worktreePath: card.worktreePath as string,
                    title: card.title,
                    threadId: card.threadId,
                    workspaceId: card.workspaceId,
                    channelId: card.channelId,
                  })
                }
                size="icon-sm"
                variant="ghost"
              >
                <FileDiff aria-hidden size={15} />
              </Button>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  )
}
