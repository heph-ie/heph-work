import {
  Button,
  Dialog,
  EmptyState,
  Field,
  Input,
  SegmentedControl,
  StatusBadge,
  type StatusKind,
  SurfaceCard,
  Switch,
  Textarea,
} from "@heph/ui"
import {
  Component,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { useApp } from "../app-context.js"
import type { UiSlotRegistry } from "../client-kernel.js"
import { DirectoryPicker } from "../components/DirectoryPicker.js"
import { useStore, useUiSlots } from "../hooks.js"
import { themePreview } from "../lib/color-themes.js"
import { getDesktopBridge } from "../lib/desktop.js"
import { isImeCompositionKey } from "../lib/ime.js"
import {
  type PluginRestartContext,
  savePluginRestart,
} from "../plugin-restart.js"
import { AgentIcon } from "../primitives/AgentIcon.js"
import type {
  HostPluginEntry,
  PluginChangeResult,
  PluginInstallTarget,
} from "../rpc-client.js"
import { PluginKindBadge, SettingsDiscoverTab } from "./SettingsDiscoverTab.js"
import { SettingsPage } from "./SettingsPreferencesView.js"
import { showSettingsSaved } from "./settings-saved.js"

export type PluginsViewTab = "plugins" | "discover" | "mcp" | "clis"

type ManagerTab = PluginsViewTab | `extension:${string}`

class ContributionBoundary extends Component<{
  children: ReactNode
  fallback?: ReactNode
}> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed
      ? (this.props.fallback ?? null)
      : this.props.children
  }
}

function Contribution({ render }: { render: () => ReactNode }) {
  return render()
}

function tabLabel(spec: UiSlotRegistry["pluginManagerTab"]) {
  try {
    return spec.getLabel?.() ?? spec.label
  } catch {
    return spec.label
  }
}

interface McpServerEntry {
  id: string
  command: string
  args?: string[]
  managed?: boolean
  envKeys?: string[]
  workspaceId?: string
}

interface PresetProbeResult {
  id: string
  label: string
  available: boolean
  channel: "binary" | "npx" | "uvx" | "missing"
  command?: string
}

/**
 * Plugins, MCP Servers & ACP CLIs view: segmented tabs over `plugin.list`,
 * `mcp.list` (env secrets explicitly stripped), and `acp.probePresets` with
 * a `Re-probe` button.
 */
export function SettingsPluginsView({
  initialTab = "plugins",
  restart,
}: {
  restart?: PluginRestartContext
  initialTab?: PluginsViewTab
}) {
  const {
    client,
    stores,
    t,
    toast,
    ui,
    navigate,
    refreshColorThemes,
    availableColorThemes,
  } = useApp()
  const panels = useUiSlots(ui, "settingsPanel")
  const discover = useRef(restart?.discover)
  const tabs = useUiSlots(ui, "pluginManagerTab")
  const actions = useUiSlots(ui, "pluginManagerAction")
  const sections = useUiSlots(ui, "pluginManagerDetailSection")
  const mountedClientPlugins = useSyncExternalStore(
    useCallback(
      (notify: () => void) => ui?.subscribe(notify) ?? (() => {}),
      [ui],
    ),
    () => ui?.getMountedClientPlugins(),
  )
  const clientErrors = new Map(
    Object.entries(useStore(stores.clientPluginErrors)),
  )
  const [tab, setTab] = useState<ManagerTab>(initialTab)
  const activeTab = tabs.find((spec) => tab === `extension:${spec.id}`)
  useEffect(() => {
    if (tab.startsWith("extension:") && !activeTab) setTab("plugins")
  }, [tab, activeTab])
  const [hostPlugins, setHostPlugins] = useState<HostPluginEntry[] | null>(null)
  const [mcpServers, setMcpServers] = useState<McpServerEntry[] | null>(null)
  const [probes, setProbes] = useState<PresetProbeResult[] | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(
    restart?.selectedPluginId ?? null,
  )
  const [probing, setProbing] = useState(false)
  const [errors, setErrors] = useState<Partial<Record<PluginsViewTab, string>>>(
    {},
  )

  useEffect(() => {
    setTab(initialTab)
    setSelectedId(restart?.selectedPluginId ?? null)
  }, [initialTab, restart])

  const setTabError = useCallback(
    (target: PluginsViewTab, message: string | null) => {
      setErrors((prev) => {
        if (message === null) {
          if (!(target in prev)) {
            return prev
          }
          const next = { ...prev }
          delete next[target]
          return next
        }
        return { ...prev, [target]: message }
      })
    },
    [],
  )

  const loadProbes = useCallback(async () => {
    setProbing(true)
    setTabError("clis", null)
    try {
      const results = await client.call<PresetProbeResult[]>("acp.probePresets")
      setProbes(Array.isArray(results) ? results : [])
    } catch (cause) {
      setTabError(
        "clis",
        cause instanceof Error ? cause.message : String(cause),
      )
      setProbes((prev) => prev ?? [])
    } finally {
      setProbing(false)
    }
  }, [client, setTabError])

  useEffect(() => {
    let cancelled = false
    setErrors({})
    void Promise.all([
      client
        .call<HostPluginEntry[]>("plugin.list")
        .then((res) => ({
          ok: true as const,
          data: Array.isArray(res) ? res : [],
        }))
        .catch((cause: unknown) => ({
          ok: false as const,
          message: cause instanceof Error ? cause.message : String(cause),
        })),
      client
        .call<McpServerEntry[]>("mcp.list")
        .then((res) => ({
          ok: true as const,
          data: publicServers(res),
        }))
        .catch((cause: unknown) => ({
          ok: false as const,
          message: cause instanceof Error ? cause.message : String(cause),
        })),
      client
        .call<PresetProbeResult[]>("acp.probePresets")
        .then((res) => ({
          ok: true as const,
          data: Array.isArray(res) ? res : [],
        }))
        .catch((cause: unknown) => ({
          ok: false as const,
          message: cause instanceof Error ? cause.message : String(cause),
        })),
    ]).then(([pluginsResult, mcpResult, probesResult]) => {
      if (cancelled) {
        return
      }
      const nextErrors: Partial<Record<PluginsViewTab, string>> = {}
      if (pluginsResult.ok) {
        setHostPlugins(pluginsResult.data)
      } else {
        setHostPlugins([])
        nextErrors.plugins = pluginsResult.message
      }
      if (mcpResult.ok) {
        setMcpServers(mcpResult.data)
      } else {
        setMcpServers([])
        nextErrors.mcp = mcpResult.message
      }
      if (probesResult.ok) {
        setProbes(probesResult.data)
      } else {
        setProbes([])
        nextErrors.clis = probesResult.message
      }
      setErrors(nextErrors)
    })
    return () => {
      cancelled = true
    }
  }, [client])

  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  async function mutate(
    method: "mcp.upsert" | "mcp.delete",
    params: Record<string, unknown>,
  ) {
    setBusy(true)
    setTabError("mcp", null)
    try {
      await client.call(method, params)
      if (method === "mcp.upsert") {
        setAdding(false)
        showSettingsSaved(toast, t.saved)
      }
      setMcpServers(
        publicServers(await client.call<McpServerEntry[]>("mcp.list")),
      )
    } catch (error) {
      setTabError("mcp", String(error))
    } finally {
      setBusy(false)
    }
  }
  function add(form: HTMLFormElement) {
    const data = new FormData(form)
    const read = (key: string) => String(data.get(key) ?? "").trim()
    const lines = read("env")
      .split(/\r?\n/)
      .filter((line) => line.trim())
    if (
      lines.some((line) => !line.split("=")[0]?.trim() || !line.includes("="))
    ) {
      setTabError("mcp", t.mcpServerEnv)
      return
    }
    const env = Object.fromEntries(
      lines.map((line) => {
        const i = line.indexOf("=")
        return [line.slice(0, i).trim(), line.slice(i + 1)]
      }),
    )
    void mutate("mcp.upsert", {
      id: read("id"),
      command: read("command"),
      args: read("args").split(/\s+/).filter(Boolean),
      env,
    })
  }
  const [installOpen, setInstallOpen] = useState(false)
  const [spec, setSpec] = useState("")
  const [installError, setInstallError] = useState("")
  const picker = useRef<HTMLDivElement>(null)
  const [pluginBusy, setPluginBusy] = useState(false)
  const [pendingRestartBanner, setPendingRestartBanner] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const blocked = pluginBusy || restarting

  async function changePlugin(
    method: "plugin.install" | "plugin.setEnabled" | "plugin.remove",
    params: PluginInstallTarget | { id: string; enabled?: boolean },
  ) {
    if (blocked) return
    setPluginBusy(true)
    setTabError("plugins", null)
    setInstallError("")
    try {
      const result = await client.call<PluginChangeResult>(method, params)
      if (result.requiresRestart !== false) setPendingRestartBanner(true)
      if (method === "plugin.install") {
        setInstallOpen(false)
        setSelectedId(result.id)
      }
      showSettingsSaved(toast, t.saved)
      try {
        await Promise.all([
          client.call<HostPluginEntry[]>("plugin.list").then(setHostPlugins),
          result.requiresRestart === false && refreshColorThemes(),
        ])
      } catch (error) {
        setTabError("plugins", String(error))
      }
    } catch (error) {
      if (method === "plugin.install" && tab === "discover") throw error
      if (method === "plugin.install") setInstallError(String(error))
      else setTabError("plugins", String(error))
    } finally {
      setPluginBusy(false)
    }
  }

  async function restartDaemon() {
    setRestarting(true)
    setTabError("plugins", null)
    try {
      const endpoint = stores.daemon.getSnapshot().endpoint
      savePluginRestart({
        endpoint: endpoint?.url,
        pluginsTab: tab === "discover" && !selectedId ? "discover" : "plugins",
        selectedPluginId: selectedPlugin?.id ?? selectedId,
        discover: discover.current,
      })
      const bridge = getDesktopBridge()
      if (
        bridge?.restartDaemon &&
        (!endpoint || new URL(endpoint.url).origin === window.location.origin)
      ) {
        await bridge.restartDaemon()
        return
      }
      const result = await client.call<{ restarting: boolean; pid?: number }>(
        "daemon.restart",
        {},
      )
      if (result.restarting && result.pid) {
        const deadline = Date.now() + 60_000
        while (Date.now() + 500 < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 500))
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
              return
            }
          } catch {
            // The endpoint may be unavailable while heph-workd starts.
          } finally {
            clearTimeout(timer)
          }
        }
      }
      savePluginRestart(null)
      setTabError("plugins", t.manualRestart)
    } catch (error) {
      savePluginRestart(null)
      setTabError("plugins", String(error))
    } finally {
      setRestarting(false)
    }
  }

  function clientError(plugin: HostPluginEntry) {
    const direct = clientErrors.get(plugin.id)
    if (direct != null) return direct
    if (plugin.health && plugin.health.client !== "absent" && plugin.adoptedBy)
      return clientErrors.get(`${plugin.adoptedBy}/client`)
  }

  function pluginBadge(plugin: HostPluginEntry) {
    const { health } = plugin
    if (health?.host === "failed" || plugin.status === "error")
      return <StatusBadge kind="failed" label={t.pluginHostFailed} />
    if (
      plugin.enabled &&
      (health?.host === "blocked" || plugin.status === "blocked")
    )
      return <StatusBadge kind="needs-you" label={t.pluginBlocked} />
    if (
      plugin.enabled &&
      (health?.client === "failed" || clientError(plugin) != null)
    )
      return (
        <StatusBadge
          kind="failed"
          label={health ? t.pluginClientError : t.pluginError}
        />
      )
    if (plugin.pendingRestart)
      return <StatusBadge kind="needs-you" label={t.restartRequired} />
    if (!plugin.enabled || plugin.status === "disabled")
      return <StatusBadge kind="idle" label={t.disabled} />
    if (health?.host === "pending")
      return <StatusBadge kind="idle" label={t.loading} />
    if (health?.missingServices.length || health?.capabilityGaps.length)
      return <StatusBadge kind="needs-you" label={t.pluginDegraded} />
    return (
      <StatusBadge kind="done" label={health ? t.pluginActive : t.enabled} />
    )
  }

  function switchTab(next: ManagerTab) {
    setInstallError("")
    setTab(next)
    setSelectedId(null)
  }

  function cliBadge(probe: PresetProbeResult): {
    kind: StatusKind
    label: string
  } {
    if (probe.available && probe.channel === "binary") {
      return { kind: "done", label: t.cliReady }
    }
    if (
      probe.available &&
      (probe.channel === "npx" || probe.channel === "uvx")
    ) {
      return { kind: "needs-you", label: t.cliNpx }
    }
    return { kind: "failed", label: t.cliMissing }
  }

  const selectedPlugin =
    tab === "plugins"
      ? (hostPlugins?.find((p) => p.id === selectedId) ??
        hostPlugins?.[0] ??
        null)
      : null
  const settingsPanel =
    selectedPlugin &&
    panels.find(
      (panel) => (panel.pluginId ?? panel.namespace) === selectedPlugin.id,
    )
  const health = selectedPlugin?.health
  const selectedClientError = selectedPlugin && clientError(selectedPlugin)
  function clientStatus() {
    if (!selectedPlugin) return
    if (selectedClientError != null || health?.client === "failed")
      return t.pluginClientError
    if (
      health?.client === "mounted" ||
      mountedClientPlugins?.includes(selectedPlugin.id)
    )
      return t.pluginsMounted
    if (health?.client === "pending") return t.pending
  }
  const selectedError = health?.error ?? selectedPlugin?.error
  const selectedMcp =
    tab === "mcp"
      ? (mcpServers?.find(
          (s) => `${s.workspaceId ?? "*"}:${s.id}` === selectedId,
        ) ??
        mcpServers?.[0] ??
        null)
      : null
  const selectedProbe =
    tab === "clis"
      ? (probes?.find((p) => p.id === selectedId) ?? probes?.[0] ?? null)
      : null

  const activeError =
    tab === "discover"
      ? installError || errors.plugins
      : tab === "plugins" || tab === "mcp" || tab === "clis"
        ? errors[tab]
        : undefined

  return (
    <SettingsPage
      layout="wide"
      id="settings-plugins-view"
      title={t.pluginsAndMcp}
      actions={
        tab === "plugins" ? (
          <>
            {actions.map((spec) => (
              <ContributionBoundary
                key={spec.id}
                fallback={t.pluginClientError}
              >
                <Contribution render={spec.render} />
              </ContributionBoundary>
            ))}
            <Button
              size="sm"
              variant="primary"
              disabled={blocked || hostPlugins === null}
              data-testid="install-plugin-button"
              onClick={() => {
                setSpec("")
                setInstallError("")
                setInstallOpen(true)
              }}
            >
              + {t.installPlugin}
            </Button>
          </>
        ) : tab === "clis" ? (
          <Button
            data-testid="acp-reprobe-button"
            loading={probing}
            onClick={() => {
              void loadProbes()
            }}
            size="sm"
            variant="secondary"
          >
            {t.reprobe}
          </Button>
        ) : null
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl<ManagerTab>
          className="flex-wrap"
          ariaLabel={t.pluginsAndMcp}
          onChange={switchTab}
          options={[
            { value: "plugins", label: t.installed },
            { value: "discover", label: t.discover },
            { value: "mcp", label: t.mcpServers },
            { value: "clis", label: t.acpClis },
            ...tabs.map((spec) => ({
              value: `extension:${spec.id}` as const,
              label: tabLabel(spec),
              icon: spec.icon != null && (
                <ContributionBoundary>{spec.icon}</ContributionBoundary>
              ),
            })),
          ]}
          value={tab}
        />
        {tab === "mcp" ||
        pendingRestartBanner ||
        hostPlugins?.some((plugin) => plugin.pendingRestart) ? (
          <span className="text-[12px] text-ink-muted">{t.restartToApply}</span>
        ) : null}
      </div>

      {tab === "mcp" && (
        <>
          <div>
            <Button
              size="sm"
              data-testid="add-mcp-server-button"
              onClick={() => setAdding(!adding)}
            >
              {adding ? t.cancel : `+ ${t.addMcpServer}`}
            </Button>
          </div>
          {adding && (
            <form
              autoComplete="off"
              className="grid gap-3 rounded-xl bg-surface p-4 text-[13px] shadow-hairline"
              onKeyDownCapture={(e) => {
                if (isImeCompositionKey(e)) {
                  e.stopPropagation()
                  if (e.key === "Enter") e.preventDefault()
                }
              }}
              onSubmit={(e) => {
                e.preventDefault()
                add(e.currentTarget)
              }}
            >
              {[
                ["id", t.mcpServerId],
                ["command", t.mcpServerCommand],
                ["args", t.mcpServerArgs],
              ].map(([name, label]) => (
                <Field key={name} label={label}>
                  <Input
                    className="mt-1 font-mono"
                    name={name}
                    required={name !== "args"}
                  />
                </Field>
              ))}
              <Field label={t.mcpServerEnv}>
                <Textarea
                  className="mt-1 font-mono"
                  spellCheck={false}
                  name="env"
                />
              </Field>
              <div>
                <Button size="sm" loading={busy} type="submit">
                  {t.save}
                </Button>
              </div>
            </form>
          )}
        </>
      )}
      {installOpen && (
        <Dialog
          open
          size="md"
          title={t.installPlugin}
          closeLabel={t.close}
          onClose={() => {
            if (!pluginBusy) setInstallOpen(false)
          }}
          footer={
            <>
              <Button
                size="sm"
                variant="ghost"
                disabled={pluginBusy}
                onClick={() => setInstallOpen(false)}
              >
                {t.cancel}
              </Button>
              <Button
                size="sm"
                variant="primary"
                data-testid="install-plugin-submit"
                disabled={!spec.trim()}
                loading={pluginBusy}
                onClick={() =>
                  void changePlugin("plugin.install", { spec: spec.trim() })
                }
              >
                {t.install}
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-3">
            <Field label={t.pluginSource} description={t.pluginSourceHint}>
              <Input
                data-testid="install-plugin-spec"
                placeholder="https://github.com/owner/repo.git, npm:pkg, or /path/to/plugin"
                value={spec}
                disabled={pluginBusy}
                onChange={(event) => setSpec(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return
                  event.preventDefault()
                  if (!isImeCompositionKey(event) && spec.trim())
                    void changePlugin("plugin.install", { spec: spec.trim() })
                }}
              />
            </Field>
            {/* DirectoryPicker owns navigation and exposes only its internal trigger. */}
            <Button
              className="self-start"
              size="sm"
              variant="secondary"
              disabled={pluginBusy}
              data-testid="install-plugin-browse"
              onClick={() =>
                picker.current
                  ?.querySelector<HTMLButtonElement>(
                    '[data-testid="dir-picker-browse"]',
                  )
                  ?.click()
              }
            >
              {t.browseFolder}
            </Button>
            <div ref={picker} className="[&>div>div:first-child]:hidden">
              <DirectoryPicker
                inputClassName="hidden"
                inputTestId="dir-picker-path"
                value={/^(https?:|npm:)/.test(spec) ? "" : spec}
                onChange={setSpec}
                disabled={pluginBusy}
              />
            </div>
            {installError && (
              <div
                role="alert"
                className="break-words rounded-[var(--r-sm)] bg-status-fail p-3 text-status-fail-fg"
              >
                {installError}
              </div>
            )}
          </div>
        </Dialog>
      )}
      {(tab === "plugins" || tab === "discover") &&
        (pendingRestartBanner ||
          hostPlugins?.some((plugin) => plugin.pendingRestart)) && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--r-sm)] bg-status-warn px-3 py-2 text-[13px] text-status-warn-fg">
            {t.pluginRestartBanner}
            <Button
              size="sm"
              variant="secondary"
              data-testid="restart-daemon-button"
              loading={restarting}
              disabled={blocked}
              onClick={() => void restartDaemon()}
            >
              {restarting ? t.restartingDaemon : t.restartDaemon}
            </Button>
          </div>
        )}
      {tab === "plugins" &&
        hostPlugins &&
        Array.from(clientErrors, ([id, message]) =>
          hostPlugins.some((plugin) => plugin.id === id) ? null : (
            <div
              key={id}
              role="alert"
              className="break-words rounded-[var(--r-sm)] bg-status-fail px-3 py-2 text-xs text-status-fail-fg"
            >
              {id} · {t.pluginClientError} · {message}
            </div>
          ),
        )}
      {activeError ? (
        <div
          className="rounded-[var(--r-sm)] bg-status-fail px-3 py-2 text-[12px] text-status-fail-fg"
          data-testid="plugins-tab-error"
        >
          {activeError}
        </div>
      ) : null}

      {activeTab ? (
        <ContributionBoundary key={activeTab.id} fallback={t.pluginClientError}>
          <Contribution render={activeTab.render} />
        </ContributionBoundary>
      ) : tab === "discover" ? (
        <SettingsDiscoverTab
          initialState={discover.current}
          onStateChange={(state) => {
            discover.current = state
          }}
          installed={hostPlugins ?? []}
          blocked={blocked || hostPlugins === null}
          onInstall={(target) => changePlugin("plugin.install", target)}
        />
      ) : (
        <div className="grid gap-4 md:grid-cols-[1fr_280px]">
          <SurfaceCard className="overflow-hidden">
            {tab === "plugins" ? (
              hostPlugins === null ? (
                <div className="px-4 py-6 text-center text-[13px] text-ink-muted">
                  {t.loading}
                </div>
              ) : hostPlugins.length === 0 ? (
                <EmptyState
                  title={errors.plugins ? t.statusUnavailable : t.noHostPlugins}
                />
              ) : (
                hostPlugins.map((plugin) => {
                  const active = selectedPlugin?.id === plugin.id
                  const theme = availableColorThemes.find(
                    (entry) => entry.pluginId === plugin.id,
                  )
                  return (
                    <button
                      className={`flex w-full cursor-pointer items-center justify-between border-b border-hairline px-4 py-2.5 text-left transition-colors last:border-b-0 ${
                        active ? "bg-active" : "hover:bg-hover"
                      }`}
                      data-testid={`plugin-row-${plugin.id}`}
                      key={plugin.id}
                      onClick={() => setSelectedId(plugin.id)}
                      type="button"
                    >
                      <span className="truncate font-mono text-[13px] font-medium text-ink-primary">
                        {plugin.id}
                      </span>
                      {plugin.version && (
                        <span className="mx-2 mr-auto text-[12px] text-ink-muted">
                          {plugin.version}
                        </span>
                      )}
                      <span className="flex items-center gap-2">
                        <PluginKindBadge
                          kind={plugin.kind ?? (theme ? "theme" : undefined)}
                          previewColors={
                            plugin.previewColors ??
                            (theme && themePreview(theme))
                          }
                        />
                        {pluginBadge(plugin)}
                      </span>
                    </button>
                  )
                })
              )
            ) : tab === "mcp" ? (
              mcpServers === null ? (
                <div className="px-4 py-6 text-center text-[13px] text-ink-muted">
                  {t.loading}
                </div>
              ) : mcpServers.length === 0 ? (
                <EmptyState
                  title={errors.mcp ? t.statusUnavailable : t.noMcpServers}
                />
              ) : (
                mcpServers.map((server) => {
                  const rowKey = `${server.workspaceId ?? "*"}:${server.id}`
                  const active =
                    selectedMcp !== null &&
                    `${selectedMcp.workspaceId ?? "*"}:${selectedMcp.id}` ===
                      rowKey
                  return (
                    <div
                      key={rowKey}
                      className="flex items-center gap-2 pr-3 border-b border-hairline last:border-b-0"
                    >
                      <button
                        className={`flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-3  px-4 py-2.5 text-left transition-colors last:border-b-0 ${
                          active ? "bg-active" : "hover:bg-hover"
                        }`}
                        data-testid={`mcp-row-${server.id}`}
                        onClick={() => setSelectedId(rowKey)}
                        type="button"
                      >
                        <div className="min-w-0">
                          <div className="truncate text-[13px] font-medium text-ink-primary">
                            {server.id}
                          </div>
                          <div className="truncate font-mono text-[11px] text-ink-muted">
                            {server.command} {(server.args ?? []).join(" ")}
                          </div>
                          {server.envKeys?.map((key) => (
                            <code
                              key={key}
                              className="mr-1 rounded bg-subtle px-1 text-[11px]"
                            >
                              {key}
                            </code>
                          ))}
                        </div>
                        <span className="shrink-0 font-mono text-[11px] text-ink-muted">
                          {server.workspaceId ?? "*"}
                        </span>
                      </button>
                      {server.managed && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busy}
                          onClick={() =>
                            void mutate("mcp.delete", { id: server.id })
                          }
                        >
                          {t.removeMcpServer}
                        </Button>
                      )}
                    </div>
                  )
                })
              )
            ) : probes === null ? (
              <div className="px-4 py-6 text-center text-[13px] text-ink-muted">
                {t.loading}
              </div>
            ) : probes.length === 0 ? (
              <EmptyState
                title={errors.clis ? t.statusUnavailable : t.noPresets}
              />
            ) : (
              probes.map((probe) => {
                const active = selectedProbe?.id === probe.id
                const badge = cliBadge(probe)
                return (
                  <button
                    className={`flex w-full cursor-pointer items-center justify-between gap-3 border-b border-hairline px-4 py-2.5 text-left transition-colors last:border-b-0 ${
                      active ? "bg-active" : "hover:bg-hover"
                    }`}
                    data-testid={`cli-row-${probe.id}`}
                    key={probe.id}
                    onClick={() => setSelectedId(probe.id)}
                    type="button"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <AgentIcon agentId={probe.id} size="16" />
                      <span className="truncate text-[13px] font-medium text-ink-primary">
                        {probe.label}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="rounded-[4px] bg-subtle px-1.5 py-0.5 font-mono text-[11px] text-ink-muted">
                        {probe.channel}
                      </span>
                      <StatusBadge kind={badge.kind} label={badge.label} />
                    </div>
                  </button>
                )
              })
            )}
          </SurfaceCard>
          <SurfaceCard className="p-4" data-testid="plugins-detail-panel">
            {tab === "plugins" && selectedPlugin ? (
              <div className="flex flex-col gap-3">
                <div className="font-mono text-[13px] font-semibold text-ink-primary">
                  {selectedPlugin.id}
                </div>
                <div className="flex items-center justify-between text-[12px]">
                  <span className="text-ink-muted">{t.statusLabel}</span>
                  {pluginBadge(selectedPlugin)}
                </div>
                <dl className="space-y-2 text-[12px]">
                  {[
                    [t.pluginVersionLabel, selectedPlugin.version],
                    [t.pluginSourceLabel, selectedPlugin.source],
                    [t.pluginPathLabel, selectedPlugin.dir],
                    [t.pluginAdapterLabel, selectedPlugin.adoptedBy],
                    [
                      t.pluginMissingServices,
                      health?.missingServices.join(", "),
                    ],
                    [
                      t.pluginGaps,
                      health?.capabilityGaps
                        .map((gap) =>
                          [
                            gap.side === "host" ? t.pluginHost : t.pluginClient,
                            gap.capability,
                            gap.reason,
                          ]
                            .filter(Boolean)
                            .join(" · "),
                        )
                        .join("\n"),
                    ],
                    [t.pluginClient, clientStatus()],
                  ].map(
                    ([label, value]) =>
                      value && (
                        <div key={label}>
                          <dt className="text-ink-muted">{label}</dt>
                          <dd className="whitespace-pre-wrap break-all font-mono">
                            {value}
                          </dd>
                        </div>
                      ),
                  )}
                </dl>
                {(selectedError || selectedClientError != null) && (
                  <div
                    data-testid="plugin-error-detail"
                    role="alert"
                    className="whitespace-pre-wrap break-words rounded-[var(--r-sm)] bg-status-fail p-3 text-[12px] text-status-fail-fg"
                  >
                    {selectedError}
                    {selectedClientError != null && (
                      <div>
                        {t.pluginClientError} · {selectedClientError}
                      </div>
                    )}
                  </div>
                )}
                {settingsPanel && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      navigate({
                        kind: "settings-plugin-panel",
                        panelId: settingsPanel.id,
                      })
                    }
                  >
                    {t.pluginsOpenSettings}
                  </Button>
                )}
                {sections.map((spec) => (
                  <ContributionBoundary
                    key={JSON.stringify([selectedPlugin.id, spec.id])}
                    fallback={t.pluginClientError}
                  >
                    <Contribution render={() => spec.render(selectedPlugin)} />
                  </ContributionBoundary>
                ))}
                {selectedPlugin.bundled ? (
                  <StatusBadge kind="idle" label={t.pluginBuiltIn} />
                ) : (
                  <>
                    <div className="flex items-center justify-between text-[13px]">
                      {t.enabled}
                      <Switch
                        testId={`plugin-toggle-${selectedPlugin.id}`}
                        ariaLabel={t.enabled}
                        checked={selectedPlugin.enabled}
                        disabled={blocked}
                        onChange={(enabled) =>
                          void changePlugin("plugin.setEnabled", {
                            id: selectedPlugin.id,
                            enabled,
                          })
                        }
                      />
                    </div>
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={restarting}
                      loading={pluginBusy}
                      data-testid={`plugin-remove-${selectedPlugin.id}`}
                      onClick={() =>
                        void changePlugin("plugin.remove", {
                          id: selectedPlugin.id,
                        })
                      }
                    >
                      {t.removePlugin}
                    </Button>
                  </>
                )}
              </div>
            ) : tab === "mcp" && selectedMcp ? (
              <div className="flex flex-col gap-3">
                <div className="text-[13px] font-semibold text-ink-primary">
                  {selectedMcp.id}
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-[11px] text-ink-muted">
                    {t.commandLabel}
                  </span>
                  <code className="break-all rounded-[var(--r-sm)] bg-canvas px-2 py-1 font-mono text-[11px] text-ink-primary">
                    {selectedMcp.command}
                  </code>
                </div>
                {selectedMcp.args && selectedMcp.args.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] text-ink-muted">
                      {t.commandArgsLabel}
                    </span>
                    <code className="break-all rounded-[var(--r-sm)] bg-canvas px-2 py-1 font-mono text-[11px] text-ink-secondary">
                      {selectedMcp.args.join(" ")}
                    </code>
                  </div>
                ) : null}
                <div className="flex items-center justify-between text-[12px]">
                  <span className="text-ink-muted">{t.scopeLabel}</span>
                  <span className="font-mono text-[11px] text-ink-primary">
                    {selectedMcp.workspaceId ?? "*"}
                  </span>
                </div>
              </div>
            ) : tab === "clis" && selectedProbe ? (
              <div className="flex flex-col gap-3">
                <div className="flex items-center gap-2">
                  <AgentIcon agentId={selectedProbe.id} size="18" />
                  <span className="text-[13px] font-semibold text-ink-primary">
                    {selectedProbe.label}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[12px]">
                  <span className="text-ink-muted">{t.channelLabel}</span>
                  <span className="font-mono text-[11px] text-ink-primary">
                    {selectedProbe.channel}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[12px]">
                  <span className="text-ink-muted">{t.statusLabel}</span>
                  <StatusBadge
                    kind={cliBadge(selectedProbe).kind}
                    label={cliBadge(selectedProbe).label}
                  />
                </div>
                {selectedProbe.command ? (
                  <div className="flex flex-col gap-1">
                    <span className="text-[11px] text-ink-muted">
                      {t.commandLabel}
                    </span>
                    <code className="break-all rounded-[var(--r-sm)] bg-canvas px-2 py-1 font-mono text-[11px] text-ink-primary">
                      {selectedProbe.command}
                    </code>
                  </div>
                ) : null}
              </div>
            ) : (
              <EmptyState title={t.noSelection} />
            )}
          </SurfaceCard>
        </div>
      )}
    </SettingsPage>
  )
}

function publicServers(rows: McpServerEntry[]) {
  return Array.isArray(rows)
    ? rows.map(({ id, command, args, workspaceId, managed, envKeys }) => ({
        id,
        command,
        args,
        workspaceId,
        managed,
        envKeys,
      }))
    : []
}
