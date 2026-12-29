import {
  Button,
  Dialog,
  EmptyState,
  Field,
  Input,
  SegmentedControl,
  StatusBadge,
  SurfaceCard,
  Switch,
  Textarea,
} from "@heph/ui"
import { ArrowLeft, Plus, Trash2 } from "lucide-react"
import {
  Component,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react"
import { useApp } from "../app-context.js"
import type { UiSlotRegistry } from "../client-kernel.js"
import { DirectoryPicker } from "../components/DirectoryPicker.js"
import { SettingsPage } from "../components/SettingsPage.js"
import { SlotMount } from "../components/SlotMount.js"
import { useStore, useUiSlots } from "../hooks.js"
import { themePreview } from "../lib/color-themes.js"
import { isImeCompositionKey } from "../lib/ime.js"
import {
  type PluginRestartContext,
  savePluginRestart,
} from "../plugin-restart.js"
import type {
  HostPluginEntry,
  PluginChangeResult,
  PluginInstallTarget,
} from "../rpc-client.js"
import { requestDaemonRestart } from "./SettingsDaemonView.js"
import { PluginKindBadge, SettingsDiscoverTab } from "./SettingsDiscoverTab.js"

export type PluginsViewTab = "plugins" | "discover" | "mcp"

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
    locale,
    t,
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
  const [selectedId, setSelectedId] = useState<string | null>(
    restart?.selectedPluginId ?? null,
  )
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
    ]).then(([pluginsResult, mcpResult]) => {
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
      setErrors(nextErrors)
    })
    return () => {
      cancelled = true
    }
  }, [client])

  const [dirty, setDirty] = useState(false)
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
      if (method === "mcp.upsert") setAdding(false)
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
      if (method === "plugin.remove") setSelectedId(null)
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
      if (await requestDaemonRestart(client, endpoint?.url)) return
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
    setAdding(false)
    setTab(next)
    setSelectedId(null)
  }

  const selectedPlugin =
    tab === "plugins"
      ? (hostPlugins?.find((p) => p.id === selectedId) ??
        hostPlugins?.[0] ??
        null)
      : null
  const standalonePanels = panels.filter(
    (panel) =>
      !hostPlugins?.some(
        (plugin) => plugin.id === (panel.pluginId ?? panel.namespace),
      ),
  )
  const settingsPanels =
    selectedPlugin &&
    panels.filter(
      (panel) => (panel.pluginId ?? panel.namespace) === selectedPlugin.id,
    )
  const health = selectedPlugin?.health
  const selectedClientError = selectedPlugin && clientError(selectedPlugin)
  function pluginName(plugin: HostPluginEntry) {
    return (
      (locale === "zh-CN" ? plugin.nameZh : undefined) ??
      plugin.name ??
      plugin.id
    )
  }

  function pluginSource(plugin: HostPluginEntry) {
    if (plugin.id.startsWith("@core/")) return t.pluginBuiltInCore
    if (plugin.bundled) return t.pluginBuiltIn
    const source = plugin.source?.trim()
    if (!source || /^(?:dir:|file:|[a-z]:[\\/]|[\\/])/i.test(source))
      return t.pluginLocal
    const github = /^https?:\/\/github\.com\/(.+)/i.exec(source)
    return github ? github[1].replace(/\.git$/i, "") : source
  }

  function diagnostic(message: string) {
    const dir = selectedPlugin?.dir
    return dir ? message.replaceAll(dir, "…") : message
  }

  const selectedName = selectedPlugin && pluginName(selectedPlugin)
  const description =
    (locale === "zh-CN" ? selectedPlugin?.descriptionZh : undefined) ??
    selectedPlugin?.description
  const selectedError = health?.error ?? selectedPlugin?.error
  const selectedMcp =
    tab === "mcp"
      ? (mcpServers?.find(
          (s) => `${s.workspaceId ?? "*"}:${s.id}` === selectedId,
        ) ??
        mcpServers?.[0] ??
        null)
      : null
  const detailOpen =
    selectedId !== null && (selectedPlugin?.id === selectedId || !!selectedMcp)
  const activeError =
    tab === "discover"
      ? installError || errors.plugins
      : tab === "plugins" || tab === "mcp"
        ? errors[tab]
        : undefined

  return (
    <SettingsPage
      layout="split"
      id="settings-plugins-view"
      title={t.pluginsMcp}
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
              <Plus size={14} /> {t.installPlugin}
            </Button>
          </>
        ) : null
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <SegmentedControl<ManagerTab>
          className="flex-wrap"
          ariaLabel={t.pluginsMcp}
          onChange={switchTab}
          options={[
            { value: "plugins", label: t.installed },
            { value: "discover", label: t.discover },
            { value: "mcp", label: t.mcpServers },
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
        {tab === "mcp" ? (
          <span className="text-[12px] text-ink-muted">{t.restartToApply}</span>
        ) : null}
      </div>

      {tab === "plugins" && standalonePanels.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-ink-muted">
          {t.pluginSettingsPanels}
          {standalonePanels.map((panel) => (
            <Button
              key={panel.id}
              variant="secondary"
              size="sm"
              onClick={() =>
                navigate({ kind: "settings-plugin-panel", panelId: panel.id })
              }
            >
              {panel.iconMount && <SlotMount inline mount={panel.iconMount} />}
              {panel.getLabel?.() ?? panel.title}
            </Button>
          ))}
        </div>
      )}
      {tab === "mcp" && (
        <>
          {(!adding || !dirty) && (
            <div>
              <Button
                size="sm"
                data-testid="add-mcp-server-button"
                disabled={busy}
                onClick={() => {
                  setDirty(false)
                  setTabError("mcp", null)
                  setAdding(!adding)
                }}
              >
                {!adding && <Plus size={14} />}
                {adding ? t.cancel : t.addMcpServer}
              </Button>
            </div>
          )}
          {adding && (
            <form
              autoComplete="off"
              onChange={(event) =>
                setDirty(
                  Array.from(new FormData(event.currentTarget).values()).some(
                    (value) => String(value).trim(),
                  ),
                )
              }
              className="grid gap-3 rounded-xl bg-surface p-4 text-[13px] shadow-hairline"
              onKeyDownCapture={(e) => {
                if (isImeCompositionKey(e)) {
                  e.stopPropagation()
                  if (e.key === "Enter") e.preventDefault()
                }
              }}
              onSubmit={(e) => {
                e.preventDefault()
                if (dirty && !busy) add(e.currentTarget)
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
                    disabled={busy}
                    name={name}
                    required={name !== "args"}
                  />
                </Field>
              ))}
              <Field label={t.mcpServerEnv}>
                <Textarea
                  className="mt-1 font-mono"
                  spellCheck={false}
                  disabled={busy}
                  name="env"
                />
              </Field>
              {dirty && (
                <div className="flex justify-end gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      setTabError("mcp", null)
                      setAdding(false)
                    }}
                  >
                    {t.cancel}
                  </Button>
                  <Button size="sm" loading={busy} type="submit">
                    {t.save}
                  </Button>
                </div>
              )}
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
            <Field label={t.pluginSource}>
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
          role="alert"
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
        <div className="@container">
          <div className="grid items-start gap-4 @min-[42rem]:grid-cols-[minmax(0,1fr)_clamp(320px,36cqw,360px)]">
            <SurfaceCard
              className={`min-w-0 overflow-hidden divide-y-[0.5px] divide-hairline ${detailOpen ? "hidden @min-[42rem]:block" : ""}`}
            >
              {tab === "plugins" ? (
                hostPlugins === null ? (
                  <div className="px-4 py-6 text-center text-[13px] text-ink-muted">
                    {t.loading}
                  </div>
                ) : hostPlugins.length === 0 ? (
                  <EmptyState
                    title={
                      errors.plugins ? t.statusUnavailable : t.noHostPlugins
                    }
                  />
                ) : (
                  hostPlugins.map((plugin) => {
                    const active = selectedPlugin?.id === plugin.id
                    const theme = availableColorThemes.find(
                      (entry) => entry.pluginId === plugin.id,
                    )
                    return (
                      <button
                        className={`flex w-full cursor-pointer flex-wrap items-center justify-between gap-y-1 px-4 py-2.5 text-left transition-colors ${
                          active ? "@min-[42rem]:bg-active" : "hover:bg-hover"
                        }`}
                        data-testid={`plugin-row-${plugin.id}`}
                        key={plugin.id}
                        onClick={() => setSelectedId(plugin.id)}
                        type="button"
                      >
                        <span className="min-w-24 flex-1 truncate text-[13px] font-medium text-ink-primary">
                          {pluginName(plugin)}
                        </span>
                        {plugin.version && (
                          <span className="mx-2 mr-auto shrink-0 text-[11.5px] text-ink-muted">
                            {plugin.version}
                          </span>
                        )}
                        <span className="ml-2 flex shrink-0 items-center gap-2 whitespace-nowrap">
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
                        className="flex items-center gap-2 pr-3"
                      >
                        <button
                          className={`flex min-w-0 flex-1 cursor-pointer items-center justify-between gap-3  px-4 py-2.5 text-left transition-colors ${
                            active ? "@min-[42rem]:bg-active" : "hover:bg-hover"
                          }`}
                          data-testid={`mcp-row-${server.id}`}
                          onClick={() => setSelectedId(rowKey)}
                          type="button"
                        >
                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-medium text-ink-primary">
                              {server.id}
                            </div>
                          </div>
                          <span className="shrink-0 font-mono text-[11px] text-ink-muted">
                            {server.workspaceId ?? "*"}
                          </span>
                        </button>
                        {server.managed && (
                          <Button
                            size="icon-sm"
                            aria-label={t.removeMcpServer}
                            title={t.removeMcpServer}
                            variant="ghost"
                            disabled={busy}
                            onClick={() =>
                              void mutate("mcp.delete", { id: server.id })
                            }
                          >
                            <Trash2 size={14} />
                          </Button>
                        )}
                      </div>
                    )
                  })
                )
              ) : null}
            </SurfaceCard>
            <SurfaceCard
              className={`min-w-0 p-4 [overflow-wrap:anywhere] ${detailOpen ? "" : "hidden @min-[42rem]:block"}`}
              data-testid="plugins-detail-panel"
            >
              <Button
                size="sm"
                variant="ghost"
                className="mb-3 @min-[42rem]:hidden"
                onClick={() => setSelectedId(null)}
              >
                <ArrowLeft size={14} /> {t.pluginsBack}
              </Button>
              {tab === "plugins" && selectedPlugin ? (
                <div className="flex flex-col gap-3">
                  <div className="break-words">
                    <h3 className="text-[14px] font-semibold text-ink-primary">
                      {selectedName}
                    </h3>
                    {selectedName !== selectedPlugin.id && (
                      <div className="font-mono text-[11.5px] text-ink-muted">
                        {selectedPlugin.id}
                      </div>
                    )}
                  </div>
                  {description && (
                    <p className="break-words text-[12.5px] leading-relaxed text-ink-secondary">
                      {description}
                    </p>
                  )}
                  <dl className="space-y-2 border-t-[0.5px] border-hairline pt-3 text-[12px]">
                    {[
                      [t.pluginVersionLabel, selectedPlugin.version],
                      [t.pluginSourceLabel, pluginSource(selectedPlugin)],
                    ].map(
                      ([label, value]) =>
                        value && (
                          <div
                            key={label}
                            className="flex justify-between gap-3"
                          >
                            <dt className="shrink-0 text-ink-muted">{label}</dt>
                            <dd className="min-w-0 break-words text-right">
                              {value}
                            </dd>
                          </div>
                        ),
                    )}
                  </dl>
                  {(selectedError ||
                    selectedClientError != null ||
                    !!health?.missingServices.length ||
                    !!health?.capabilityGaps.length) && (
                    <div
                      data-testid="plugin-error-detail"
                      role="alert"
                      className="space-y-1 whitespace-pre-wrap break-words rounded-[var(--r-sm)] bg-status-fail p-3 text-[12px] text-status-fail-fg"
                    >
                      {selectedError && <div>{diagnostic(selectedError)}</div>}
                      {selectedClientError != null && (
                        <div>{diagnostic(selectedClientError)}</div>
                      )}
                      {!!health?.missingServices.length && (
                        <div>
                          <strong>{t.pluginMissingServices}</strong>{" "}
                          {diagnostic(health.missingServices.join(", "))}
                        </div>
                      )}
                      {!!health?.capabilityGaps.length && (
                        <div>
                          <strong>{t.pluginGaps}</strong>
                          <div>
                            {health.capabilityGaps
                              .map((gap) =>
                                [
                                  gap.side === "host"
                                    ? t.pluginHost
                                    : t.pluginClient,
                                  gap.capability,
                                  gap.reason && diagnostic(gap.reason),
                                ]
                                  .filter(Boolean)
                                  .join(" · "),
                              )
                              .join("\n")}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                  {settingsPanels?.map((settingsPanel) => (
                    <Button
                      key={settingsPanel.id}
                      size="sm"
                      variant="secondary"
                      onClick={() =>
                        navigate({
                          kind: "settings-plugin-panel",
                          panelId: settingsPanel.id,
                        })
                      }
                    >
                      {settingsPanels.length === 1
                        ? t.pluginsOpenSettings
                        : (settingsPanel.getLabel?.() ?? settingsPanel.title)}
                    </Button>
                  ))}
                  {sections.map((spec) => (
                    <ContributionBoundary
                      key={JSON.stringify([selectedPlugin.id, spec.id])}
                      fallback={t.pluginClientError}
                    >
                      <Contribution
                        render={() => spec.render(selectedPlugin)}
                      />
                    </ContributionBoundary>
                  ))}
                  {!selectedPlugin.bundled &&
                    !selectedPlugin.id.startsWith("@core/") && (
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
                  {!!selectedMcp.envKeys?.length && (
                    <div className="flex flex-wrap gap-1">
                      {selectedMcp.envKeys.map((key) => (
                        <code
                          className="rounded bg-subtle px-1 text-[11px]"
                          key={key}
                        >
                          {key}
                        </code>
                      ))}
                    </div>
                  )}{" "}
                  <div className="flex items-center justify-between text-[12px]">
                    <span className="text-ink-muted">{t.scopeLabel}</span>
                    <span className="font-mono text-[11px] text-ink-primary">
                      {selectedMcp.workspaceId ?? "*"}
                    </span>
                  </div>
                </div>
              ) : (
                <EmptyState title={t.noSelection} />
              )}
            </SurfaceCard>
          </div>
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
