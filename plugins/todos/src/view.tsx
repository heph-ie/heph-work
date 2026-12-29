import type {
  HephClientContext,
  ReadonlyWorkbenchSnapshot,
} from "@heph/plugin-sdk/client"
import type { WorkTodo, WorkTodoStatus } from "@heph/protocol"
import { IconButton, StatusBadge, type StatusKind } from "@heph/ui"
import type { LucideIcon } from "lucide-react"
import { useCallback, useEffect, useState, useSyncExternalStore } from "react"

export function translate(snapshot: ReadonlyWorkbenchSnapshot) {
  return (en: string, zh: string) => (snapshot.locale === "zh-CN" ? zh : en)
}
type Translate = ReturnType<typeof translate>
export function useLive<T>(load: () => Promise<T>) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState("")
  const [revision, setRevision] = useState(0)
  const refresh = useCallback(() => setRevision((v) => v + 1), [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh cancels stale requests and restarts polling following a mutation
  useEffect(() => {
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const result = await load()
        if (!disposed) {
          setData(result)
          setError("")
        }
      } catch (e) {
        if (!disposed) setError(String(e))
      }
      if (!disposed) timer = setTimeout(poll, 5000)
    }
    void poll()
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [load, revision])
  return { data, error, refresh }
}

export function useView(ctx: HephClientContext, refresh: () => void) {
  const snapshot = useSyncExternalStore(
    ctx.workbench.subscribe,
    ctx.workbench.getSnapshot,
  )
  const t = translate(snapshot)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  async function mutate(method: string, params: unknown) {
    if (pending) return
    setPending(true)
    setError("")
    try {
      await ctx.rpc.call(method, params)
      refresh()
      return true
    } catch (e) {
      setError(String(e))
    } finally {
      setPending(false)
    }
  }
  return { snapshot, t, pending, mutate, error }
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

export function Metadata({
  item,
  snapshot,
}: {
  item: WorkTodo
  snapshot: ReadonlyWorkbenchSnapshot
}) {
  const t = translate(snapshot)
  return (
    <div className="htd-meta">
      <span>
        {snapshot.workspaces.find((w) => w.id === item.workspaceId)?.name ??
          item.workspaceId}
      </span>
      <span>
        {snapshot.agents.find((a) => a.id === item.agentProfileId)?.name ??
          item.agentProfileId ??
          t("Unassigned", "未分配")}
      </span>
      <span>
        {item.isolation === "worktree" &&
        item.threadId &&
        !item.worktreeId &&
        item.sourceRef?.startsWith("Non-Git workspace.")
          ? t("Shared · non-Git", "共享 · 非 Git")
          : item.isolation === "worktree"
            ? t("Worktree", "工作树")
            : t("Shared", "共享")}
      </span>
    </div>
  )
}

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
