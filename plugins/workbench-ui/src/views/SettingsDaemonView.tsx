import { useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { DaemonSwitcher } from "../components/DaemonSwitcher.js"
import { SheetHeader } from "../components/SheetHeader.js"
import { useStore } from "../hooks.js"
import { Button } from "../primitives/Button.js"
import { SegmentedControl } from "../primitives/SegmentedControl.js"
import { StatusBadge, type StatusKind } from "../primitives/StatusBadge.js"
import type { ConnectionState } from "../stores.js"

/**
 * Daemon view: connection status, endpoint URL/label (never exposes
 * credentials), and inline `Switch daemon` trigger reusing `DaemonSwitcher`.
 */
export function SettingsDaemonView() {
  const { stores, t } = useApp()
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
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="settings-daemon-view"
    >
      <SheetHeader
        actions={
          <Button
            data-testid="settings-daemon-switch-button"
            onClick={() => setSwitcherOpen(true)}
            size="sm"
            variant="secondary"
          >
            {t.daemonSwitch}
          </Button>
        }
        left={
          <span className="text-[14px] font-semibold tracking-[-0.015em] text-ink-primary">
            {t.daemon}
          </span>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto flex w-full max-w-[720px] flex-col gap-4">
          <section className="overflow-hidden rounded-[12px] bg-surface shadow-hairline">
            <div className="flex items-center justify-between gap-4 border-b border-hairline px-4 py-3">
              <span className="text-[13px] text-ink-secondary">
                {t.connectionStatus}
              </span>
              <span data-testid="daemon-status-badge">
                <StatusBadge kind={badge.kind} label={badge.label} />
              </span>
            </div>
            {daemon.endpoint?.label ? (
              <div className="flex items-center justify-between gap-4 border-b border-hairline px-4 py-3">
                <span className="text-[13px] text-ink-secondary">
                  {t.daemonLabel}
                </span>
                <span className="text-[13px] font-medium text-ink-primary">
                  {daemon.endpoint.label}
                </span>
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <span className="shrink-0 text-[13px] text-ink-secondary">
                {t.endpointUrl}
              </span>
              <span
                className="truncate font-mono text-[12px] text-ink-primary"
                data-testid="daemon-endpoint-url"
              >
                {daemon.endpoint?.url ?? t.noEndpointConfigured}
              </span>
            </div>
          </section>

          <Diagnostics key={daemon.endpoint?.url} />
          {daemon.missedEvents ? (
            <div className="rounded-[var(--r-sm)] bg-status-warn px-3 py-2 text-[12px] text-status-warn-fg">
              {t.missedEvents}
            </div>
          ) : null}
        </div>
      </div>
      {switcherOpen ? (
        <DaemonSwitcher onClose={() => setSwitcherOpen(false)} />
      ) : null}
    </div>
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
  const { client, t, locale } = useApp()
  const [paths, setPaths] = useState<{ homeDir: string; dbPath: string }>()
  const [stats, setStats] = useState<Stats>()
  const [level, setLevel] = useState<"all" | "warn" | "error">("all")

  const [tick, refresh] = useState(0)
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
    if (all && !window.confirm(`${t.clearAllAttachments}?`)) return
    setBusy(true)
    try {
      const { freedBytes } = await client.call<{ freedBytes: number }>(
        "storage.clearAttachments",
        { all },
      )
      setFeedback((locale === "en" ? "Freed " : "已释放 ") + size(freedBytes))
      setStats(await client.call<Stats>("storage.stats"))
    } catch (error) {
      setFeedback(String(error))
    } finally {
      setBusy(false)
    }
  }
  const card =
    "grid min-w-0 gap-3 rounded-xl bg-surface p-4 text-[13px] shadow-hairline"
  const count = (n: number) =>
    locale === "en" ? n + (n === 1 ? " file" : " files") : `${n} 个文件`
  return (
    <>
      {paths && (
        <section className={card}>
          <h2 className="font-semibold">{t.dataPaths}</h2>
          {(
            [
              [t.homeDirectory, paths.homeDir],
              [t.databasePath, paths.dbPath],
            ] as const
          ).map(([label, path]) => (
            <div key={label} className="flex items-center gap-3">
              <span>{label}</span>
              <code className="flex-1 break-all text-xs">{path}</code>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void navigator.clipboard.writeText(path)}
              >
                {t.copy}
              </Button>
            </div>
          ))}
        </section>
      )}
      {stats && (
        <section className={card}>
          <h2 className="font-semibold">{t.storageAndCache}</h2>
          {(
            [
              [t.databaseSize, stats.dbBytes],
              [
                `${t.attachmentsCache} (${count(stats.attachmentsCount)})`,
                stats.attachmentsBytes,
              ],
              [
                `${t.avatarsStorage} (${count(stats.avatarsCount)})`,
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
        </section>
      )}
      <section className={card}>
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
          <Button size="sm" onClick={() => refresh(tick + 1)}>
            {t.refresh}
          </Button>
        </div>
        <LogBox key={tick} level={level} />
      </section>
    </>
  )
}
function LogBox({ level }: { level: "all" | "warn" | "error" }) {
  const { client } = useApp()
  const [logs, setLogs] = useState<Entry[]>([])
  useEffect(() => {
    let active = true
    void client
      .call<{ entries: Entry[] }>("daemon.logs", { level })
      .then((data) => {
        if (active) setLogs(data?.entries ?? [])
      })
      .catch(() => {
        if (active) setLogs([])
      })
    return () => {
      active = false
    }
  }, [client, level])

  const colors = {
    info: "bg-subtle text-ink-secondary",
    warn: "bg-status-warn text-status-warn-fg",
    error: "bg-status-fail text-status-fail-fg",
  }
  return (
    <div className="max-h-[280px] overflow-auto rounded-lg bg-canvas p-3 font-mono text-[11px]">
      {logs.length === 0
        ? "—"
        : logs.map((row) => (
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
  )
}
