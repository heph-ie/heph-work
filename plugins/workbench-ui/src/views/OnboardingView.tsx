import type { Workspace } from "@heph/protocol"
import { formatErrorMessage } from "@heph/ui"
import { useEffect, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { DirectoryPicker } from "../components/DirectoryPicker.js"
import { isMacDesktop } from "../lib/desktop.js"
import { isImeCompositionKey } from "../lib/ime.js"
import {
  engineLabel,
  resolveDefaultPresetId,
  upsertEntity,
} from "../lib/project-helpers.js"
import type { EnginePreset } from "../lib/useEngineIds.js"
import { AgentIcon, BRANDED_PRESET_IDS } from "../primitives/AgentIcon.js"
import { Button } from "../primitives/Button.js"
import { StatusBadge, type StatusKind } from "../primitives/StatusBadge.js"

interface PresetProbeResult extends EnginePreset {
  channel: "binary" | "npx" | "uvx" | "missing"
  command?: string
}

function basename(path: string) {
  return (
    path
      .trim()
      .split(/[\\/]+/)
      .filter(Boolean)
      .at(-1) ?? ""
  )
}
function OnboardingBrandMark() {
  return (
    <svg aria-hidden="true" height="18" viewBox="0 0 128 128" width="18">
      <rect fill="currentColor" height="112" rx="28" width="112" x="8" y="8" />
      <rect fill="var(--bg-tray)" height="64" rx="3" width="14" x="35" y="32" />
      <rect fill="var(--bg-tray)" height="64" rx="3" width="14" x="79" y="32" />
      <rect fill="var(--bg-tray)" height="14" rx="3" width="18" x="55" y="57" />
    </svg>
  )
}

export interface OnboardingViewProps {
  onSkip: () => void
  onComplete: () => void
}

export function OnboardingView({
  onSkip,
  onComplete: onDone,
}: OnboardingViewProps) {
  const { client, stores, t, navigate, preferences, updatePreferences } =
    useApp()
  const [step, setStep] = useState<1 | 2>(1)
  const [name, setName] = useState("")
  const [rootPath, setRootPath] = useState("")
  const [choice, setChoice] = useState<string>()
  const [probes, setProbes] = useState<Record<
    string,
    PresetProbeResult
  > | null>(null)
  const [probeError, setProbeError] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const workspaceRef = useRef<Workspace | null>(null)

  useEffect(() => {
    let active = true
    client
      .call<PresetProbeResult[]>("acp.probePresets")
      .then((results) => {
        if (active)
          setProbes(
            Object.fromEntries(results.map((entry) => [entry.id, entry])),
          )
      })
      .catch(() => {
        if (active) {
          setProbeError(true)
          setProbes({})
        }
      })
    return () => {
      active = false
    }
  }, [client])
  const presetIds = [
    ...new Set([...BRANDED_PRESET_IDS, ...Object.keys(probes ?? {})]),
  ].filter((id) => probes?.[id]?.enabled !== false)
  const availableIds = presetIds.filter((id) => probes?.[id]?.available)
  const selectedPresetId =
    choice ??
    resolveDefaultPresetId(preferences.defaultAgentPresetId, availableIds)
  function cliBadge(providerId: string): { kind: StatusKind; label: string } {
    if (probes === null) {
      return { kind: "idle", label: t.loading }
    }
    const probe = probes[providerId]
    if (!probe && probeError) {
      return { kind: "idle", label: t.statusUnavailable }
    }
    if (probe?.available && probe.channel === "binary") {
      return { kind: "done", label: t.installed }
    }
    if (
      probe?.available &&
      (probe.channel === "npx" || probe.channel === "uvx")
    ) {
      return {
        kind: "needs-you",
        label: probe.channel === "uvx" ? "uvx" : t.cliNpx,
      }
    }
    return { kind: "failed", label: t.cliMissing }
  }

  function handleStep1Next() {
    if (!name.trim() || !rootPath.trim()) {
      setError(t.workspaceRequired)
      return
    }
    setError(null)
    setStep(2)
  }
  async function handleComplete() {
    if (submittingRef.current) return
    submittingRef.current = true
    setSubmitting(true)
    setError(null)
    try {
      // The first submitted draft resolves this choice to its global engine.
      if (availableIds.length || probeError)
        updatePreferences({ defaultAgentPresetId: selectedPresetId })
      workspaceRef.current ??= await client.call<Workspace>(
        "workspace.create",
        { name: name.trim(), rootPath: rootPath.trim() },
      )
      const workspace = workspaceRef.current
      stores.workspace.set((prev) => upsertEntity(prev, workspace))
      navigate({ kind: "start", workspaceId: workspace.id })
      onDone()
    } catch (cause) {
      setError(formatErrorMessage(cause))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }
  const macDesktop = isMacDesktop()
  return (
    <div
      className="flex h-screen min-h-0 flex-col bg-canvas p-2"
      data-testid="onboarding-view"
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--r-sheet)] bg-surface shadow-sheet">
        {/* Subtle inset breadcrumb bar for Onboarding */}
        <header
          className={`flex h-[46px] shrink-0 items-center justify-between border-b border-hairline pr-5 text-[12px] ${
            macDesktop ? "app-drag pl-[84px]" : "pl-5"
          }`}
        >
          <div className="flex items-center gap-2">
            {!macDesktop ? (
              <>
                <span className="inline-flex items-center gap-1.5 font-semibold tracking-[-0.015em] text-ink-primary">
                  <OnboardingBrandMark />
                  <span>{t.appName}</span>
                </span>
                <span className="text-ink-placeholder">/</span>
              </>
            ) : null}
            <span className="font-medium text-ink-secondary">
              {t.gettingStarted}
            </span>
          </div>
          <span className="font-mono text-[11px] text-ink-muted tabular-nums">
            {t.onboardingStep(step)}
          </span>
        </header>

        <div className="flex flex-1 min-h-0 overflow-y-auto px-6 py-10">
          <div className="m-auto w-full max-w-[480px]">
            <section className="flex flex-col gap-5">
              <h1 className="text-[22px] font-semibold tracking-[-0.025em] text-ink-primary">
                {step === 1 ? t.onboardingTitleProject : t.defaultAgentLabel}
              </h1>
              {step === 1 ? (
                <div className="flex flex-col gap-4 rounded-[12px] bg-surface p-5 shadow-hairline">
                  <div className="block text-[12px] font-medium text-ink-secondary">
                    <div>{t.workspacePath}</div>
                    <DirectoryPicker
                      inputClassName="h-9 min-w-0 flex-1 rounded-[var(--r-sm)] bg-canvas px-3 font-mono text-[12px] text-ink-primary outline-none shadow-hairline disabled:opacity-60"
                      inputTestId="onboarding-project-path"
                      onChange={(next) => {
                        if (!name.trim() || name === basename(rootPath))
                          setName(basename(next))
                        setRootPath(next)
                        setError(null)
                      }}
                      onEnter={handleStep1Next}
                      placeholder="/path/to/repo"
                      value={rootPath}
                    />
                  </div>
                  <label className="block text-[12px] font-medium text-ink-secondary">
                    {t.projectName}
                    <input
                      className="mt-1.5 h-9 w-full rounded-[var(--r-sm)] bg-canvas px-3 text-[13px] text-ink-primary outline-none shadow-hairline"
                      data-testid="onboarding-project-name"
                      onChange={(event) => {
                        setName(event.target.value)
                        if (error) {
                          setError(null)
                        }
                      }}
                      onKeyDown={(event) => {
                        if (isImeCompositionKey(event)) {
                          if (event.key === "Enter") {
                            event.preventDefault()
                          }
                          return
                        }
                        if (event.key === "Enter") {
                          event.preventDefault()
                          handleStep1Next()
                        }
                      }}
                      placeholder="heph-work"
                      value={name}
                    />
                  </label>
                </div>
              ) : (
                <fieldset className="flex flex-col gap-3" disabled={submitting}>
                  <legend className="sr-only">{t.defaultAgentDesc}</legend>
                  <div className="divide-y divide-hairline overflow-hidden rounded-[12px] shadow-hairline">
                    {presetIds.map((id) => {
                      const badge = cliBadge(id)
                      return (
                        <label
                          key={id}
                          className={`flex items-center gap-3 px-4 py-3 cursor-pointer ${selectedPresetId === id ? "bg-accent-soft" : "hover:bg-hover"}`}
                        >
                          <input
                            type="radio"
                            name="preset"
                            value={id}
                            data-testid={`onboarding-preset-${id}`}
                            disabled={!probeError && !probes?.[id]?.available}
                            checked={
                              selectedPresetId === id &&
                              (probeError || !!probes?.[id]?.available)
                            }
                            onChange={() => setChoice(id)}
                            className="accent-[var(--accent-bg)]"
                          />
                          <AgentIcon agentId={id} size="16" />
                          <span className="flex-1 text-[13px] font-medium text-ink-primary">
                            {engineLabel(probes?.[id] ?? { id })}
                          </span>
                          <StatusBadge kind={badge.kind} label={badge.label} />
                        </label>
                      )
                    })}
                  </div>
                </fieldset>
              )}
              {error ? (
                <div
                  className="rounded-[var(--r-sm)] bg-status-fail px-3 py-2 text-[12px] text-status-fail-fg"
                  data-testid="onboarding-error"
                >
                  {error}
                </div>
              ) : null}

              {/* Clean bottom action bar: Skip for now on left, Back + Continue on right */}
              <footer className="flex items-center justify-between pt-2">
                <Button
                  data-testid="onboarding-skip"
                  disabled={submitting}
                  onClick={onSkip}
                  size="sm"
                  variant="ghost"
                >
                  {t.skipForNow}
                </Button>

                <div className="flex items-center gap-2">
                  {step > 1 ? (
                    <Button
                      data-testid="onboarding-back"
                      disabled={submitting || !!workspaceRef.current}
                      onClick={() => {
                        setError(null)
                        setStep(1)
                      }}
                      size="md"
                      variant="secondary"
                    >
                      {t.onboardingBack}
                    </Button>
                  ) : null}

                  {step === 1 ? (
                    <Button
                      data-testid="onboarding-next"
                      onClick={handleStep1Next}
                      size="md"
                      variant="primary"
                    >
                      {t.onboardingNext}
                    </Button>
                  ) : (
                    <Button
                      data-testid="onboarding-finish"
                      disabled={probes === null}
                      loading={submitting}
                      onClick={() => {
                        void handleComplete()
                      }}
                      size="md"
                      variant="primary"
                    >
                      {submitting
                        ? t.creating
                        : error
                          ? t.onboardingRetry
                          : t.onboardingEnterProject}
                    </Button>
                  )}
                </div>
              </footer>
            </section>
          </div>
        </div>
      </div>
    </div>
  )
}
