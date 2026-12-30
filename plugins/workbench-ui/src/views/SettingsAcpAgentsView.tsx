import type { HostToolsPolicy } from "@heph/protocol"
import {
  Button,
  Dialog,
  Field,
  formatErrorMessage,
  Input,
  Select,
  SettingsCard,
  SettingsRow,
  Switch,
  useAsyncResource,
  useKeyedMutation,
} from "@heph/ui"
import { ChevronRight, Plus, RefreshCw } from "lucide-react"
import { useState } from "react"
import { useApp, useEndpointGeneration } from "../app-context.js"
import { CopyButton } from "../components/CopyButton.js"
import { SettingsPage } from "../components/SettingsPage.js"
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
import { showSettingsSaved } from "./settings-saved.js"

export interface Agent {
  id: string
  label: string
  isCustom?: boolean
  enabled: boolean
  available: boolean
  channel: string
  args?: string[]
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
  const action = useKeyedMutation()
  async function run(name: string, task: () => Promise<void>) {
    await action
      .run("agent", async () => {
        setBusy(name)
        await task()
      })
      .catch(() => {}) // The action exposes its error below.
  }
  return {
    busy: action.isPending("agent") ? busy : "",
    error: action.error === undefined ? "" : formatErrorMessage(action.error),
    run,
  }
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
  const generation = useEndpointGeneration()
  return <Agents key={generation} />
}
function Agents() {
  const { client, t, preferences, updatePreferences } = useApp()
  const key = client.endpointGeneration
  const [selected, select] = useState("")
  const [adding, setAdding] = useState(false)
  const resource = useAsyncResource(
    () => client.call<Agent[]>("acp.listAgentsConfig"),
    { key },
  )
  const agents = Array.isArray(resource.data) ? resource.data : []
  const loading =
    resource.status === "loading" || resource.status === "refreshing"
  const error =
    resource.status === "failed" ? formatErrorMessage(resource.error) : ""
  async function refresh(preferred?: string) {
    if (key !== client.endpointGeneration) return
    if (preferred) select(preferred)
    await resource.refresh()
  }
  const available = agents.filter((a) => a.enabled && a.available)
  const defaultId = available.length
    ? resolveDefaultPresetId(
        preferences.defaultAgentPresetId,
        available.map((a) => a.id),
      )
    : ""
  function setDefault(id: string) {
    updatePreferences({ defaultAgentPresetId: id })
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
            data-testid="acp-reprobe-button"
            aria-label={t.reprobe}
            title={t.reprobe}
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
      <SettingsCard title={t.defaultsSection}>
        <SettingsRow label={t.defaultAgentLabel}>
          <Select
            testId="default-agent-select"
            ariaLabel={t.defaultAgentLabel}
            value={defaultId}
            disabled={!available.length}
            placeholder={
              loading ? t.loading : error ? t.statusUnavailable : t.noPresets
            }
            onChange={setDefault}
            options={available.map((a) => ({
              value: a.id,
              label: a.label,
              icon: <AgentIcon agentId={a.id} size={16} />,
            }))}
          />
        </SettingsRow>
        <PermissionDefault />
        <HostToolsDefault />
      </SettingsCard>
      <SettingsCard title={t.installedAgents}>
        {error && (
          <p role="alert" className="p-3 text-status-fail-fg">
            {error}
          </p>
        )}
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
        {!error && !agents.length && (
          <p className="p-4 text-ink-secondary">
            {loading ? t.loading : t.noPresets}
          </p>
        )}
      </SettingsCard>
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
  const [policy, setPolicy] = useState<HostToolsPolicy>("agent")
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
  const { client, t } = useApp()
  const { id } = a
  const { busy, error, run } = useAction()
  const [output, setOutput] = useState("")
  const [nativeStatus, setNativeStatus] = useState<{
    agent: Agent
    exists: boolean
  }>()
  const [diagnosis, setDiagnosis] = useState<{
    agent: Agent
    report: Diagnosis
  }>()
  const report = diagnosis?.agent === a ? diagnosis.report : undefined

  const installHint = !a.available && a.installHint
  const installButton = a.canInstall && (
    <Button
      size="sm"
      loading={busy === "install"}
      variant="secondary"
      disabled={!!busy}
      aria-label={busy === "install" ? t.installingAgent : undefined}
      aria-live="polite"
      onClick={() =>
        run("install", async () => {
          select(id)
          setOutput("")
          setDiagnosis(undefined)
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
      {a.available ? t.installAgent : t.install}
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
          <span className="flex size-7 shrink-0 items-center justify-center">
            <AgentIcon agentId={id} size={20} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-1 @min-[32rem]/settings:flex-row @min-[32rem]/settings:items-center @min-[32rem]/settings:justify-between">
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate font-medium text-[13.5px]">
                {a.label}
              </span>
              {isDefault && (
                <span
                  data-testid={`default-agent-badge-${id}`}
                  className="shrink-0 rounded-full bg-subtle px-2 text-xs text-ink-secondary"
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
            <span className="flex shrink-0 items-center gap-1.5 text-xs text-ink-secondary">
              <Dot tone={!a.enabled ? "idle" : a.available ? "done" : "warn"} />
              <span className="truncate">
                {!a.enabled
                  ? t.disabled
                  : a.available
                    ? t.cliReady
                    : t.notInstalled}
              </span>
            </span>
          </span>
        </button>
        <div className="relative flex items-center gap-3">
          {!a.available && installButton ? (
            installButton
          ) : (
            <Switch
              ariaLabel={`${a.label} · ${t.enabled}`}
              checked={a.enabled}
              disabled={!!busy}
              onChange={(enabled) =>
                run("toggle", async () => {
                  await client.call("acp.updateAgentConfig", { id, enabled })
                  await refresh()
                })
              }
            />
          )}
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
              <dl className="space-y-2 text-xs">
                {a.resolvedPath && (
                  <div className={row}>
                    <dt className={muted}>{t.engineExecutable}</dt>
                    <dd className="flex min-w-0 flex-1 items-center justify-end gap-1">
                      <code className="break-all font-mono">
                        {a.resolvedPath}
                      </code>
                      <CopyButton value={a.resolvedPath} label={t.copyPath} />
                    </dd>
                  </div>
                )}
                <div className={row}>
                  <dt className={muted}>{t.engineChannel}</dt>
                  <dd className="ml-auto font-mono">
                    {a.channel === "missing" ? t.cliMissing : a.channel}
                  </dd>
                </div>
                {a.command && (
                  <div className={row}>
                    <dt className={muted}>{t.commandLabel}</dt>
                    <dd className="ml-auto break-all font-mono">
                      {[a.command, ...(a.args ?? [])].join(" ")}
                    </dd>
                  </div>
                )}
              </dl>
              <div className={row}>
                {a.available && a.enabled && !isDefault && (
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
                      setDiagnosis(undefined)
                      const report = await client.call<Diagnosis>(
                        "acp.diagnoseAgent",
                        { id },
                      )
                      setDiagnosis({ agent: a, report })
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
                  <CopyButton value={installHint} label={t.copy} />
                </div>
              )}
              {output && (
                <details open className="text-xs">
                  <summary>{t.engineInstallOutput}</summary>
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
                      {c.id === "version"
                        ? t.pluginVersionLabel
                        : c.id === "binary"
                          ? t.engineExecutable
                          : c.id === "acp"
                            ? t.engineHandshake
                            : c.label}
                      <span className="min-w-0 whitespace-pre-wrap break-all font-mono text-ink-secondary">
                        {c.detail}
                      </span>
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
  const { t } = useApp()
  const [level, setLevel] = useState(readDefaultAccessLevel)
  const [confirm, setConfirm] = useState(false)
  function apply(next: typeof level) {
    writeDefaultAccessLevel(next)
    setLevel(next)
    setConfirm(false)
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
function HostToolsDefault() {
  const { t } = useApp()
  const [tools, setTools] = useState(readDefaultHostToolsPolicy)
  const toolsOptions = [
    { value: "agent", label: t.hostToolsAgent },
    { value: "host", label: t.hostToolsHost },
  ] as const

  return (
    <SettingsRow
      label={t.defaultHostToolsPolicy}
      description={t.hostToolsPolicyDesc}
    >
      <Select<HostToolsPolicy>
        testId="default-host-tools-policy"
        ariaLabel={t.defaultHostToolsPolicy}
        options={toolsOptions}
        value={tools}
        onChange={(next) => {
          writeDefaultHostToolsPolicy(next)
          setTools(next)
        }}
      />
    </SettingsRow>
  )
}
