import { Button, useAsyncResource } from "@heph/ui"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { desktopForEndpoint } from "../lib/desktop.js"

export function DaemonUpdateNotice({
  inSettings = false,
}: {
  inSettings?: boolean
}) {
  const { stores, t, navigate } = useApp()
  const { endpoint } = useStore(stores.daemon)
  const check =
    endpoint && desktopForEndpoint(endpoint.url)?.daemonUpdatePending
  const pending = useAsyncResource(async () => check?.(), {
    enabled: Boolean(check),
    key: endpoint?.url,
  })
  if (!pending.data) return null
  return inSettings ? (
    <p role="status" className="px-4 py-2 text-status-warn-fg">
      {t.daemonUpdatePending}
    </p>
  ) : (
    <Button
      size="sm"
      variant="ghost"
      className="shrink-0 text-status-warn-fg"
      onClick={() => navigate({ kind: "settings-daemon" })}
    >
      {t.daemonUpdatePending}
    </Button>
  )
}
