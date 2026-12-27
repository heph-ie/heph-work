import { Code2, ExternalLink, FolderOpen, Terminal } from "lucide-react"
import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { DropdownMenu } from "../primitives/DropdownMenu.js"
import type { DaemonRpcClient, ExternalAppInfo } from "../rpc-client.js"

const appLists = new WeakMap<
  DaemonRpcClient,
  { url: string; apps: Promise<ExternalAppInfo[]> }
>()

function availableApps(client: DaemonRpcClient) {
  const cached = appLists.get(client)
  if (cached && cached.url === client.url) return cached.apps
  const apps = Promise.resolve()
    .then(() => client.workspaceListExternalApps())
    .then((result) => result.filter((app) => app.available))
    .catch(() => {
      if (appLists.get(client)?.apps === apps) appLists.delete(client)
      return []
    })
  appLists.set(client, { url: client.url, apps })
  return apps
}

export function useOpenInItems() {
  const { client, t, toast } = useApp()
  const [apps, setApps] = useState<ExternalAppInfo[]>([])
  useEffect(() => {
    let active = true
    setApps([])
    availableApps(client).then((result) => {
      if (active) setApps(result)
    })
    return () => {
      active = false
    }
  }, [client, client.url])

  return ({
    workspaceId,
    threadId,
    path,
    project,
  }: {
    workspaceId: string
    threadId?: string
    path?: string
    project?: boolean
  }) =>
    apps.map(({ id, label }, index) => {
      const Icon =
        id === "finder" ? FolderOpen : id === "terminal" ? Terminal : Code2
      return {
        id,
        label: project ? t.filesDrawer.openInApp(label) : label,
        separatorBefore: project && index === 0,
        icon: <Icon aria-hidden size={14} />,
        onSelect: () => {
          client
            .workspaceOpenIn({
              workspaceId,
              ...(threadId ? { threadId } : {}),
              ...(path ? { path } : {}),
              app: id,
            })
            .catch((reason) =>
              toast.show({
                title:
                  reason instanceof Error ? reason.message : t.requestFailed,
                tone: "fail",
              }),
            )
        },
      }
    })
}

export function OpenInMenu({
  workspaceId,
  threadId,
  path,
  compact,
  testId,
}: {
  workspaceId: string
  threadId?: string
  path?: string
  compact?: boolean
  testId?: string
}) {
  const labels = useApp().t.filesDrawer
  const openInItems = useOpenInItems()
  const items = openInItems({ workspaceId, threadId, path })
  const style =
    "inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-md px-1.5 text-xs text-ink-secondary enabled:hover:bg-hover disabled:opacity-40"
  const trigger = (
    <span className="inline-flex items-center gap-1" title={labels.openIn}>
      <ExternalLink aria-hidden size={15} />
      {!compact && labels.openIn}
    </span>
  )
  if (!items.length)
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
      items={items}
    />
  )
}
