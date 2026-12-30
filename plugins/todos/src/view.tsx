import type { HephClientContext } from "@heph/plugin-sdk/client"
import type { WorkTodo, WorkTodoStatus } from "@heph/protocol"
import {
  createTranslator,
  StatusBadge,
  type StatusKind,
  useKeyedMutation,
} from "@heph/ui"
import { useSyncExternalStore } from "react"

type Translate = ReturnType<typeof createTranslator>
class TaskMutationError extends Error {
  constructor(
    readonly taskId: string,
    cause: unknown,
  ) {
    super(String(cause), { cause })
  }
}

export function useView(ctx: HephClientContext, refresh: () => void) {
  const snapshot = useSyncExternalStore(
    ctx.workbench.subscribe,
    ctx.workbench.getSnapshot,
  )
  const t = createTranslator(snapshot.locale)
  const mutation = useKeyedMutation()
  const failure =
    mutation.error instanceof TaskMutationError ? mutation.error : undefined
  async function mutate(
    taskId: string,
    method: string,
    params: Record<string, unknown> | (() => Promise<Record<string, unknown>>),
  ) {
    const saved = await mutation
      .run(taskId, async () => {
        try {
          await ctx.rpc.call(
            method,
            typeof params === "function" ? await params() : params,
          )
          return true
        } catch (cause) {
          throw new TaskMutationError(taskId, cause)
        }
      })
      .catch(() => false)
    if (saved) refresh()
    return saved
  }
  return { ctx, snapshot, t, isPending: mutation.isPending, mutate, failure }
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
