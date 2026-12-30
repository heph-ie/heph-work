import type { HephClientContext } from "@heph/plugin-sdk/client"
import type { WorkTodo, WorkTodoStatus } from "@heph/protocol"
import {
  createTranslator,
  IconButton,
  StatusBadge,
  type StatusKind,
  useKeyedMutation,
} from "@heph/ui"
import type { LucideIcon } from "lucide-react"
import { useSyncExternalStore } from "react"

type Translate = ReturnType<typeof createTranslator>
export function useView(ctx: HephClientContext, refresh: () => void) {
  const snapshot = useSyncExternalStore(
    ctx.workbench.subscribe,
    ctx.workbench.getSnapshot,
  )
  const t = createTranslator(snapshot.locale)
  const mutation = useKeyedMutation()
  const pending = mutation.isPending("board")
  const error = mutation.error === undefined ? "" : String(mutation.error)
  async function mutate(
    method: string,
    params: Record<string, unknown> | (() => Promise<Record<string, unknown>>),
  ) {
    const saved = await mutation
      .run("board", async () => {
        await ctx.rpc.call(
          method,
          typeof params === "function" ? await params() : params,
        )
        return true
      })
      .catch(() => false)
    if (saved) refresh()
    return saved
  }
  return { ctx, snapshot, t, pending, mutate, error }
}
export function Action({
  label,
  icon: Icon,
  run,
  disabled,
}: {
  label: string
  icon: LucideIcon
  run: () => void
  disabled?: boolean
}) {
  return (
    <IconButton
      size="icon-sm"
      variant="ghost"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={run}
    >
      <Icon size={15} aria-hidden />
    </IconButton>
  )
}

export type CreateDraft = Partial<
  Pick<
    WorkTodo,
    "title" | "prompt" | "workspaceId" | "sourceChannelId" | "sourceThreadId"
  >
>

const statuses: Record<WorkTodoStatus, [StatusKind, string, string]> = {
  backlog: ["idle", "Backlog", "待处理"],
  running: ["running", "Running…", "执行中"],
  review: ["needs-you", "Ready for review", "待审阅"],
  done: ["done", "Done", "已完成"],
  failed: ["failed", "Failed", "失败"],
  cancelled: ["idle", "Cancelled", "已取消"],
}
function statusLabel(status: WorkTodoStatus, t: Translate) {
  const [, en, zh] = statuses[status]
  return t(en, zh)
}
export function Badge({ status, t }: { status: WorkTodoStatus; t: Translate }) {
  return (
    <StatusBadge kind={statuses[status][0]} label={statusLabel(status, t)} />
  )
}

export async function openThread(
  ctx: HephClientContext,
  item: { channelId?: string; threadId?: string },
) {
  if (!item.channelId || !item.threadId) return
  try {
    await ctx.actions.invoke("workbench.hydrate")
    ctx.nav.openThread(item.channelId, item.threadId)
  } catch (e) {
    ctx.toast.show({ tone: "fail", title: String(e) })
  }
}
