import type {
  HephClientContext,
  ReadonlyWorkbenchSnapshot,
} from "@heph/plugin-sdk/client"
import type { Automation, AutomationRunStatus } from "@heph/protocol"
import { isProjectWorkspace } from "@heph/protocol"
import {
  ConfirmDialog,
  createTranslator,
  IconButton,
  Select,
  StatusBadge,
  type StatusKind,
  useKeyedMutation,
} from "@heph/ui"
import type { LucideIcon } from "lucide-react"
import { type ReactNode, useState, useSyncExternalStore } from "react"

export type Translate = ReturnType<typeof createTranslator>

export function useView(ctx: HephClientContext, refresh: () => void) {
  const snapshot = useSyncExternalStore(
    ctx.workbench.subscribe,
    ctx.workbench.getSnapshot,
  )
  const t = createTranslator(snapshot.locale)
  const [workspace, setWorkspace] = useState("")
  const [deleting, setDeleting] = useState<Automation>()
  const { run, isPending, error } = useKeyedMutation()
  async function mutate(
    method: string,
    params: { id: string; patch?: Partial<Automation> },
  ) {
    const changed = await run(params.id, async () => {
      await ctx.rpc.call(method, params)
      return true
    }).catch(() => false)
    if (changed) refresh()
  }
  const filter = (
    <Select
      size="sm"
      variant="subtle"
      ariaLabel={t("Filter workspace", "筛选工作区")}
      value={workspace}
      options={[
        { value: "", label: t("All workspaces", "所有工作区") },
        ...snapshot.workspaces
          .filter(isProjectWorkspace)
          .map((w) => ({ value: w.id, label: w.name })),
      ]}
      onChange={setWorkspace}
    />
  )
  const confirmation = deleting && (
    <ConfirmDialog
      open
      tone="danger"
      title={t("Delete automation?", "删除自动化？")}
      description={deleting.name}
      closeLabel={t("Close", "关闭")}
      cancelLabel={t("Cancel", "取消")}
      confirmLabel={t("Delete", "删除")}
      pending={isPending(deleting.id)}
      onCancel={() => setDeleting(undefined)}
      onConfirm={() => {
        void mutate("automations.delete", { id: deleting.id })
        setDeleting(undefined)
      }}
    />
  )
  return {
    snapshot,
    t,
    workspace,
    filter,
    confirmation,
    setDeleting,
    isPending,
    mutate,
    error,
  }
}

export function Action({
  label,
  icon: Icon,
  run,
  disabled,
  expanded,
}: {
  label: string
  icon: LucideIcon
  run: () => void
  disabled?: boolean
  expanded?: boolean
}) {
  return (
    <IconButton
      size="icon-sm"
      variant="ghost"
      title={label}
      aria-label={label}
      aria-expanded={expanded}
      disabled={disabled}
      onClick={run}
    >
      <Icon size={15} aria-hidden />
    </IconButton>
  )
}

export function Metadata({
  ctx,
  item,
  snapshot,
}: {
  ctx: HephClientContext
  item: Automation
  snapshot: ReadonlyWorkbenchSnapshot
}) {
  const t = createTranslator(snapshot.locale)
  const agent = snapshot.agents.find((a) => a.id === item.agentProfileId)
  return (
    <div className="ha-meta">
      <span>
        {snapshot.workspaces.find((w) => w.id === item.workspaceId)?.name ??
          item.workspaceId}
      </span>
      <span className="ha-assignee">
        {agent && (ctx.ui.agentAvatar(agent) as ReactNode)}
        {agent?.name ?? t("Unassigned", "未分配")}
      </span>
      {item.model && <span title={item.model}>{item.model}</span>}
      <span>
        {item.isolation === "worktree"
          ? t("Worktree", "工作树")
          : t("Shared", "共享")}
      </span>
    </div>
  )
}

type Status = AutomationRunStatus
const statuses: Record<Status, [StatusKind, string, string]> = {
  queued: ["queued", "Queued", "排队中"],
  running: ["running", "Running", "运行中"],
  completed: ["done", "Completed", "已完成"],
  failed: ["failed", "Failed", "失败"],
  cancelled: ["idle", "Cancelled", "已取消"],
  skipped_precheck: ["needs-you", "Skipped", "已跳过"],
}
export function statusLabel(status: Status, t: Translate) {
  const [, en, zh] = statuses[status]
  return t(en, zh)
}
export function Badge({ status, t }: { status: Status; t: Translate }) {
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
