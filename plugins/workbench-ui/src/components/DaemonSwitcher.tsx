import { Button, Dialog, Field, Input } from "@heph/ui"
import { useId, useState } from "react"
import { useApp } from "../app-context.js"
import { isImeCompositionKey } from "../lib/ime.js"

/**
 * Single-Daemon switching dialog (Red Line #7: one window, one daemon).
 * URL + Bearer Token direct connect to the local or a remote daemon;
 * switching tears down the old socket and clears ephemeral caches via
 * `DaemonRpcClient.switchDaemon`.
 */
export function DaemonSwitcher({
  onClose,
  onSaved,
}: {
  onClose: () => void
  onSaved?: () => void
}) {
  const formId = useId()
  const { client, toast, t } = useApp()
  const [url, setUrl] = useState("")
  const [token, setToken] = useState("")
  const [label, setLabel] = useState("")

  return (
    <Dialog
      open
      closeLabel={t.close}
      size="sm"
      onClose={onClose}
      title={
        // A dialog title must not introduce a second page banner.
        <span
          ref={(node) => {
            node?.closest("header")?.setAttribute("role", "presentation")
          }}
        >
          {t.daemonSwitch}
        </span>
      }
      description={t.connectHint}
      footer={
        <>
          <Button onClick={onClose} size="sm" variant="ghost">
            {t.cancel}
          </Button>
          <Button size="sm" form={formId} type="submit" variant="primary">
            {t.connect}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (url.trim() === "" || token.trim() === "") {
            return
          }
          try {
            client.switchDaemon({
              url: url.trim(),
              token: token.trim(),
              label: label.trim() || undefined,
            })
          } catch {
            toast.show({ title: t.requestFailed, tone: "fail" })
            return
          }
          onSaved?.()
          onClose()
        }}
        onKeyDownCapture={(event) => {
          // CJK IME guard (Red Line #6): Safari fires implicit form
          // submit on an IME-confirm Enter — swallow it.
          if (event.key === "Enter" && isImeCompositionKey(event)) {
            event.preventDefault()
          }
        }}
      >
        <Field label={t.daemonUrl}>
          <Input
            onChange={(event) => setUrl(event.target.value)}
            placeholder="http://127.0.0.1:8787"
            value={url}
          />
        </Field>
        <Field label={t.daemonToken}>
          <Input
            autoComplete="off"
            className="font-mono"
            onChange={(event) => setToken(event.target.value)}
            type="password"
            value={token}
          />
        </Field>
        <Field label={t.daemonLabel}>
          <Input
            onChange={(event) => setLabel(event.target.value)}
            value={label}
          />
        </Field>
      </form>
    </Dialog>
  )
}
