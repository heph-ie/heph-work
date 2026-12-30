import {
  Button,
  Field,
  formatErrorMessage,
  Input,
  SegmentedControl,
  SettingsCard,
  SettingsRow,
  StatusBadge,
  type StatusKind,
  useAsyncResource,
  useKeyedMutation,
} from "@heph/ui"
import { ChevronRight, RefreshCw, RotateCw } from "lucide-react"
import { type ReactNode, useState } from "react"
import { useApp, useEndpointGeneration } from "../app-context.js"
import { CopyButton } from "../components/CopyButton.js"
import { DaemonUpdateNotice } from "../components/DaemonUpdateNotice.js"
import { SettingsPage } from "../components/SettingsPage.js"
import { useStore } from "../hooks.js"
import { delay } from "../lib/delay.js"
import { desktopForEndpoint } from "../lib/desktop.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { useDangerConfirm } from "../lib/useDangerConfirm.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import type { ConnectionState } from "../stores.js"
import { showSettingsSaved } from "./settings-saved.js"

export function SettingsDaemonView() {
  const { stores, t, client } = useApp()
  const generation = useEndpointGeneration()
  const mutation = useKeyedMutation<number>()
  const restarting = mutation.isPending(generation)
  const [failure, setFailure] = useState<{
    generation: number
    message: string
  }>()
  const error =
    failure?.generation === generation ? failure?.message : undefined
  function restart() {
    return mutation.run(generation, async () => {
      setFailure(undefined)
      try {
        if (
          (await requestDaemonRestart(client, daemon.endpoint?.url)) === false
        )
          setFailure({ generation, message: t.manualRestart })
      } catch (cause) {
        setFailure({ generation, message: formatErrorMessage(cause) })
      }
    })
  }
  const daemon = useStore(stores.daemon)
  const canRecover =
    daemon.state === "offline" &&
    daemon.endpoint &&
    desktopForEndpoint(daemon.endpoint.url)?.restartDaemon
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
    <SettingsPage layout="form" id="settings-daemon-view" title={t.system}>
      <SettingsCard title={t.daemonConnection}>
        <DaemonUpdateNotice inSettings />
        <SettingsRow
          label={t.connectionStatus}
          feedback={
            daemon.missedEvents && (
              <span role="status" className="text-status-warn-fg">
                {t.missedEvents}
              </span>
            )
          }
        >
          <span data-testid="daemon-status-badge">
            <StatusBadge kind={badge.kind} label={badge.label} />
          </span>
        </SettingsRow>
        {daemon.endpoint && (
          <SettingsRow label={t.daemonName}>
            <span className="break-all">
              {daemon.endpoint.label ||
                (URL.canParse(daemon.endpoint.url)
                  ? new URL(daemon.endpoint.url).hostname
                  : t.daemon)}
            </span>
          </SettingsRow>
        )}
        <SettingsRow label={t.endpointUrl}>
          <span
            className="max-w-[26rem] break-all font-mono text-[12px] text-ink-primary"
            data-testid="daemon-endpoint-url"
          >
            {daemon.endpoint?.url ?? t.noEndpointConfigured}
          </span>
          {daemon.endpoint && <CopyButton value={daemon.endpoint.url} />}
        </SettingsRow>
        <div className="flex flex-wrap items-center justify-end gap-2 px-4 py-3">
          {error && (
            <p role="alert" className="mr-auto break-all text-status-fail-fg">
              {error}
            </p>
          )}
          <Button
            data-testid="restart-daemon-button"
            loading={restarting}
            disabled={restarting || (daemon.state !== "online" && !canRecover)}
            onClick={() => void restart()}
            size="sm"
            variant="secondary"
          >
            <RotateCw size={14} />
            {restarting ? t.restartingDaemon : t.restartDaemon}
          </Button>
          <Button
            data-testid="settings-daemon-switch-button"
            aria-expanded={switcherOpen}
            onClick={() => setSwitcherOpen(!switcherOpen)}
            disabled={restarting}
            size="sm"
            variant="secondary"
          >
            {t.daemonSwitch}
          </Button>
        </div>
        {switcherOpen && (
          <DaemonConnectionForm onSaved={() => setSwitcherOpen(false)} />
        )}
      </SettingsCard>
      <Guardrails key={generation} />
      <Storage key={`storage-${generation}`} />
      <SettingsCard title={t.daemonDiagnostics}>
        <Disclosure label={t.daemonLogs} key={daemon.endpoint?.url}>
          <LogBox />
        </Disclosure>
      </SettingsCard>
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
function Disclosure({
  label,
  children,
}: {
  label: string
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  return (
    <SettingsRow
      layout="stacked"
      label={
        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-between"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {label}
          <ChevronRight size={14} className={open ? "rotate-90" : ""} />
        </Button>
      }
    >
      {open && <div className="grid min-w-0 gap-3">{children}</div>}
    </SettingsRow>
  )
}

function DataPaths() {
  const { client, t } = useApp()
  const paths = useAsyncResource(
    () => client.call<{ homeDir: string; dbPath: string }>("daemon.info"),
    { key: client.endpointGeneration },
  )
  if (paths.status === "failed")
    return <LoadFailure error={paths.error} retry={paths.refresh} />
  if (!paths.data) return t.loading
  return (
    <>
      {[
        [t.homeDirectory, paths.data.homeDir],
        [t.databasePath, paths.data.dbPath],
      ].map(([label, path]) => (
        <div key={label} className="flex items-center gap-2">
          <div className="flex-1 min-w-0">
            <div className="text-ink-secondary">{label}</div>
            <code className="break-all">{path}</code>
          </div>
          <CopyButton value={path} label={t.copyPath} />
        </div>
      ))}
    </>
  )
}

function LoadFailure({
  error,
  retry,
}: {
  error: unknown
  retry: () => Promise<void>
}) {
  const { t } = useApp()
  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-2 px-4 py-3 text-status-fail-fg"
    >
      <span className="break-all">{formatErrorMessage(error)}</span>
      <Button size="sm" onClick={() => void retry()}>
        {t.retry}
      </Button>
    </div>
  )
}

function Storage() {
  const confirm = useDangerConfirm()
  const { client, t } = useApp()
  const stats = useAsyncResource(() => client.call<Stats>("storage.stats"), {
    key: client.endpointGeneration,
  })
  const [feedback, setFeedback] = useState("")
  const [busy, setBusy] = useState(false)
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
      await stats.refresh()
    } catch (error) {
      setFeedback(formatErrorMessage(error))
    } finally {
      setBusy(false)
    }
  }
  const data = stats.data
  return (
    <SettingsCard title={t.storageAndCache}>
      {stats.status === "failed" && (
        <LoadFailure error={stats.error} retry={stats.refresh} />
      )}
      {data?.dbBytes != null ? (
        <>
          <SettingsRow label={t.databaseSize}>
            <code>{size(data.dbBytes)}</code>
          </SettingsRow>
          <SettingsRow
            label={t.attachmentsCache}
            description={t.filesChanged(data.attachmentsCount)}
          >
            <code>{size(data.attachmentsBytes)}</code>
          </SettingsRow>
          <SettingsRow
            label={t.avatarsStorage}
            description={t.filesChanged(data.avatarsCount)}
          >
            <code>{size(data.avatarsBytes)}</code>
          </SettingsRow>
        </>
      ) : (
        stats.status !== "failed" && (
          <div className="px-4 py-3">{t.loading}</div>
        )
      )}
      <Disclosure label={t.dataPaths}>
        <DataPaths />
      </Disclosure>
      {data?.dbBytes != null && (
        <div className="flex flex-wrap justify-end items-center gap-2 px-4 py-3">
          <span role="status" className="mr-auto break-all">
            {feedback}
          </span>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void clear(false)}
          >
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
        </div>
      )}
    </SettingsCard>
  )
}
function LogBox() {
  const { client, t } = useApp()
  const [level, setLevel] = useState<"all" | "warn" | "error">("all")
  const generation = useEndpointGeneration()
  const logs = useAsyncResource(
    async () => {
      const data = await client.call<{ entries: Entry[] }>("daemon.logs", {
        level,
      })
      return data?.entries ?? []
    },
    { key: `${generation}:${level}` },
  )
  const colors = {
    info: "bg-subtle text-ink-secondary",
    warn: "bg-status-warn text-status-warn-fg",
    error: "bg-status-fail text-status-fail-fg",
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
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
            {t.daemonLogsFailed} · {formatErrorMessage(logs.error)}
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
  const generation = client.endpointGeneration
  const signal = client.endpointSignal
  const expired = () =>
    signal?.aborted || generation !== client.endpointGeneration
  if (expired()) return
  const bridge = desktopForEndpoint(endpoint)
  if (bridge?.restartDaemon) {
    const resume = client.pauseForRestart()
    try {
      await bridge.restartDaemon()
      if (expired()) return
      return true
    } catch {
      if (expired()) return
      resume()
      // IPC failures include Electron internals. Show the localized recovery prompt.
      return false
    }
  }
  let result: { restarting: boolean; pid?: number }
  try {
    result = await client.call<typeof result>("daemon.restart", {})
  } catch {
    if (expired()) return
    return false
  }
  if (expired()) return
  if (result.restarting && result.pid) {
    // One health probe loop owns reconnection while the server replaces itself.
    const resume = client.pauseForRestart()
    const deadline = Date.now() + 90_000
    let interval = 1500
    while (Date.now() + 500 < deadline) {
      await delay(interval, signal)
      if (expired()) return
      interval = 500
      const probe = new AbortController()
      try {
        const health = await Promise.race([
          client.call<{ status?: string; pid?: number }>("daemon.health"),
          delay(
            Math.min(2000, deadline - Date.now()),
            AbortSignal.any([signal, probe.signal]),
          ),
        ])
        if (expired()) return
        if (
          health &&
          health.status === "ok" &&
          health.pid &&
          health.pid !== result.pid
        ) {
          window.location.reload()
          return true
        }
      } catch {
        if (expired()) return
        // The endpoint may be unavailable while heph-workd starts.
      } finally {
        probe.abort()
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
  const { client, t } = useApp()
  const settings = useAsyncResource(
    async () => {
      const { idleTimeoutMinutes, maxAutoHops, gateTimeoutMinutes } =
        await client.call<typeof defaults>("settings.get")
      if (
        ![idleTimeoutMinutes, maxAutoHops, gateTimeoutMinutes].every(
          Number.isInteger,
        )
      )
        throw new Error(t.requestFailed)
      return { idleTimeoutMinutes, maxAutoHops, gateTimeoutMinutes }
    },
    { key: client.endpointGeneration },
  )
  const [draft, setValues] = useState<typeof defaults>()
  const [saved, setSaved] = useState<typeof defaults>()
  const baseline = saved ?? settings.data ?? defaults
  const values = draft ?? baseline
  const [feedback, setFeedback] = useState("")
  const [busy, setBusy] = useState(false)
  const disabled = busy || settings.status !== "ready"
  async function save(next: typeof defaults) {
    if (disabled) return
    setBusy(true)
    try {
      await client.call("settings.patch", next)
      setSaved(next)
      setValues(undefined)
      setFeedback("")
    } catch (error) {
      setFeedback(formatErrorMessage(error))
    } finally {
      setBusy(false)
    }
  }
  const fields = [
    ["idleTimeoutMinutes", t.idleReapMinutes, 120],
    ["maxAutoHops", t.maxAutoHopsLabel, 5],
    ["gateTimeoutMinutes", t.gateTimeoutMinutes, 120],
  ] as const
  const dirty = fields.some(([name]) => values[name] !== baseline[name])
  return (
    <SettingsCard title={t.runtimeGuardrails}>
      {fields.map(([name, label, max]) => (
        <SettingsRow key={name} label={label}>
          <Input
            aria-label={label}
            type="number"
            onKeyDown={(event) => {
              if (isImeCompositionKey(event) && event.key === "Enter")
                event.preventDefault()
            }}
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
      {settings.status === "failed" && (
        <LoadFailure error={settings.error} retry={settings.refresh} />
      )}
      {dirty && (
        <div className="flex flex-wrap items-center gap-2 px-4 py-3">
          {feedback && (
            <span role="alert" className="w-full break-all text-status-fail-fg">
              {feedback}
            </span>
          )}
          <Button
            size="sm"
            variant="ghost"
            className="mr-auto"
            disabled={disabled}
            onClick={() => {
              setFeedback("")
              setValues(defaults)
            }}
          >
            {t.resetDefault}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={disabled}
            onClick={() => {
              setFeedback("")
              setValues(undefined)
            }}
          >
            {t.cancel}
          </Button>
          <Button
            size="sm"
            variant="primary"
            loading={busy}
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
        </div>
      )}
    </SettingsCard>
  )
}
