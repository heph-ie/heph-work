import { Button, Dialog } from "@heph/ui"
import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { getDesktopBridge } from "../lib/desktop.js"
import { isDelegatedTaskActive } from "../lib/thread-activity.js"

function ActiveTaskNote() {
  const { stores, t } = useApp()
  const turns = useStore(stores.turn)
  const tasks = useStore(stores.delegatedTask)
  const holds = useStore(stores.activeHolds)
  const busy =
    holds.length > 0 ||
    turns.some(({ status }) =>
      ["running", "queued", "waiting_gate"].includes(status),
    ) ||
    tasks.some(({ status }) => isDelegatedTaskActive(status))
  return busy ? (
    <p role="status" className="mb-3 text-label text-ink-secondary">
      {t.desktopClose.active}
    </p>
  ) : null
}

export function DesktopCloseDialog() {
  const bridge = getDesktopBridge()
  const { t, toast } = useApp()
  const labels = t.desktopClose
  const [request, setRequest] = useState<string | null>(null)
  const [remember, setRemember] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(
    () =>
      bridge?.onCloseRequested?.((id) => {
        // A null ID withdraws the request when the native fallback takes over.
        setRequest(id)
        setRemember(false)
        setBusy(false)
      }),
    [bridge],
  )
  useEffect(() => {
    if (!request || !bridge) return
    // Acknowledge only after React has committed the dialog.
    void bridge.acknowledgeClose(request).catch(() => {
      setRequest((current) => (current === request ? null : current))
    })
  }, [bridge, request])

  if (!bridge || !request) return null
  const resolve = async (action: "cancel" | "minimize" | "quit") => {
    if (busy) return
    setBusy(true)
    try {
      await bridge.resolveClose(
        request,
        action,
        action !== "cancel" && remember,
      )
      setRequest((current) => (current === request ? null : current))
    } catch (error) {
      setBusy(false)
      toast.show({ tone: "fail", title: String(error) })
    }
  }
  return (
    <Dialog
      open
      size={560}
      title={labels.title}
      description={labels.description}
      closeLabel={t.close}
      dismissible={!busy}
      onClose={() => void resolve("cancel")}
      onEnter={() => void resolve("minimize")}
      footer={
        <>
          <Button
            disabled={busy}
            variant="ghost"
            onClick={() => void resolve("cancel")}
          >
            {t.cancel}
          </Button>
          <Button
            disabled={busy}
            variant="destructive"
            onClick={() => void resolve("quit")}
          >
            {labels.quit}
          </Button>
          <Button
            disabled={busy}
            variant="primary"
            onClick={() => void resolve("minimize")}
          >
            {labels.minimize}
          </Button>
        </>
      }
    >
      <ActiveTaskNote />
      <label className="inline-flex cursor-pointer items-center gap-2">
        <input
          className="accent-ink-primary"
          type="checkbox"
          checked={remember}
          disabled={busy}
          onChange={(event) => setRemember(event.currentTarget.checked)}
        />
        {labels.remember}
      </label>
    </Dialog>
  )
}
