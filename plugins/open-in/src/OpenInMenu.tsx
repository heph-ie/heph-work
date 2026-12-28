import type {
  FileActionTarget,
  HephClientContext,
} from "@heph/plugin-sdk/client"
import { DropdownMenu } from "@heph/ui"
import { Code2, ExternalLink, FolderOpen, Terminal } from "lucide-react"
import { useSyncExternalStore } from "react"

export interface ExternalApp {
  id: string
  label: string
  available: boolean
}

export function openItems(
  ctx: HephClientContext,
  apps: ExternalApp[],
  { workspaceId, threadId, path }: FileActionTarget,
  project = false,
) {
  const chinese = ctx.workbench.getSnapshot().locale === "zh-CN"
  return apps.map(({ id, label }) => {
    const Icon =
      id === "finder" ? FolderOpen : id === "terminal" ? Terminal : Code2
    const name =
      chinese && label === "Finder"
        ? "访达"
        : chinese && label === "Terminal"
          ? "终端"
          : label
    return {
      id,
      label: project ? (chinese ? `在${name}中打开` : `Open in ${name}`) : name,
      icon: <Icon aria-hidden size={14} />,
      async onSelect() {
        try {
          await ctx.rpc.call("workspace.openIn", {
            workspaceId,
            threadId,
            ...(path ? { path } : {}),
            app: id,
          })
        } catch (reason) {
          ctx.toast.show({
            tone: "fail",
            title:
              reason instanceof Error
                ? reason.message
                : chinese
                  ? "请求失败"
                  : "Request failed",
          })
        }
      },
    }
  })
}

export function OpenInMenu({
  ctx,
  apps,
  target,
}: {
  ctx: HephClientContext
  apps: ExternalApp[]
  target: FileActionTarget
}) {
  const locale = useSyncExternalStore(
    ctx.workbench.subscribe,
    () => ctx.workbench.getSnapshot().locale,
  )
  const label = locale === "zh-CN" ? "在外部打开" : "Open in"
  const trigger = (
    <span title={label}>
      <ExternalLink aria-hidden size={15} />
      {!target.compact && label}
    </span>
  )
  if (!apps.length)
    return (
      <button
        type="button"
        disabled
        className="heph-open-in"
        data-testid={target.testId}
        aria-label={label}
        title={locale === "zh-CN" ? "无可用应用" : "No available apps"}
      >
        {trigger}
      </button>
    )
  return (
    <DropdownMenu
      align="right"
      ariaLabel={label}
      triggerTestId={target.testId}
      triggerClassName="heph-open-in"
      trigger={trigger}
      items={openItems(ctx, apps, target)}
    />
  )
}
