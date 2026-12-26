import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { useApp } from "../app-context.js"
import type { SettingsPanelSpec } from "../client-kernel.js"
import { SheetHeader } from "../components/SheetHeader.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { AgentIcon } from "../primitives/AgentIcon.js"
import { Button } from "../primitives/Button.js"
import { SegmentedControl } from "../primitives/SegmentedControl.js"
import { StatusBadge, type StatusKind } from "../primitives/StatusBadge.js"

export type PluginsViewTab = "plugins" | "mcp" | "clis"

interface HostPluginEntry {
  id: string
  enabled: boolean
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
 * a `Re-probe` button and read-only right detail panel.
 */
export function SettingsPluginsView({
  initialTab = "plugins",
}: {
  initialTab?: PluginsViewTab
}) {
  const { client, t } = useApp()
  const [tab, setTab] = useState<PluginsViewTab>(initialTab)
  const [hostPlugins, setHostPlugins] = useState<HostPluginEntry[] | null>(null)
  const [mcpServers, setMcpServers] = useState<McpServerEntry[] | null>(null)
  const [probes, setProbes] = useState<PresetProbeResult[] | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [probing, setProbing] = useState(false)
  const [errors, setErrors] = useState<Partial<Record<PluginsViewTab, string>>>(
    {},
  )

  useEffect(() => {
    setTab(initialTab)
    setSelectedId(null)
  }, [initialTab])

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
  function switchTab(next: PluginsViewTab) {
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

  const activeError = errors[tab] ?? null

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      data-testid="settings-plugins-view"
    >
      <SheetHeader
        actions={
          tab === "clis" ? (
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
        left={
          <span className="text-[14px] font-semibold tracking-[-0.015em] text-ink-primary">
            {t.pluginsAndMcp}
          </span>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto flex w-full max-w-[920px] flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SegmentedControl
              ariaLabel={t.pluginsAndMcp}
              onChange={switchTab}
              options={[
                { value: "plugins", label: t.plugins },
                { value: "mcp", label: t.mcpServers },
                { value: "clis", label: t.acpClis },
              ]}
              value={tab}
            />
            {tab !== "clis" ? (
              <span className="text-[12px] text-ink-muted">
                {t.restartToApply}
              </span>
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
                  onKeyDown={(e) => {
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
                    <label key={name}>
                      {label}
                      <input
                        className="mt-1 block w-full rounded-md bg-canvas p-2 font-mono"
                        name={name}
                        required={name !== "args"}
                      />
                    </label>
                  ))}
                  <label>
                    {t.mcpServerEnv}
                    <textarea
                      className="mt-1 block w-full rounded-md bg-canvas p-2 font-mono"
                      spellCheck={false}
                      name="env"
                    />
                  </label>
                  <div>
                    <Button size="sm" loading={busy} type="submit">
                      {t.save}
                    </Button>
                  </div>
                </form>
              )}
            </>
          )}
          {activeError ? (
            <div
              className="rounded-[var(--r-sm)] bg-status-fail px-3 py-2 text-[12px] text-status-fail-fg"
              data-testid="plugins-tab-error"
            >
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
                      onKeyDown={(e) => {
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
                        <label key={name}>
                          {label}
                          <input
                            className="mt-1 block w-full rounded-md bg-canvas p-2 font-mono"
                            name={name}
                            required={name !== "args"}
                          />
                        </label>
                      ))}
                      <label>
                        {t.mcpServerEnv}
                        <textarea
                          className="mt-1 block w-full rounded-md bg-canvas p-2 font-mono"
                          spellCheck={false}
                          name="env"
                        />
                      </label>
                      <div>
                        <Button size="sm" loading={busy} type="submit">
                          {t.save}
                        </Button>
                      </div>
                    </form>
                  )}
                </>
              )}
              {activeError}
            </div>
          ) : null}

          <div className="grid gap-4 md:grid-cols-[1fr_280px]">
            <div className="overflow-hidden rounded-[12px] bg-surface shadow-hairline">
              {tab === "plugins" ? (
                hostPlugins === null ? (
                  <div className="px-4 py-6 text-center text-[13px] text-ink-muted">
                    {t.loading}
                  </div>
                ) : hostPlugins.length === 0 ? (
                  <div className="px-4 py-6 text-center text-[13px] text-ink-muted">
                    {errors.plugins ? t.statusUnavailable : t.noHostPlugins}
                  </div>
                ) : (
                  hostPlugins.map((plugin) => {
                    const active = selectedPlugin?.id === plugin.id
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
                        <StatusBadge
                          kind={plugin.enabled ? "done" : "idle"}
                          label={plugin.enabled ? t.enabled : t.disabled}
                        />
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
                  <div className="px-4 py-6 text-center text-[13px] text-ink-muted">
                    {errors.mcp ? t.statusUnavailable : t.noMcpServers}
                  </div>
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
                <div className="px-4 py-6 text-center text-[13px] text-ink-muted">
                  {errors.clis ? t.statusUnavailable : t.noPresets}
                </div>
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
            </div>

            <aside
              className="rounded-[12px] bg-surface p-4 shadow-hairline"
              data-testid="plugins-detail-panel"
            >
              {tab === "plugins" && selectedPlugin ? (
                <div className="flex flex-col gap-3">
                  <div className="font-mono text-[13px] font-semibold text-ink-primary">
                    {selectedPlugin.id}
                  </div>
                  <div className="flex items-center justify-between text-[12px]">
                    <span className="text-ink-muted">{t.statusLabel}</span>
                    <StatusBadge
                      kind={selectedPlugin.enabled ? "done" : "idle"}
                      label={selectedPlugin.enabled ? t.enabled : t.disabled}
                    />
                  </div>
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
                <div className="py-6 text-center text-[12px] text-ink-muted">
                  {t.noSelection}
                </div>
              )}
            </aside>
          </div>
          {tab === "plugins" && <Panels />}
        </div>
      </div>
    </div>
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
function Panels() {
  const { ui, t } = useApp()
  const panels =
    useSyncExternalStore(
      (listener) => ui?.subscribe(listener) ?? (() => {}),
      () => ui?.get("settingsPanel"),
    ) ?? []
  return (
    <section className="grid gap-3 text-[13px]">
      <h2 className="font-semibold">{t.pluginSettingsPanels}</h2>
      {panels.length ? (
        panels.map((spec) => <Panel key={spec.id} spec={spec} />)
      ) : (
        <p className="text-ink-muted">{t.pluginSettingsPanelsEmpty}</p>
      )}
    </section>
  )
}
function Panel({ spec }: { spec: SettingsPanelSpec }) {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = host.current
    if (!el) return
    const dispose = spec.mount(el)
    return () => {
      dispose?.()
      el.replaceChildren()
    }
  }, [spec])
  return (
    <article className="grid gap-2 rounded-xl bg-surface p-4 shadow-hairline">
      <h3>
        {spec.title}{" "}
        <code className="rounded-full bg-subtle px-2 text-xs">
          {spec.namespace}
        </code>
      </h3>
      {spec.description && <p className="text-ink-muted">{spec.description}</p>}
      <div ref={host} />
    </article>
  )
}
