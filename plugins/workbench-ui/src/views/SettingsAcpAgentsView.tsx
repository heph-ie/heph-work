import type { HostToolsPolicy as ProfileToolsPolicy } from "@heph/protocol"
import {
  Button,
  Dialog,
  Field,
  Input,
  Select,
  SettingsCard,
  SettingsRow,
  Switch,
} from "@heph/ui"
import {
  ChevronRight,
  Copy,
  Download,
  Loader2,
  Plus,
  RefreshCw,
} from "lucide-react"
import { useCallback, useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import {
  ACCESS_LEVELS,
  accessLevelLabel,
  readDefaultAccessLevel,
  readDefaultHostToolsPolicy,
  writeDefaultAccessLevel,
  writeDefaultHostToolsPolicy,
} from "../lib/permissions.js"
import { resolveDefaultPresetId } from "../lib/project-helpers.js"
import { AgentIcon } from "../primitives/AgentIcon.js"
import { AgentLaunchSettings, argsOf, Policy } from "./AgentLaunchSettings.js"
import { AgentNativeConfig } from "./AgentNativeConfig.js"
import { SettingsPage } from "./SettingsPreferencesView.js"
import { showSettingsSaved } from "./settings-saved.js"

export type HostToolsPolicy = "auto" | "cli_only" | "host_tools"

export interface Agent {
  id: string
  label: string
  isCustom?: boolean
  enabled: boolean
  available: boolean
  channel: string
  command?: string
  resolvedPath?: string
  overrideCommand?: string
  overrideArgs?: string[]
  env: Record<string, string>
  hostToolsPolicy: HostToolsPolicy
  canInstall: boolean
  installHint?: string
  nativeConfigPath?: string
  nativeConfigExists?: boolean
}
interface Diagnosis {
  checks: {
    id: string
    label: string
    status: "pass" | "warn" | "fail"
    detail: string
  }[]
  modelsCount: number
  modesCount: number
}
const row = "flex flex-wrap items-center gap-2"
const muted = "text-xs text-ink-secondary"

function useAction() {
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  async function run(name: string, task: () => Promise<void>) {
    setBusy(name)
    setError("")
    try {
      await task()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy("")
    }
  }
  return { busy, error, run }
}
function Dot({ tone }: { tone: string }) {
  return (
    <span
      aria-hidden
      className="inline-block size-1.5 shrink-0 rounded-full"
      style={{ backgroundColor: `var(--status-${tone}-dot)` }}
    />
  )
}
export function SettingsAcpAgentsView() {
  const { client, t, preferences, updatePreferences, toast } = useApp()
  const [agents, setAgents] = useState<Agent[]>([])
  const [selected, select] = useState("")
  const [adding, setAdding] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const refresh = useCallback(
    async (preferred?: string) => {
      setLoading(true)
      setError("")
      try {
        const result = await client.call<Agent[]>("acp.listAgentsConfig")
        const list = Array.isArray(result) ? result : []
        setAgents(list)
        if (preferred) select(preferred)
      } catch (e) {
        setError(String(e))
      } finally {
        setLoading(false)
      }
    },
    [client],
  )
  useEffect(() => {
    void refresh()
  }, [refresh])
  const available = agents.filter((a) => a.enabled && a.available)
  const defaultId = available.length
    ? resolveDefaultPresetId(
        preferences.defaultAgentPresetId,
        available.map((a) => a.id),
      )
    : ""
  function setDefault(id: string) {
    updatePreferences({ defaultAgentPresetId: id })
    showSettingsSaved(toast, t.saved)
  }
  return (
    <SettingsPage
      id="settings-acp-agents-view"
      title={t.agentsPermissions}
      actions={
        <>
          <Button
            variant="secondary"
            size="icon-sm"
            aria-label={t.refresh}
            title={t.refresh}
            disabled={loading}
            onClick={() => refresh()}
          >
            <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
          </Button>
          <Button
            size="sm"
            variant="primary"
            data-testid="add-custom-acp-agent-button"
            onClick={() => setAdding(true)}
          >
            <Plus size={14} />
            {t.addCustomAgent}
          </Button>
        </>
      }
    >
      {error && (
        <p role="alert" className="p-3 text-status-fail-fg">
          {error}
        </p>
      )}
      <section className="space-y-2">
        <h2 className="font-medium text-sm">{t.defaultsSection}</h2>
        <SettingsCard className="divide-y-[0.5px]">
          <SettingsRow label={t.defaultAgentLabel}>
            <Select
              testId="default-agent-select"
              ariaLabel={t.defaultAgentLabel}
              value={defaultId}
              disabled={!available.length}
              placeholder={loading ? t.loading : t.noPresets}
              onChange={setDefault}
              options={available.map((a) => ({
                value: a.id,
                label: a.label,
                icon: <AgentIcon agentId={a.id} size={16} />,
              }))}
            />
          </SettingsRow>
          <PermissionDefault />
        </SettingsCard>
      </section>
      <section className="space-y-2">
        <h2 className="font-medium text-sm">{t.installedAgents}</h2>
        <SettingsCard className="divide-y-[0.5px]">
          {agents.map((a) => (
            <AgentRow
              key={a.id}
              agent={a}
              expanded={selected === a.id}
              select={select}
              isDefault={defaultId === a.id}
              setDefault={setDefault}
              refresh={refresh}
            />
          ))}
          {!agents.length && (
            <p className="p-4 text-ink-secondary">
              {loading ? t.loading : t.noPresets}
            </p>
          )}
        </SettingsCard>
      </section>
      <AdvancedDefaults />
      {adding && <AddAgent close={() => setAdding(false)} refresh={refresh} />}
    </SettingsPage>
  )
}
export type Refresh = (id?: string) => Promise<void>
function AddAgent({ close, refresh }: { close: () => void; refresh: Refresh }) {
  const { client, t, toast } = useApp()
  const [label, setLabel] = useState("")
  const [command, setCommand] = useState("")
  const [args, setArgs] = useState("")
  const [path, setPath] = useState("")
  const [policy, setPolicy] = useState<HostToolsPolicy>("auto")
  const { busy, error, run } = useAction()
  function create() {
    void run("create", async () => {
      const added = await client.call<Agent>("acp.addCustomAgent", {
        label: label.trim(),
        command: command.trim(),
        args: argsOf(args),
        nativeConfigPath: path.trim() || undefined,
        hostToolsPolicy: policy,
      })
      await refresh(added.id)
      showSettingsSaved(toast, t.saved)
      close()
    })
  }
  return (
    <Dialog
      open
      title={t.addCustomAgent}
      onClose={() => {
        if (!busy) close()
      }}
      closeLabel={t.close}
    >
      <fieldset disabled={!!busy} className="space-y-3">
        {(
          [
            [t.customAgentLabel, label, setLabel],
            [t.customAgentCommand, command, setCommand],
            [t.customAgentArgs, args, setArgs],
            [t.customAgentNativeConfig, path, setPath],
          ] as const
        ).map(([name, value, set]) => (
          <Field key={name} label={name}>
            <Input
              className="font-mono"
              value={value}
              onChange={(e) => set(e.target.value)}
            />
          </Field>
        ))}
        <Policy value={policy} onChange={setPolicy} />
        {error && (
          <p role="alert" className="text-status-fail-fg">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={close}>
            {t.cancel}
          </Button>
          <Button
            variant="primary"
            disabled={!label.trim() || !command.trim()}
            onClick={create}
          >
            {t.create}
          </Button>
        </div>
      </fieldset>
    </Dialog>
  )
}
function AgentRow({
  agent: a,
  expanded,
  select,
  isDefault,
  setDefault,
  refresh,
}: {
  agent: Agent
  expanded: boolean
  select: (id: string) => void
  isDefault: boolean
  setDefault: (id: string) => void
  refresh: Refresh
}) {
  const { client, t, toast } = useApp()
  const { id } = a
  const { busy, error, run } = useAction()
  const [output, setOutput] = useState("")
  const [nativeStatus, setNativeStatus] = useState<{
    agent: Agent
    exists: boolean
  }>()
  const [report, setReport] = useState<Diagnosis>()

  const installHint = !a.available && a.installHint
  async function copyHint(hint: string) {
    try {
      await navigator.clipboard.writeText(hint)
      toast.show({ title: t.copied, tone: "done" })
    } catch {
      toast.show({ title: t.failed, tone: "fail" })
    }
  }

  const installButton = a.canInstall && (
    <Button
      size={a.available ? "sm" : "icon-sm"}
      aria-label={a.available ? undefined : t.install}
      title={a.available ? undefined : t.install}
      variant="secondary"
      disabled={!!busy}
      aria-live="polite"
      onClick={() =>
        run("install", async () => {
          select(id)
          setOutput("")
          const result = await client.call<{
            command: string
            output: string
            exitCode: number
          }>("acp.installAgent", { id })
          setOutput(
            `$ ${result.command}\n${result.output}\n(exit ${result.exitCode})`,
          )
          await refresh()
        })
      }
    >
      {a.available ? (
        busy === "install" ? (
          t.installingAgent
        ) : (
          t.installAgent
        )
      ) : busy === "install" ? (
        <Loader2 className="animate-spin" size={14} />
      ) : (
        <Download size={14} />
      )}
    </Button>
  )
  return (
    <div data-testid={`acp-agent-item-${id}`}>
      <div className="relative flex items-center gap-3 px-4 py-3 hover:bg-hover">
        <button
          type="button"
          data-testid={`acp-agent-toggle-${id}`}
          aria-expanded={expanded}
          onClick={() => select(expanded ? "" : id)}
          className="flex min-w-0 flex-1 items-center gap-3 text-left after:absolute after:inset-0"
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-hairline bg-canvas/60">
            <AgentIcon agentId={id} size={20} />
          </span>
          <span className="min-w-0">
            <span className="flex items-center gap-2">
              <span className="truncate font-medium text-[13.5px]">
                {a.label}
              </span>
              {isDefault && (
                <span
                  data-testid={`default-agent-badge-${id}`}
                  className="rounded-full bg-subtle px-2 text-[11px] text-ink-secondary"
                >
                  {t.defaultAgentBadge}
                </span>
              )}
              {a.isCustom && (
                <span className="text-ink-secondary text-xs">
                  {t.customAgentTag}
                </span>
              )}
            </span>
            <span className="flex items-center gap-1.5 text-xs text-ink-secondary">
              <Dot tone={!a.enabled ? "idle" : a.available ? "done" : "warn"} />
              <span className="truncate">
                {!a.enabled
                  ? t.disabled
                  : a.available
                    ? [t.cliReady, a.channel].filter(Boolean).join(" · ")
                    : t.notInstalled}
              </span>
            </span>
          </span>
        </button>
        <div className="relative flex items-center gap-3">
          {!a.available && installButton}
          <Switch
            ariaLabel={`${a.label} · ${t.enabled}`}
            checked={a.enabled}
            disabled={!!busy}
            onChange={(enabled) =>
              run("toggle", async () => {
                await client.call("acp.updateAgentConfig", { id, enabled })
                showSettingsSaved(toast, t.saved)
                await refresh()
              })
            }
          />
        </div>
        <ChevronRight
          aria-hidden
          size={16}
          className={`pointer-events-none text-ink-secondary transition-transform ${expanded ? "rotate-90" : ""}`}
        />
      </div>
      {error && (
        <p role="alert" className="px-4 pb-3 text-status-fail-fg">
          {error}
        </p>
      )}
      {expanded && (
        <div className="grid grid-rows-[1fr] motion-safe:transition-[grid-template-rows] starting:grid-rows-[0fr]">
          <div className="overflow-hidden">
            <div className="space-y-4 border-hairline border-t-[0.5px] p-4">
              <div className={row}>
                {a.resolvedPath && a.resolvedPath !== a.command && (
                  <code className="mr-auto break-all font-mono text-xs text-ink-secondary">
                    {a.resolvedPath}
                  </code>
                )}
                {a.enabled && !isDefault && (
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid={`set-default-agent-${id}`}
                    onClick={() => setDefault(id)}
                  >
                    {t.setAsDefaultAgent}
                  </Button>
                )}
                {a.available && installButton}
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid="diagnose-acp-agent-button"
                  disabled={!!busy}
                  onClick={() =>
                    run("diagnose", async () => {
                      setReport(
                        await client.call<Diagnosis>("acp.diagnoseAgent", {
                          id,
                        }),
                      )
                    })
                  }
                >
                  {busy === "diagnose" ? t.diagnosingAgent : t.diagnoseAgent}
                </Button>
                {a.isCustom && (
                  <Button
                    variant="ghost"
                    className="text-status-fail-fg"
                    size="sm"
                    disabled={!!busy}
                    onClick={() =>
                      run("delete", async () => {
                        await client.call("acp.deleteCustomAgent", { id })
                        await refresh()
                      })
                    }
                  >
                    {t.deleteCustomAgent}
                  </Button>
                )}
              </div>
              {installHint && (
                <div className="flex items-center gap-2 rounded-md bg-subtle px-2 py-1">
                  <code className="overflow-x-auto whitespace-nowrap font-mono text-xs text-ink-secondary">
                    {installHint}
                  </code>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t.copy}
                    title={t.copy}
                    onClick={() => copyHint(installHint)}
                  >
                    <Copy size={14} />
                  </Button>
                </div>
              )}
              {output && (
                <details open className="text-xs">
                  <summary>{t.installAgent}</summary>
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-xs">
                    {output}
                  </pre>
                </details>
              )}
              {report && (
                <div className="space-y-2 text-xs">
                  {report.checks.map((c) => (
                    <div key={c.id} className={row}>
                      <Dot tone={c.status === "pass" ? "done" : c.status} />
                      <span className="sr-only">{c.status}</span>
                      {c.label}
                      <span className={muted}>{c.detail}</span>
                    </div>
                  ))}
                  <p>
                    {t.model} · {report.modelsCount}　{t.mode} ·{" "}
                    {report.modesCount}
                  </p>
                </div>
              )}

              <AgentLaunchSettings
                agent={a}
                refresh={refresh}
                disabled={!!busy}
              />
              <AgentNativeConfig
                agent={a}
                exists={
                  nativeStatus?.agent === a
                    ? nativeStatus.exists
                    : a.nativeConfigExists
                }
                onExistsChange={(exists) =>
                  setNativeStatus({ agent: a, exists })
                }
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function PermissionDefault() {
  const { t, toast } = useApp()
  const [level, setLevel] = useState(readDefaultAccessLevel)
  const [confirm, setConfirm] = useState(false)
  function apply(next: typeof level) {
    writeDefaultAccessLevel(next)
    setLevel(next)
    setConfirm(false)
    showSettingsSaved(toast, t.saved)
  }
  return (
    <SettingsRow label={t.defaultPermission}>
      <Select
        testId="default-permission-policy"
        ariaLabel={t.defaultPermission}
        value={level}
        options={ACCESS_LEVELS.map((value) => ({
          value,
          label: accessLevelLabel(value, {
            accessReadonly: t.accessReadonly,
            accessFullAccess: t.accessFullAccess,
            accessAsk: t.permissionAsk,
            accessAcceptEdits: t.permissionEdits,
          }),
        }))}
        onChange={(next) => {
          if (next === "full_access" && level !== next) setConfirm(true)
          else apply(next)
        }}
      />
      {confirm && (
        <Dialog
          open
          title={t.fullAccessConfirmTitle}
          closeLabel={t.close}
          onClose={() => setConfirm(false)}
        >
          <p className="text-ink-secondary">{t.fullAccessConfirmBody}</p>
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirm(false)}>
              {t.cancel}
            </Button>
            <Button
              data-testid="confirm-full-access"
              variant="destructive"
              onClick={() => apply("full_access")}
            >
              {t.fullAccessConfirmAction}
            </Button>
          </div>
        </Dialog>
      )}
    </SettingsRow>
  )
}
function AdvancedDefaults() {
  const { t, toast } = useApp()
  const [tools, setTools] = useState(readDefaultHostToolsPolicy)
  const toolsOptions = [
    { value: "agent", label: t.hostToolsAgent },
    { value: "host", label: t.hostToolsHost },
  ] as const

  return (
    <SettingsCard>
      <details className="group">
        <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3 font-medium">
          {t.advancedDefaults}
          <ChevronRight
            size={16}
            className="text-ink-secondary transition-transform group-open:rotate-90"
          />
        </summary>
        <div className="border-t-[0.5px] border-hairline">
          <SettingsRow
            label={t.defaultHostToolsPolicy}
            description={t.hostToolsPolicyDesc}
          >
            <Select<ProfileToolsPolicy>
              testId="default-host-tools-policy"
              ariaLabel={t.defaultHostToolsPolicy}
              options={toolsOptions}
              value={tools}
              onChange={(next) => {
                writeDefaultHostToolsPolicy(next)
                setTools(next)
                showSettingsSaved(toast, t.saved)
              }}
            />
          </SettingsRow>
        </div>
      </details>
    </SettingsCard>
  )
}
