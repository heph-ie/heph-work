import {
  Button,
  Field,
  Input,
  SegmentedControl,
  SettingsCard,
  SettingsRow,
  StatusBadge,
  type StatusKind,
  SurfaceCard,
} from "@heph/ui"
import { Copy, RefreshCw, RotateCw } from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { useAsyncResource } from "../lib/async-resource.js"
import { getDesktopBridge } from "../lib/desktop.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { useDangerConfirm } from "../lib/useDangerConfirm.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import type { ConnectionState } from "../stores.js"
import { SettingsPage } from "./SettingsPreferencesView.js"
import { showSettingsSaved } from "./settings-saved.js"

export function SettingsDaemonView() {
  const { stores, t, client } = useApp()
  const [restarting, setRestarting] = useState(false)
  const [error, setError] = useState("")
  async function restart() {
    setRestarting(true)
    setError("")
    try {
      if (!(await requestDaemonRestart(client, daemon.endpoint?.url)))
        setError(t.manualRestart)
    } catch (cause) {
      setError(String(cause))
    } finally {
      setRestarting(false)
    }
  }
  const daemon = useStore(stores.daemon)
  const [switcherOpen, setSwitcherOpen] = useState(false)

  function statusMeta(state: ConnectionState): {
    kind: StatusKind
    label: string
  } {
    switch (state) {
      case "online":
        return { kind: "done", label: t.daemonOnline }
      case "connecting":
        return { kind: "running", label: t.daemonConnecting }
      case "switching":
        return { kind: "running", label: t.daemonSwitching }
      case "auth_failed":
        return { kind: "failed", label: t.daemonAuthFailed }
      case "offline":
        return { kind: "failed", label: t.daemonOffline }
      case "closed":
        return { kind: "idle", label: t.daemonClosed }
      default:
        return { kind: "idle", label: t.daemonIdle }
    }
  }

  const badge = statusMeta(daemon.state)

  return (
    <SettingsPage
      layout="form"
      id="settings-daemon-view"
      title={t.system}
      actions={
        <Button
          data-testid="settings-daemon-switch-button"
          aria-expanded={switcherOpen}
          onClick={() => setSwitcherOpen(!switcherOpen)}
          size="sm"
          variant="secondary"
        >
          {t.daemonSwitch}
        </Button>
      }
    >
      <SettingsCard title={t.daemon}>
        <SettingsRow label={t.connectionStatus}>
          <span data-testid="daemon-status-badge">
            <StatusBadge kind={badge.kind} label={badge.label} />
          </span>
          <Button
            data-testid="restart-daemon-button"
            loading={restarting}
            disabled={restarting || daemon.state !== "online"}
            onClick={() => void restart()}
            size="icon-sm"
            aria-label={t.restartDaemon}
            title={t.restartDaemon}
            variant="secondary"
          >
            <RotateCw size={14} />
          </Button>
        </SettingsRow>
        {error && (
          <p role="alert" className="p-3 text-status-fail-fg">
            {error}
          </p>
        )}
        {daemon.endpoint?.label ? (
          <SettingsRow label={t.daemonLabel}>
            <span className="text-[13px] font-medium text-ink-primary">
              {daemon.endpoint.label}
            </span>
          </SettingsRow>
        ) : null}
        <SettingsRow label={t.endpointUrl}>
          <span
            className="truncate font-mono text-[12px] text-ink-primary"
            data-testid="daemon-endpoint-url"
          >
            {daemon.endpoint?.url ?? t.noEndpointConfigured}
          </span>
        </SettingsRow>
        {switcherOpen && (
          <DaemonConnectionForm onSaved={() => setSwitcherOpen(false)} />
        )}
      </SettingsCard>
      <Guardrails key={daemon.endpoint?.url} />

      <Diagnostics key={daemon.endpoint?.url} />
      {daemon.missedEvents ? (
        <div className="rounded-[var(--r-sm)] bg-status-warn px-3 py-2 text-[12px] text-status-warn-fg">
          {t.missedEvents}
        </div>
      ) : null}
    </SettingsPage>
  )
}

interface Stats {
  dbBytes: number
  attachmentsBytes: number
  attachmentsCount: number
  avatarsBytes: number
  avatarsCount: number
}
interface Entry {
  seq: number
  timestamp: string
  level: "info" | "warn" | "error"
  message: string
}
function size(bytes: number) {
  const unit = Math.min(
    4,
    Math.floor(Math.log(Math.max(1, bytes)) / Math.log(1024)),
  )
  return (
    (bytes / 1024 ** unit).toFixed(unit ? 1 : 0) +
    " " +
    ["B", "KiB", "MiB", "GiB", "TiB"][unit]
  )
}
function Diagnostics() {
  const confirm = useDangerConfirm()
  const { client, t } = useApp()
  const [paths, setPaths] = useState<{ homeDir: string; dbPath: string }>()
  const [stats, setStats] = useState<Stats>()
  const [feedback, setFeedback] = useState("")
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let active = true
    void client
      .call<{ homeDir: string; dbPath: string }>("daemon.info")
      .then((data) => {
        if (active && data?.homeDir) setPaths(data)
      })
      .catch(() => {})
    void client
      .call<Stats>("storage.stats")
      .then((data) => {
        if (active && data?.dbBytes != null) setStats(data)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [client])
  async function clear(all: boolean) {
    if (
      all &&
      !(await confirm(t.confirmClearAllAttachments, t.clearAllAttachments))
    )
      return
    setBusy(true)
    try {
      const { freedBytes } = await client.call<{ freedBytes: number }>(
        "storage.clearAttachments",
        { all },
      )
      setFeedback(t.storageFreed(size(freedBytes)))
      setStats(await client.call<Stats>("storage.stats"))
    } catch (error) {
      setFeedback(String(error))
    } finally {
      setBusy(false)
    }
  }
  const card = "grid min-w-0 gap-3 p-4"
  return (
    <>
      {paths && (
        <SurfaceCard className={card}>
          <h2 className="font-semibold">{t.dataPaths}</h2>
          {(
            [
              [t.homeDirectory, paths.homeDir],
              [t.databasePath, paths.dbPath],
            ] as const
          ).map(([label, path]) => (
            <div key={label} className="flex items-center gap-3">
              <span>{label}</span>
              <Input
                readOnly
                aria-label={label}
                className="flex-1 font-mono"
                value={path}
              />
              <Button
                size="icon-sm"
                aria-label={t.copy}
                title={t.copy}
                variant="ghost"
                onClick={() => void navigator.clipboard.writeText(path)}
              >
                <Copy size={14} />
              </Button>
            </div>
          ))}
        </SurfaceCard>
      )}
      {stats && (
        <SurfaceCard className={card}>
          <h2 className="font-semibold">{t.storageAndCache}</h2>
          {(
            [
              [t.databaseSize, stats.dbBytes],
              [
                `${t.attachmentsCache} (${t.filesChanged(stats.attachmentsCount)})`,
                stats.attachmentsBytes,
              ],
              [
                `${t.avatarsStorage} (${t.filesChanged(stats.avatarsCount)})`,
                stats.avatarsBytes,
              ],
            ] as const
          ).map(([label, bytes]) => (
            <div key={label} className="flex justify-between">
              {label}
              <code>{size(bytes)}</code>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={busy} onClick={() => void clear(false)}>
              {t.clearOrphanAttachments}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => void clear(true)}
            >
              {t.clearAllAttachments}
            </Button>
            <span role="status">{feedback}</span>
          </div>
        </SurfaceCard>
      )}
      <SurfaceCard className={card}>
        <LogBox />
      </SurfaceCard>
    </>
  )
}
function LogBox() {
  const { client, t } = useApp()
  const [level, setLevel] = useState<"all" | "warn" | "error">("all")
  const logs = useAsyncResource(
    useCallback(async () => {
      const data = await client.call<{ entries: Entry[] }>("daemon.logs", {
        level,
      })
      return data?.entries ?? []
    }, [client, level]),
  )
  const colors = {
    info: "bg-subtle text-ink-secondary",
    warn: "bg-status-warn text-status-warn-fg",
    error: "bg-status-fail text-status-fail-fg",
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto font-semibold">{t.daemonLogs}</h2>
        <SegmentedControl
          ariaLabel={t.daemonLogs}
          value={level}
          onChange={setLevel}
          options={[
            { label: t.logFilterAll, value: "all" },
            { label: t.logFilterWarn, value: "warn" },
            { label: t.logFilterError, value: "error" },
          ]}
        />
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t.refresh}
          title={t.refresh}
          onClick={() => void logs.refresh()}
        >
          <RefreshCw size={14} />
        </Button>
      </div>
      {logs.status === "failed" ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 text-status-fail-fg"
        >
          <span className="break-words">
            {t.daemonLogsFailed} · {String(logs.error)}
          </span>
          <Button size="sm" onClick={() => void logs.refresh()}>
            {t.retry}
          </Button>
        </div>
      ) : (
        <div className="max-h-[280px] overflow-auto rounded-lg bg-canvas p-3 font-mono text-[11px]">
          {!logs.data
            ? t.loading
            : logs.data.length === 0
              ? "—"
              : logs.data.map((row) => (
                  <div key={row.seq} className="flex items-start gap-2 py-1">
                    <time className="text-ink-muted">{row.timestamp}</time>
                    <span className={`rounded px-1 ${colors[row.level]}`}>
                      {row.level}
                    </span>
                    <span className="whitespace-pre-wrap break-all">
                      {row.message}
                    </span>
                  </div>
                ))}
        </div>
      )}
    </>
  )
}
export function DaemonConnectionForm({ onSaved }: { onSaved?: () => void }) {
  const { client, toast, t } = useApp()
  const [url, setUrl] = useState("")
  const [token, setToken] = useState("")
  const [label, setLabel] = useState("")

  return (
    <form
      data-testid="daemon-connection-form"
      className="space-y-3 p-4"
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
        setToken("")
        showSettingsSaved(toast, t.saved)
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
      <Button
        size="sm"
        type="submit"
        variant="primary"
        disabled={!url.trim() || !token.trim()}
      >
        {t.connect}
      </Button>
    </form>
  )
}
export async function requestDaemonRestart(
  client: DaemonRpcClient,
  endpoint?: string,
) {
  const bridge = getDesktopBridge()
  if (
    bridge?.restartDaemon &&
    (!endpoint || new URL(endpoint).origin === window.location.origin)
  ) {
    const resume = client.pauseForRestart()
    try {
      await bridge.restartDaemon()
      return true
    } catch (error) {
      resume()
      throw error
    }
  }
  const result = await client.call<{ restarting: boolean; pid?: number }>(
    "daemon.restart",
    {},
  )
  if (result.restarting && result.pid) {
    // One health probe loop owns reconnection while the server replaces itself.
    const resume = client.pauseForRestart()
    const deadline = Date.now() + 60_000
    let delay = 1500
    while (Date.now() + 500 < deadline) {
      await new Promise((resolve) => setTimeout(resolve, delay))
      delay = 500
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const health = await Promise.race([
          client.call<{ status?: string; pid?: number }>("daemon.health"),
          new Promise<null>((resolve) => {
            timer = setTimeout(
              () => resolve(null),
              Math.min(2000, deadline - Date.now()),
            )
          }),
        ])
        if (
          health?.status === "ok" &&
          health.pid &&
          health.pid !== result.pid
        ) {
          window.location.reload()
          return true
        }
      } catch {
        // The endpoint may be unavailable while heph-workd starts.
      } finally {
        clearTimeout(timer)
      }
    }
    resume()
  }

  return false
}
const defaults = {
  idleTimeoutMinutes: 3,
  maxAutoHops: 5,
  gateTimeoutMinutes: 10,
}
function Guardrails() {
  const { client, t, toast } = useApp()
  const settings = useAsyncResource(
    useCallback(async () => {
      const { idleTimeoutMinutes, maxAutoHops, gateTimeoutMinutes } =
        await client.call<typeof defaults>("settings.get")
      if (
        ![idleTimeoutMinutes, maxAutoHops, gateTimeoutMinutes].every(
          Number.isInteger,
        )
      )
        throw new Error(t.requestFailed)
      return { idleTimeoutMinutes, maxAutoHops, gateTimeoutMinutes }
    }, [client, t.requestFailed]),
  )
  const [draft, setValues] = useState<typeof defaults>()
  const values = draft ?? settings.data ?? defaults
  const [feedback, setFeedback] = useState("")
  const [busy, setBusy] = useState(false)
  const disabled = busy || settings.status !== "ready"
  async function save(next: typeof defaults) {
    if (disabled) return
    setBusy(true)
    try {
      await client.call("settings.patch", next)
      setValues(next)
      setFeedback("")
      showSettingsSaved(toast, t.saved)
    } catch (error) {
      setFeedback(String(error))
    } finally {
      setBusy(false)
    }
  }
  const fields = [
    ["idleTimeoutMinutes", t.idleReapMinutes, 120],
    ["maxAutoHops", t.maxAutoHopsLabel, 5],
    ["gateTimeoutMinutes", t.gateTimeoutMinutes, 120],
  ] as const
  return (
    <SettingsCard title={t.runtimeGuardrails}>
      {fields.map(([name, label, max]) => (
        <SettingsRow key={name} label={label}>
          <Input
            aria-label={label}
            type="number"
            min={1}
            max={max}
            disabled={disabled}
            className="max-w-20"
            value={Number.isNaN(values[name]) ? "" : values[name]}
            onChange={(e) => {
              setFeedback("")
              setValues({ ...values, [name]: e.target.valueAsNumber })
            }}
          />
        </SettingsRow>
      ))}
      <div className="flex items-center gap-2 px-4 py-3">
        <Button
          size="sm"
          disabled={
            disabled ||
            fields.some(
              ([key, , max]) =>
                !Number.isInteger(values[key]) ||
                values[key] < 1 ||
                values[key] > max,
            )
          }
          onClick={() => void save(values)}
        >
          {t.save}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={disabled}
          onClick={() => void save(defaults)}
        >
          {t.resetDefault}
        </Button>
        <span role="status" className="text-xs text-ink-muted">
          {settings.status === "failed" ? String(settings.error) : feedback}
        </span>
      </div>
    </SettingsCard>
  )
}
