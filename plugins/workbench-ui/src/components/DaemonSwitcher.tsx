import { useState } from "react"
import { useApp } from "../app-context.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { Button } from "../primitives/Button.js"

/**
 * Single-Daemon switching dialog (Red Line #7: one window, one daemon).
 * URL + Bearer Token direct connect to the local or a remote daemon;
 * switching tears down the old socket and clears ephemeral caches via
 * `DaemonRpcClient.switchDaemon`.
 */
export function DaemonSwitcher({ onClose }: { onClose: () => void }) {
  const { client, t } = useApp()
  const [url, setUrl] = useState("")
  const [token, setToken] = useState("")
  const [label, setLabel] = useState("")

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: modal backdrop
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/20"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
      role="presentation"
    >
      <form
        className="w-[420px] rounded-[var(--r-sheet)] bg-surface p-5 shadow-sheet"
        onSubmit={(event) => {
          event.preventDefault()
          if (url.trim() === "" || token.trim() === "") {
            return
          }
          client.switchDaemon({
            url: url.trim(),
            token: token.trim(),
            label: label.trim() || undefined,
          })
          onClose()
        }}
        onKeyDown={(event) => {
          // CJK IME guard (Red Line #6): Safari fires implicit form
          // submit on an IME-confirm Enter — swallow it.
          if (event.key === "Enter" && isImeCompositionKey(event)) {
            event.preventDefault()
          }
        }}
      >
        <div className="pb-1 text-[14px] font-semibold text-ink-primary">
          {t.daemonSwitch}
        </div>
        <div className="pb-3 text-[12px] text-ink-muted">{t.connectHint}</div>
        <label className="block pb-2 text-[12px] text-ink-secondary">
          {t.daemonUrl}
          <input
            className="mt-1 h-8 w-full rounded-[var(--r-md)] bg-canvas px-2.5 text-[13px] text-ink-primary outline-none placeholder:text-ink-placeholder"
            onChange={(event) => setUrl(event.target.value)}
            placeholder="http://127.0.0.1:8787"
            value={url}
          />
        </label>
        <label className="block pb-2 text-[12px] text-ink-secondary">
          {t.daemonToken}
          <input
            autoComplete="off"
            className="mt-1 h-8 w-full rounded-[var(--r-md)] bg-canvas px-2.5 font-mono text-[13px] text-ink-primary outline-none"
            onChange={(event) => setToken(event.target.value)}
            type="password"
            value={token}
          />
        </label>
        <label className="block pb-4 text-[12px] text-ink-secondary">
          {t.daemonLabel}
          <input
            className="mt-1 h-8 w-full rounded-[var(--r-md)] bg-canvas px-2.5 text-[13px] text-ink-primary outline-none"
            onChange={(event) => setLabel(event.target.value)}
            value={label}
          />
        </label>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} size="sm" variant="ghost">
            {t.cancel}
          </Button>
          <Button size="sm" type="submit" variant="primary">
            {t.connect}
          </Button>
        </div>
      </form>
    </div>
  )
}
