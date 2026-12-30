import type { HostToolsPolicy, PermissionPolicy } from "@heph/protocol"
import {
  Button,
  Dialog,
  Field,
  Input,
  SegmentedControl,
  Select,
  SettingsRow,
} from "@heph/ui"
import { Eye, EyeOff, Plus, Trash2 } from "lucide-react"
import { type ReactNode, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { CliOptionsProbeSection } from "../components/CliOptionsProbeSection.js"
import { ACCESS_LEVELS, accessLevelLabel } from "../lib/permissions.js"
import type { Agent, Refresh } from "./SettingsAcpAgentsView.js"
import { showSettingsSaved } from "./settings-saved.js"

export function argsOf(value: string) {
  return value.trim().split(/\s+/).filter(Boolean)
}

export function Policy({
  value,
  onChange,
  onInherit,
}: {
  value: HostToolsPolicy | undefined
  onChange: (v: HostToolsPolicy) => void
  onInherit?: () => void
}) {
  const { t } = useApp()
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="font-medium text-label">{t.hostToolsPolicy}</span>
      <SegmentedControl<HostToolsPolicy | "inherit">
        ariaLabel={t.hostToolsPolicy}
        value={value ?? "inherit"}
        onChange={(next) =>
          next === "inherit" ? onInherit?.() : onChange(next)
        }
        options={[
          ...(onInherit
            ? [{ value: "inherit" as const, label: t.hostToolsInherited }]
            : []),
          { value: "agent", label: t.hostToolsAgent },
          { value: "host", label: t.hostToolsHost },
        ]}
      />
    </div>
  )
}

export function AgentLaunchSettings({
  agent,
  refresh,
  disabled,
  children,
}: {
  children: ReactNode
  agent: Agent
  refresh: Refresh
  disabled?: boolean
}) {
  const { t, client, toast } = useApp()
  const nextId = useRef(0)
  const initial = {
    command:
      agent.overrideCommand ?? (agent.isCustom ? (agent.command ?? "") : ""),
    args: agent.overrideArgs?.join(" ") ?? "",
    policy: agent.hostToolsPolicy,
    modelId: agent.defaultModel ?? undefined,
    configOptions: agent.defaultConfigOptions ?? {},
    permissionPolicy: agent.permissionPolicy ?? "ask",
    env: Object.entries(agent.env ?? {}).map(([key, value]) => ({
      id: `existing-${key}`,
      key,
      value,
    })),
  }
  const [draft, setDraft] = useState<typeof initial>()
  const [revealed, setRevealed] = useState<Set<string>>(new Set())
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const form = draft ?? initial
  const dirty = JSON.stringify(form) !== JSON.stringify(initial)
  const keys = form.env.map(({ key }) => key.trim())
  const invalid =
    keys.some((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) ||
    new Set(keys).size !== keys.length

  function reset() {
    setDraft(undefined)
    setRevealed(new Set())
    setError("")
  }

  async function save() {
    setSaving(true)
    setError("")
    try {
      await client.call("acp.updateAgentConfig", {
        id: agent.id,
        ...(form.command !== initial.command && {
          command: form.command.trim(),
        }),
        ...(form.args !== initial.args && { args: argsOf(form.args) }),
        ...(JSON.stringify(form.env) !== JSON.stringify(initial.env) && {
          env: Object.fromEntries(
            form.env.map(({ key, value }) => [key.trim(), value]),
          ),
        }),
        ...(form.policy !== initial.policy && { hostToolsPolicy: form.policy }),
        ...(form.modelId !== initial.modelId && {
          defaultModel: form.modelId ?? null,
        }),
        ...(JSON.stringify(form.configOptions) !==
          JSON.stringify(initial.configOptions) && {
          defaultConfigOptions: form.configOptions,
        }),
        ...(form.permissionPolicy !== initial.permissionPolicy && {
          permissionPolicy: form.permissionPolicy,
        }),
      })
      await refresh()
      reset()
      showSettingsSaved(toast, t.saved)
    } catch (e) {
      setError(String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <fieldset
      aria-label={t.launchAndEnv}
      className="min-w-0 space-y-3"
      disabled={disabled || saving}
    >
      <CliOptionsProbeSection
        providerId={agent.id}
        enabled={agent.enabled && agent.available}
        modelId={form.modelId}
        configOptions={form.configOptions}
        testIdPrefix={agent.id}
        onChange={(patch) => setDraft({ ...form, ...patch })}
      />
      <PermissionDefault
        level={form.permissionPolicy}
        testId={`${agent.id}-permission-policy`}
        onChange={(permissionPolicy) => setDraft({ ...form, permissionPolicy })}
      />
      <Policy
        value={form.policy}
        onChange={(policy) => setDraft({ ...form, policy })}
      />
      <details className="space-y-3">
        <summary className="cursor-pointer text-label text-ink-secondary">
          {t.launchAndEnv}
        </summary>
        <div className="grid gap-3 @min-[32rem]/settings:grid-cols-2">
          <Field label={t.commandOverride}>
            <Input
              className="font-mono"
              placeholder={
                agent.command ||
                agent.resolvedPath ||
                t.commandOverridePlaceholder
              }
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
        </div>
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-label">{t.envVars}</span>
            <Button
              size="icon-sm"
              aria-label={t.addEnvVar}
              title={t.addEnvVar}
              variant="ghost"
              onClick={() =>
                setDraft({
                  ...form,
                  env: [
                    ...form.env,
                    { id: `new-${nextId.current++}`, key: "", value: "" },
                  ],
                })
              }
            >
              <Plus size={14} />
            </Button>
          </div>
          {form.env.map((row) => {
            const visible = revealed.has(row.id)
            const toggle = visible ? t.hideSecrets : t.showSecrets
            function edit(patch: { key?: string; value?: string }) {
              setDraft({
                ...form,
                env: form.env.map((item) =>
                  item === row ? { ...item, ...patch } : item,
                ),
              })
            }
            return (
              <div
                key={row.id}
                className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto_auto] items-center gap-1.5"
              >
                <Input
                  size="sm"
                  className="font-mono"
                  aria-label={t.envKeyPlaceholder}
                  placeholder={t.envKeyPlaceholder}
                  spellCheck={false}
                  autoComplete="off"
                  value={row.key}
                  onChange={(e) => edit({ key: e.target.value })}
                />
                <Input
                  size="sm"
                  className="font-mono"
                  aria-label={t.envValuePlaceholder}
                  placeholder={t.envValuePlaceholder}
                  type={visible ? "text" : "password"}
                  autoComplete="new-password"
                  spellCheck={false}
                  value={row.value}
                  onChange={(e) => edit({ value: e.target.value })}
                />
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={toggle}
                  title={toggle}
                  onClick={() => {
                    const next = new Set(revealed)
                    if (visible) next.delete(row.id)
                    else next.add(row.id)
                    setRevealed(next)
                  }}
                >
                  {visible ? <EyeOff size={14} /> : <Eye size={14} />}
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t.remove}
                  title={t.remove}
                  onClick={() =>
                    setDraft({
                      ...form,
                      env: form.env.filter((item) => item !== row),
                    })
                  }
                >
                  <Trash2 size={14} />
                </Button>
              </div>
            )
          })}
          {invalid && keys.every(Boolean) && (
            <p role="alert" className="text-xs text-status-fail-fg">
              {t.envKeyError}
            </p>
          )}
        </div>
        {children}
      </details>
      {error && (
        <p role="alert" className="text-status-fail-fg">
          {error}
        </p>
      )}
      {dirty && (
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={reset}>
            {t.cancel}
          </Button>
          <Button
            size="sm"
            variant="primary"
            loading={saving}
            disabled={invalid || (!!agent.isCustom && !form.command.trim())}
            onClick={save}
          >
            {t.save}
          </Button>
        </div>
      )}
    </fieldset>
  )
}

export function PermissionDefault({
  level,
  onChange,
  testId,
}: {
  level: PermissionPolicy
  onChange: (value: PermissionPolicy) => void
  testId: string
}) {
  const { t } = useApp()
  const [confirm, setConfirm] = useState(false)
  function apply(next: typeof level) {
    onChange(next)
    setConfirm(false)
  }
  return (
    <SettingsRow label={t.defaultPermission}>
      <Select
        testId={testId}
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
