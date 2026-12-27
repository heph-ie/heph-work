import { Code2, ExternalLink, FolderOpen, Terminal } from "lucide-react"
import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { DropdownMenu } from "../primitives/DropdownMenu.js"
import type { ExternalAppInfo } from "../rpc-client.js"

export function OpenInMenu({
  workspaceId,
  path,
  compact,
  testId,
}: {
  workspaceId: string
  path?: string
  compact?: boolean
  testId?: string
}) {
  const { client, t, toast } = useApp()
  const labels = t.filesDrawer
  const [apps, setApps] = useState<ExternalAppInfo[]>([])
  useEffect(() => {
    let active = true
    client.workspaceListExternalApps().then(
      (result) => {
        if (active) setApps(result.filter((app) => app.available))
      },
      () => {
        if (active) setApps([])
      },
    )
    return () => {
      active = false
    }
  }, [client])
  const style =
    "inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-md px-1.5 text-xs text-ink-secondary enabled:hover:bg-hover disabled:opacity-40"
  const trigger = (
    <span className="inline-flex items-center gap-1" title={labels.openIn}>
      <ExternalLink aria-hidden size={15} />
      {!compact && labels.openIn}
    </span>
  )
  if (!apps.length)
    return (
      <button
        type="button"
        disabled
        className={style}
        data-testid={testId}
        aria-label={labels.openIn}
        title={labels.unavailableApp}
      >
        {trigger}
      </button>
    )
  return (
    <DropdownMenu
      align="right"
      ariaLabel={labels.openIn}
      triggerTestId={testId}
      triggerClassName={style}
      trigger={trigger}
      items={apps.map(({ id, label }) => {
        const Icon =
          id === "finder" ? FolderOpen : id === "terminal" ? Terminal : Code2
        return {
          id,
          label,
          icon: <Icon aria-hidden size={14} />,
          onSelect: () => {
            client
              .workspaceOpenIn({ workspaceId, path, app: id })
              .catch((reason) =>
                toast.show({
                  title:
                    reason instanceof Error ? reason.message : t.requestFailed,
                  tone: "fail",
                }),
              )
          },
        }
      })}
    />
  )
}
