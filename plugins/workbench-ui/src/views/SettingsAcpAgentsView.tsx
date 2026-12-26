import {
  Button,
  Dialog,
  Field,
  Input,
  SegmentedControl,
  StatusBadge,
  SurfaceCard,
  Switch,
  Textarea,
} from "@heph/ui"
import { useCallback, useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { resolveDefaultPresetId } from "../lib/project-helpers.js"
import { maskSensitiveConfig, secretMask } from "../lib/secret-mask.js"
import { AgentIcon } from "../primitives/AgentIcon.js"
import { SettingsPage } from "./SettingsPreferencesView.js"
import { showSettingsSaved } from "./settings-saved.js"

type HostToolsPolicy = "auto" | "cli_only" | "host_tools"

interface Agent {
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
  nativeConfigPath?: string
}
interface NativeFile {
  path: string
  exists: boolean
  content: string
  format: string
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
const card =
  "rounded-xl border border-hairline bg-surface p-4 space-y-3 shadow-hairline"
const previewStyle =
  "block w-full mt-1 rounded-md border border-hairline bg-canvas px-3 py-2 font-mono text-[12.5px] focus:outline-accent"
const row = "flex flex-wrap items-center gap-2"
const muted = "text-xs text-ink-secondary"

function argsOf(value: string) {
  return value.trim().split(/\s+/).filter(Boolean)
}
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
function Policy({
  value,
  onChange,
}: {
  value: HostToolsPolicy
  onChange: (v: HostToolsPolicy) => void
}) {
  const { t } = useApp()
  return (
    <div className={row}>
      <span>{t.hostToolsPolicy}</span>
      <SegmentedControl<HostToolsPolicy>
        ariaLabel={t.hostToolsPolicy}
        value={value}
        onChange={onChange}
        options={[
          { value: "auto", label: "auto" },
          { value: "cli_only", label: t.hostToolsAgent },
          { value: "host_tools", label: t.hostToolsHost },
        ]}
      />
    </div>
  )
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
  const { client, t, locale, preferences } = useApp()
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
        select(
          (prev) =>
            list.find((a) => a.id === (preferred ?? prev))?.id ??
            list[0]?.id ??
            "",
        )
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
  const effectiveDefaultId = resolveDefaultPresetId(
    preferences.defaultAgentPresetId,
    agents.filter((a) => a.enabled && a.available).map((a) => a.id),
  )
  const badge = (
    <span
      data-testid={`default-agent-badge-${effectiveDefaultId}`}
      className="shrink-0 rounded-full bg-status-done px-2 py-0.5 text-[11px] text-status-done-fg"
    >
      {t.defaultAgentBadge}
    </span>
  )
  const current = agents.find((a) => a.id === selected)
  return (
    <SettingsPage
      layout="split"
      id="settings-acp-agents-view"
      title={t.settingsAcpAgents}
      subtitle={t.settingsAcpAgentsSubtitle}
      actions={
        <>
          <Button
            variant="secondary"
            size="sm"
            disabled={loading}
            onClick={() => refresh()}
          >
            {t.reprobe}
          </Button>
          <Button
            size="sm"
            variant="primary"
            data-testid="add-custom-acp-agent-button"
            onClick={() => setAdding(true)}
          >
            + {t.addCustomAgent}
          </Button>
        </>
      }
    >
      {error && (
        <p role="alert" className="p-3 text-status-fail-fg">
          {error}
        </p>
      )}
      <SurfaceCard className="flex min-w-0">
        <aside className="w-[230px] max-w-[34%] overflow-y-auto border-r border-hairline p-2">
          {agents.map((a) => (
            <button
              type="button"
              key={a.id}
              data-testid={`acp-agent-item-${a.id}`}
              aria-pressed={a === current}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left hover:bg-hover aria-pressed:bg-canvas"
              onClick={() => select(a.id)}
            >
              <AgentIcon agentId={a.id} size={18} />
              <span className="min-w-0">
                <span className="block truncate font-medium">
                  {a.label}{" "}
                  {a.isCustom && (
                    <small className="rounded-full border border-hairline px-1.5 text-ink-secondary">
                      {locale === "en" ? "Custom" : "自定义"}
                    </small>
                  )}
                </span>
                <span className="flex items-center gap-1.5 text-xs text-ink-secondary">
                  <Dot
                    tone={!a.enabled ? "idle" : a.available ? "done" : "warn"}
                  />
                  {!a.enabled
                    ? t.disabled
                    : a.available
                      ? a.channel
                      : t.cliMissing}
                </span>
              </span>
              {a.id === effectiveDefaultId && badge}
            </button>
          ))}
        </aside>
        {current ? (
          <Detail
            defaultBadge={current.id === effectiveDefaultId ? badge : null}
            key={current.id}
            agent={current}
            refresh={refresh}
          />
        ) : (
          <p className="m-auto text-ink-secondary">
            {loading ? t.loading : t.noPresets}
          </p>
        )}
      </SurfaceCard>
      {adding && <AddAgent close={() => setAdding(false)} refresh={refresh} />}
    </SettingsPage>
  )
}
type Refresh = (id?: string) => Promise<void>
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
      closeLabel={t.cancel}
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
function Detail({
  agent: a,
  refresh,
  defaultBadge,
}: {
  defaultBadge: React.ReactNode
  agent: Agent
  refresh: Refresh
}) {
  const { client, t, toast, preferences, updatePreferences } = useApp()
  const { id } = a
  const { busy, error, run } = useAction()
  const [output, setOutput] = useState("")
  const [report, setReport] = useState<Diagnosis>()
  const initial = {
    command: a.overrideCommand ?? (a.isCustom ? (a.command ?? "") : ""),
    args: a.overrideArgs?.join(" ") ?? "",
    policy: a.hostToolsPolicy,
    env: Object.entries(a.env ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
  }
  const [draft, setDraft] = useState<typeof initial>()
  const form = draft ?? initial
  const dirty = JSON.stringify(form) !== JSON.stringify(initial)
  const [show, setShow] = useState(false)
  function save() {
    void run("save", async () => {
      const entries = form.env
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => {
          const i = line.indexOf("=")
          if (i < 1) throw new Error(t.envVarsHint)
          return [line.slice(0, i).trim(), line.slice(i + 1)]
        })
      await client.call("acp.updateAgentConfig", {
        id,
        command: form.command.trim(),
        args: form.args === initial.args ? a.overrideArgs : argsOf(form.args),
        env: Object.fromEntries(entries),
        hostToolsPolicy: form.policy,
      })
      await refresh(id)
      setDraft(undefined)
      setShow(false)
      showSettingsSaved(toast, t.saved)
    })
  }
  return (
    <div className="min-w-0 flex-1 space-y-4 overflow-y-auto p-5">
      <div className={row}>
        <AgentIcon agentId={id} size={24} />
        <h3 className="font-semibold text-base">{a.label}</h3>
        {defaultBadge}
        {a.enabled && preferences.defaultAgentPresetId !== id && (
          <Button
            size="sm"
            variant="secondary"
            data-testid={`set-default-agent-${id}`}
            onClick={() => {
              updatePreferences({ defaultAgentPresetId: id })
              showSettingsSaved(toast, t.saved)
            }}
          >
            {t.setAsDefaultAgent}
          </Button>
        )}
        <StatusBadge
          kind={!a.enabled ? "idle" : a.available ? "done" : "needs-you"}
          label={
            !a.enabled ? t.disabled : a.available ? t.cliReady : t.cliMissing
          }
        />
        <Switch
          ariaLabel={t.enabled}
          checked={a.enabled}
          disabled={!!busy}
          onChange={(enabled) =>
            run("toggle", async () => {
              await client.call("acp.updateAgentConfig", { id, enabled })
              showSettingsSaved(toast, t.saved)
              await refresh(id)
            })
          }
        />
        <div className="ml-auto flex flex-wrap gap-2">
          {a.canInstall && (
            <Button
              size="sm"
              variant="secondary"
              disabled={!!busy}
              onClick={() =>
                run("install", async () => {
                  setOutput("")
                  const result = await client.call<{
                    command: string
                    output: string
                    exitCode: number
                  }>("acp.installAgent", { id })
                  setOutput(
                    `$ ${result.command}\n${result.output}\n(exit ${result.exitCode})`,
                  )
                  await refresh(id)
                })
              }
            >
              {busy === "install" ? t.installingAgent : t.installAgent}
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            data-testid="diagnose-acp-agent-button"
            disabled={!!busy}
            onClick={() =>
              run("diagnose", async () => {
                setReport(
                  await client.call<Diagnosis>("acp.diagnoseAgent", { id }),
                )
              })
            }
          >
            {busy === "diagnose" ? t.diagnosingAgent : t.diagnoseAgent}
          </Button>
          {a.isCustom && (
            <Button
              variant="destructive"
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
      </div>
      {defaultBadge && <p className={muted}>{t.defaultAgentDesc}</p>}
      <code className="block break-all text-xs text-ink-secondary">
        {a.resolvedPath ?? a.command}
      </code>
      {output && (
        <details open className={card}>
          <summary>{t.installAgent}</summary>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-xs">
            {output}
          </pre>
        </details>
      )}
      {report && (
        <SurfaceCard className="space-y-3 p-4">
          {report.checks.map((c) => (
            <div key={c.id} className={row}>
              <Dot tone={c.status === "pass" ? "done" : c.status} />
              <span className="sr-only">{c.status}</span>
              {c.label}
              <span className={muted}>{c.detail}</span>
            </div>
          ))}
          <p>
            {t.model} · {report.modelsCount}　{t.mode} · {report.modesCount}
          </p>
        </SurfaceCard>
      )}
      <SurfaceCard className="p-4">
        <fieldset className="min-w-0 space-y-3" disabled={!!busy}>
          <h3 className="font-semibold">{t.launchAndEnv}</h3>
          <Field label={t.commandOverride}>
            <Input
              className="font-mono"
              placeholder={t.commandOverridePlaceholder}
              value={form.command}
              onChange={(e) => setDraft({ ...form, command: e.target.value })}
            />
          </Field>
          <Field label={t.argsOverride}>
            <Input
              className="font-mono"
              value={form.args}
              onChange={(e) => setDraft({ ...form, args: e.target.value })}
            />
          </Field>
          <Policy
            value={form.policy}
            onChange={(policy) => setDraft({ ...form, policy })}
          />
          <div>
            <div className="flex items-center justify-between">
              {t.envVars}
              <Button size="sm" variant="ghost" onClick={() => setShow(!show)}>
                {show ? t.hideSecrets : t.showSecrets}
              </Button>
            </div>
            <Textarea
              mono
              aria-label={t.envVars}
              spellCheck={false}
              readOnly={!show}
              value={
                show
                  ? form.env
                  : form.env.replace(/^([^=\n]+=).*$/gm, "$1••••••")
              }
              onChange={(e) => setDraft({ ...form, env: e.target.value })}
            />
            <p className={muted}>{t.envVarsHint}</p>
          </div>
          {error && (
            <p role="alert" className="text-status-fail-fg">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2 border-t border-hairline pt-3">
            <Button
              size="sm"
              variant="ghost"
              disabled={!dirty}
              onClick={() => {
                setDraft(undefined)
                setShow(false)
              }}
            >
              {t.resetDefault}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!dirty || (!!a.isCustom && !form.command.trim())}
              onClick={save}
            >
              {t.save}
            </Button>
          </div>
        </fieldset>
      </SurfaceCard>
      <NativeEditor id={id} path={a.nativeConfigPath} />
    </div>
  )
}
function NativeEditor({ id, path }: { id: string; path?: string }) {
  const { client, t, toast } = useApp()
  const [file, setFile] = useState<NativeFile>()
  const [rawDraft, setRawDraft] = useState<string>()
  const editingRaw = rawDraft !== undefined
  const preview =
    file && !editingRaw ? maskSensitiveConfig(file.content) : undefined
  const [request, reload] = useState({ id })
  const [loading, setLoading] = useState(true)
  const [readError, setReadError] = useState("")
  const { busy, error, run } = useAction()
  useEffect(() => {
    let active = true
    setLoading(true)
    setReadError("")
    setRawDraft(undefined)
    async function read() {
      try {
        const data = await client.call<NativeFile>(
          "acp.readNativeConfig",
          request,
        )
        if (active && data) {
          setFile(data)
          setRawDraft(undefined)
        }
      } catch (e) {
        if (active) setReadError(String(e))
      } finally {
        if (active) setLoading(false)
      }
    }
    void read()
    return () => {
      active = false
    }
  }, [client, request])
  const location = file?.path ?? path
  return (
    <SurfaceCard className="space-y-3 p-4">
      <h3 className="font-semibold">{t.nativeConfigFile}</h3>
      <div className={row}>
        <code className="break-all text-xs">{location}</code>
        {file && (
          <StatusBadge
            kind={file.exists ? "done" : "idle"}
            label={file.exists ? t.nativeConfigExists : t.nativeConfigMissing}
          />
        )}
        {location && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              run("copy", async () => {
                await navigator.clipboard.writeText(location)
                toast.show({ title: t.copied, tone: "done" })
              })
            }
          >
            {t.copyPath}
          </Button>
        )}
        <Button
          size="sm"
          variant="secondary"
          disabled={loading || !!busy}
          onClick={() => reload({ id })}
        >
          {t.reloadNativeConfig}
        </Button>
      </div>
      {file && preview && (
        <>
          <pre
            data-testid="acp-native-config-preview"
            className={`${previewStyle} min-h-[200px] max-h-96 overflow-auto whitespace-pre-wrap break-all`}
          >
            {preview.masked}
          </pre>
          <div className={row}>
            {preview.redactedCount > 0 && (
              <span className={muted}>{t.nativeConfigMasked}</span>
            )}
            <Button
              variant="ghost"
              size="sm"
              disabled={!!busy || loading}
              onClick={() =>
                run("copy", async () => {
                  await navigator.clipboard.writeText(preview.masked)
                  toast.show({ title: t.copied, tone: "done" })
                })
              }
            >
              {t.copy}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              data-testid="acp-native-config-reveal"
              disabled={!!busy || loading}
              onClick={() => setRawDraft(file.content)}
            >
              {t.nativeConfigReveal}
            </Button>
          </div>
        </>
      )}
      {file && editingRaw && (
        <>
          <Textarea
            aria-label={t.nativeConfigFile}
            mono
            className="min-h-[200px]"
            spellCheck={false}
            disabled={loading || !!busy}
            value={rawDraft}
            onChange={(e) => setRawDraft(e.target.value)}
          />
          <p className={muted}>{t.nativeConfigBackupNotice}</p>
          <div className={row}>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setRawDraft(undefined)}
            >
              {t.nativeConfigHide}
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-testid="save-native-config-button"
              disabled={
                loading ||
                !!busy ||
                rawDraft === file.content ||
                rawDraft.includes(secretMask)
              }
              onClick={() =>
                run("write", async () => {
                  await client.call("acp.writeNativeConfig", {
                    id,
                    content: rawDraft,
                  })
                  setFile({ ...file, content: rawDraft, exists: true })
                  setRawDraft(undefined)
                  showSettingsSaved(toast, t.saved)
                })
              }
            >
              {t.saveNativeConfig}
            </Button>
          </div>
        </>
      )}
      {(readError || error) && (
        <p role="alert" className="text-status-fail-fg">
          {editingRaw ? readError || error : t.failed}
        </p>
      )}
    </SurfaceCard>
  )
}
