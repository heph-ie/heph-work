import type {
  AgentProfile,
  DecisionGate,
  HostToolsPolicy,
  PermissionPolicy,
} from "@heph/protocol"
import { type ReactNode, useEffect, useMemo, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { formatRelativeTime } from "../lib/format.js"
import { isImeCompositionKey } from "../lib/ime.js"
import {
  type AccessLevel,
  accessLevelFromAgent,
  agentFieldsFromAccessLevel,
  readDefaultAccessLevel,
  writeDefaultAccessLevel,
} from "../lib/permissions.js"
import { isActiveAgent, upsertEntity } from "../lib/project-helpers.js"
import { AgentAvatar } from "../primitives/AgentAvatar.js"
import { Button } from "../primitives/Button.js"
import { Select, type SelectOption } from "../primitives/Select.js"
import { StatusBadge, type StatusKind } from "../primitives/StatusBadge.js"

function readResolution(gate: DecisionGate): {
  outcome: string | undefined
  note: string | undefined
} {
  if (
    !gate.resolution ||
    typeof gate.resolution !== "object" ||
    Array.isArray(gate.resolution)
  ) {
    return { outcome: undefined, note: undefined }
  }
  const record = gate.resolution as Record<string, unknown>
  return {
    outcome: typeof record.outcome === "string" ? record.outcome : undefined,
    note: typeof record.note === "string" ? record.note : undefined,
  }
}

function PresetIcon({ policy }: { policy: PermissionPolicy }): ReactNode {
  if (policy === "readonly") return <AccessLevelIcon level={policy} />
  if (policy === "ask") {
    return (
      <svg
        aria-hidden
        fill="none"
        height="14"
        stroke="currentColor"
        strokeWidth="1.5"
        viewBox="0 0 16 16"
        width="14"
      >
        <path
          d="M8 2.2L13 4.2V7.8C13 10.9 10.9 13.1 8 14C5.1 13.1 3 10.9 3 7.8V4.2L8 2.2Z"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  if (policy === "accept_edits") {
    return (
      <svg
        aria-hidden
        fill="none"
        height="14"
        stroke="currentColor"
        strokeWidth="1.5"
        viewBox="0 0 16 16"
        width="14"
      >
        <path d="M3 5h10M3 8h10M3 11h10" strokeLinecap="round" />
        <circle cx="5.5" cy="5" fill="currentColor" r="1.2" />
        <circle cx="10.5" cy="8" fill="currentColor" r="1.2" />
        <circle cx="7" cy="11" fill="currentColor" r="1.2" />
      </svg>
    )
  }
  return (
    <svg
      aria-hidden
      fill="none"
      height="14"
      stroke="currentColor"
      strokeWidth="1.5"
      viewBox="0 0 16 16"
      width="14"
    >
      <path
        d="M9 1.8L3.8 8.8H8L7 14.2L12.2 7.2H8L9 1.8Z"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function AccessLevelIcon({ level }: { level: AccessLevel }): ReactNode {
  switch (level) {
    case "readonly":
      return (
        <svg
          aria-hidden
          fill="none"
          height="13"
          stroke="currentColor"
          strokeWidth="1.5"
          viewBox="0 0 16 16"
          width="13"
        >
          <path
            d="M1.8 8s2.2-4 6.2-4 6.2 4 6.2 4-2.2 4-6.2 4-6.2-4-6.2-4Z"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="8" r="1.8" />
        </svg>
      )
    case "ask":
      return (
        <svg
          aria-hidden
          fill="none"
          height="13"
          stroke="currentColor"
          strokeWidth="1.5"
          viewBox="0 0 16 16"
          width="13"
        >
          <path
            d="M8 2.2L13 4.2V7.8C13 10.9 10.9 13.1 8 14C5.1 13.1 3 10.9 3 7.8V4.2L8 2.2Z"
            strokeLinejoin="round"
          />
          <path d="M8 5.6v2.8M8 10.6h.01" strokeLinecap="round" />
        </svg>
      )
    case "accept_edits":
      return (
        <svg
          aria-hidden
          fill="none"
          height="13"
          stroke="currentColor"
          strokeWidth="1.5"
          viewBox="0 0 16 16"
          width="13"
        >
          <path
            d="M11.3 2.5a1.5 1.5 0 0 1 2.2 2.2l-7.2 7.2-3 .8.8-3 7.2-7.2Z"
            strokeLinejoin="round"
          />
        </svg>
      )
    case "full_access":
      return (
        <svg
          aria-hidden
          fill="none"
          height="13"
          stroke="currentColor"
          strokeWidth="1.5"
          viewBox="0 0 16 16"
          width="13"
        >
          <path
            d="M9 1.8L3.8 8.8H8L7 14.2L12.2 7.2H8L9 1.8Z"
            strokeLinejoin="round"
          />
        </svg>
      )
  }
}

function AutonomyDots({ agent }: { agent: AgentProfile }) {
  const level = accessLevelFromAgent(agent)
  const [c1, c2, c3]: [string, string, string] =
    level === "readonly"
      ? ["var(--m-pewter)", "var(--m-pewter)", "var(--m-pewter)"]
      : level === "full_access"
        ? ["var(--m-teal)", "var(--m-teal)", "var(--m-teal)"]
        : level === "accept_edits"
          ? ["var(--m-teal)", "var(--m-teal)", "var(--m-terracotta)"]
          : ["var(--m-terracotta)", "var(--m-terracotta)", "var(--m-pewter)"]

  return (
    <span
      aria-hidden
      className="inline-flex shrink-0 items-center gap-0.5"
      data-testid={`agent-autonomy-${agent.id}`}
    >
      <span className="h-1.5 w-2.5 rounded-full" style={{ background: c1 }} />
      <span className="h-1.5 w-2.5 rounded-full" style={{ background: c2 }} />
      <span className="h-1.5 w-2.5 rounded-full" style={{ background: c3 }} />
    </span>
  )
}

/**
 * `Agent / Permissions`: borderless header with project selector,
 * 3 directly-clickable preset cards + 3-segment Morandi proportional summary
 * bar, per-agent override table with `<Select>`, readonly guardrails,
 * and resolved DecisionGate audit log.
 */
export function SettingsPermissionsView() {
  const { client, stores, t, locale, toast } = useApp()
  const workspaces = useStore(stores.workspace)
  const agents = useStore(stores.agent)
  const gates = useStore(stores.gate)

  const [selectedWsId, setSelectedWsId] = useState<string>(
    () => workspaces[0]?.id ?? "",
  )
  const [defaultLevel, setDefaultLevel] = useState<AccessLevel>(() =>
    readDefaultAccessLevel(),
  )
  const [applyingPreset, setApplyingPreset] = useState<PermissionPolicy | null>(
    null,
  )
  const [updatingAgentIds, setUpdatingAgentIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [feedback, setFeedback] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const effectiveWorkspaceId = workspaces.some((ws) => ws.id === selectedWsId)
    ? selectedWsId
    : (workspaces[0]?.id ?? "")

  const projectAgents = useMemo(
    () =>
      agents.filter(
        (agent) =>
          agent.workspaceId === effectiveWorkspaceId && isActiveAgent(agent),
      ),
    [agents, effectiveWorkspaceId],
  )

  const activePreset = useMemo<PermissionPolicy | null>(() => {
    if (projectAgents.length === 0) {
      return defaultLevel
    }
    const first = projectAgents[0]?.permissionPolicy
    if (!first) {
      return null
    }
    return projectAgents.every((agent) => agent.permissionPolicy === first)
      ? first
      : null
  }, [defaultLevel, projectAgents])

  const autonomyCounts = useMemo(() => {
    let onItsOwn = 0
    let asksFirst = 0
    let readOnly = 0
    for (const agent of projectAgents) {
      const level = accessLevelFromAgent(agent)
      if (level === "readonly") {
        readOnly += 1
      } else if (level === "full_access" || level === "accept_edits") {
        onItsOwn += 1
      } else {
        asksFirst += 1
      }
    }
    return { onItsOwn, asksFirst, readOnly }
  }, [projectAgents])

  const resolvedGates = useMemo(
    () =>
      gates
        .filter(
          (gate) =>
            gate.status === "resolved" &&
            (!effectiveWorkspaceId ||
              gate.workspaceId === effectiveWorkspaceId),
        )
        .sort((a, b) =>
          (b.resolvedAt ?? b.createdAt).localeCompare(
            a.resolvedAt ?? a.createdAt,
          ),
        ),
    [effectiveWorkspaceId, gates],
  )

  const presets: Array<{
    policy: PermissionPolicy
    title: string
    description: string
  }> = [
    {
      policy: "readonly",
      title: t.accessReadonly,
      description: t.accessReadonlyDesc,
    },
    {
      policy: "ask",
      title: t.presetCareful,
      description: t.presetCarefulDesc,
    },
    {
      policy: "accept_edits",
      title: t.presetBalanced,
      description: t.presetBalancedDesc,
    },
    {
      policy: "full_access",
      title: t.presetHandsOff,
      description: t.presetHandsOffDesc,
    },
  ]

  const accessOptions = useMemo<readonly SelectOption<AccessLevel>[]>(
    () => [
      {
        value: "readonly",
        label: t.accessReadonly,
        description: t.accessReadonlyDesc,
        icon: <AccessLevelIcon level="readonly" />,
      },
      {
        value: "ask",
        label: t.accessAsk,
        description: t.accessAskDesc,
        icon: <AccessLevelIcon level="ask" />,
      },
      {
        value: "accept_edits",
        label: t.accessAcceptEdits,
        description: t.accessAcceptEditsDesc,
        icon: <AccessLevelIcon level="accept_edits" />,
      },
      {
        value: "full_access",
        label: t.accessFullAccess,
        description: t.accessFullAccessDesc,
        icon: <AccessLevelIcon level="full_access" />,
      },
    ],
    [
      t.accessAcceptEdits,
      t.accessAcceptEditsDesc,
      t.accessAsk,
      t.accessAskDesc,
      t.accessFullAccess,
      t.accessFullAccessDesc,
      t.accessReadonly,
      t.accessReadonlyDesc,
    ],
  )

  const hostToolsOptions = useMemo(
    () => [
      { value: "agent" as HostToolsPolicy, label: t.hostToolsAgent },
      { value: "host" as HostToolsPolicy, label: t.hostToolsHost },
    ],
    [t.hostToolsAgent, t.hostToolsHost],
  )

  const workspaceOptions = useMemo(
    () => workspaces.map((ws) => ({ value: ws.id, label: ws.name })),
    [workspaces],
  )

  async function applyPreset(policy: PermissionPolicy) {
    if (applyingPreset || updatingAgentIds.size > 0) {
      return
    }
    writeDefaultAccessLevel(policy)
    setDefaultLevel(policy)
    if (projectAgents.length === 0) {
      setError(null)
      setFeedback(t.saved)
      toast.show({ title: t.saved, tone: "done" })
      return
    }
    setApplyingPreset(policy)
    setError(null)
    setFeedback(null)
    try {
      const results = await Promise.allSettled(
        projectAgents.map((agent) =>
          client.call<AgentProfile>("agent.update", {
            agentId: agent.id,
            permissionPolicy: policy,
          }),
        ),
      )
      const succeeded: AgentProfile[] = []
      const failures: string[] = []
      for (const result of results) {
        if (result.status === "fulfilled") {
          const profile = result.value
          if (profile && typeof profile === "object" && "id" in profile) {
            succeeded.push(profile)
          }
        } else {
          failures.push(
            result.reason instanceof Error
              ? result.reason.message
              : String(result.reason),
          )
        }
      }
      if (succeeded.length > 0) {
        stores.agent.set((prev) => {
          let next = prev
          for (const profile of succeeded) {
            next = upsertEntity(next, profile)
          }
          return next
        })
      }
      if (failures.length > 0) {
        setError(failures.join("; "))
      } else {
        setFeedback(t.saved)
        toast.show({ title: t.saved, tone: "done" })
      }
    } finally {
      setApplyingPreset(null)
    }
  }

  async function updateAgentField(
    agent: AgentProfile,
    patch:
      | { permissionPolicy: PermissionPolicy }
      | { hostToolsPolicy: HostToolsPolicy },
  ) {
    if (applyingPreset !== null || updatingAgentIds.has(agent.id)) {
      return
    }
    setUpdatingAgentIds((prev) => {
      const next = new Set(prev)
      next.add(agent.id)
      return next
    })
    setError(null)
    setFeedback(null)
    try {
      const updated = await client.call<AgentProfile>("agent.update", {
        agentId: agent.id,
        ...patch,
      })
      if (updated && typeof updated === "object" && "id" in updated) {
        stores.agent.set((prev) => upsertEntity(prev, updated))
      }
      setFeedback(t.saved)
      toast.show({ title: t.saved, tone: "done" })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setUpdatingAgentIds((prev) => {
        const next = new Set(prev)
        next.delete(agent.id)
        return next
      })
    }
  }

  function outcomeBadge(outcome: string | undefined): {
    kind: StatusKind
    label: string
  } {
    switch (outcome) {
      case "approved":
        return { kind: "done", label: t.approved }
      case "rejected":
        return { kind: "failed", label: t.rejected }
      case "answered":
        return { kind: "running", label: t.answered }
      default:
        return { kind: "idle", label: t.resolved }
    }
  }

  const totalAgents = projectAgents.length

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-surface"
      data-testid="settings-permissions-view"
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-8 py-8">
        <div
          className="mx-auto flex w-full max-w-[820px] flex-col gap-6"
          data-testid="settings-permissions"
        >
          {/* Borderless page header */}
          <header className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h1 className="text-[20px] font-semibold tracking-[-0.025em] text-ink-primary">
                {t.permissions}
              </h1>
              <p className="mt-1 text-[13px] text-ink-secondary">
                {t.permissionsSubtitle}
              </p>
            </div>
            {workspaces.length > 0 ? (
              <Select
                align="right"
                ariaLabel={t.projectLabel}
                onChange={(next) => {
                  setSelectedWsId(next)
                  setFeedback(null)
                  setError(null)
                }}
                options={workspaceOptions}
                size="sm"
                testId="permissions-project-select"
                value={effectiveWorkspaceId}
                variant="field"
              />
            ) : null}
          </header>
          <Guardrails />

          {error ? (
            <div
              className="rounded-[var(--r-sm)] bg-status-fail px-3 py-2 text-[12px] text-status-fail-fg"
              data-testid="permissions-error"
              role="alert"
            >
              {error}
            </div>
          ) : null}
          {feedback ? (
            <div
              className="text-[12px] text-status-done-fg"
              data-testid="permissions-feedback"
            >
              {feedback}
            </div>
          ) : null}

          {workspaces.length === 0 ? (
            <div className="rounded-[12px] bg-surface px-4 py-6 text-center text-[13px] text-ink-muted shadow-hairline">
              {t.noProjectSelected}
            </div>
          ) : (
            <>
              {/* Permission preset cards + Morandi 3-segment proportional bar */}
              <section className="flex flex-col gap-3 rounded-[14px] bg-tray p-3 shadow-hairline">
                <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-4">
                  {presets.map((preset) => {
                    const isActive = activePreset === preset.policy
                    const isApplying = applyingPreset === preset.policy
                    const disabled =
                      updatingAgentIds.size > 0 ||
                      (applyingPreset !== null &&
                        applyingPreset !== preset.policy)
                    return (
                      <div
                        className="flex"
                        data-testid={`preset-card-${preset.policy}`}
                        key={preset.policy}
                      >
                        <button
                          aria-pressed={isActive}
                          className={`flex w-full cursor-pointer flex-col items-start justify-between gap-2 rounded-[10px] p-3.5 text-left transition-all duration-[var(--t-fast)] disabled:cursor-not-allowed disabled:opacity-50 ${
                            isActive
                              ? "bg-accent-soft/25 shadow-[inset_0_0_0_1.5px_var(--accent-bg)]"
                              : "bg-surface shadow-hairline hover:bg-hover"
                          }`}
                          data-active={isActive || undefined}
                          data-testid={`policy-preset-${preset.policy}`}
                          disabled={disabled}
                          onClick={() => {
                            void applyPreset(preset.policy)
                          }}
                          type="button"
                        >
                          <div className="flex w-full items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-ink-primary">
                              <span
                                className={
                                  isActive
                                    ? "text-accent-text"
                                    : "text-ink-muted"
                                }
                              >
                                <PresetIcon policy={preset.policy} />
                              </span>
                              <span>{preset.title}</span>
                            </span>
                            {isApplying ? (
                              <span className="h-2 w-2 animate-pulse rounded-full bg-accent" />
                            ) : isActive ? (
                              <span
                                aria-hidden
                                className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-accent text-accent-fg"
                              >
                                <svg
                                  aria-hidden
                                  fill="none"
                                  height="10"
                                  stroke="currentColor"
                                  strokeWidth="2"
                                  viewBox="0 0 12 12"
                                  width="10"
                                >
                                  <path
                                    d="M2.5 6.2L5 8.6L9.5 3.6"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                  />
                                </svg>
                              </span>
                            ) : null}
                          </div>
                          <span className="text-[12px] leading-snug text-ink-secondary">
                            {preset.description}
                          </span>
                        </button>
                      </div>
                    )
                  })}
                </div>

                {/* 3-segment Morandi proportional summary bar */}
                <div
                  className="flex flex-col gap-2 px-1 pt-0.5"
                  data-testid="permissions-summary-bar"
                >
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-ink-secondary">
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        aria-hidden
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ background: "var(--m-teal)" }}
                      />
                      <strong className="font-semibold tabular-nums text-ink-primary">
                        {autonomyCounts.onItsOwn}
                      </strong>
                      <span>{t.onItsOwn}</span>
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        aria-hidden
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ background: "var(--m-terracotta)" }}
                      />
                      <strong className="font-semibold tabular-nums text-ink-primary">
                        {autonomyCounts.asksFirst}
                      </strong>
                      <span>{t.asksFirst}</span>
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        aria-hidden
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ background: "var(--m-pewter)" }}
                      />
                      <strong className="font-semibold tabular-nums text-ink-primary">
                        {autonomyCounts.readOnly}
                      </strong>
                      <span>{t.neverDoes}</span>
                    </span>
                  </div>
                  <div className="flex h-1 w-full gap-0.5 overflow-hidden rounded-full bg-subtle">
                    {totalAgents > 0 ? (
                      <>
                        {autonomyCounts.onItsOwn > 0 ? (
                          <div
                            className="h-full rounded-full transition-all duration-[var(--t-med)]"
                            style={{
                              flexGrow: autonomyCounts.onItsOwn,
                              background: "var(--m-teal)",
                            }}
                          />
                        ) : null}
                        {autonomyCounts.asksFirst > 0 ? (
                          <div
                            className="h-full rounded-full transition-all duration-[var(--t-med)]"
                            style={{
                              flexGrow: autonomyCounts.asksFirst,
                              background: "var(--m-terracotta)",
                            }}
                          />
                        ) : null}
                        {autonomyCounts.readOnly > 0 ? (
                          <div
                            className="h-full rounded-full transition-all duration-[var(--t-med)]"
                            style={{
                              flexGrow: autonomyCounts.readOnly,
                              background: "var(--m-pewter)",
                            }}
                          />
                        ) : null}
                      </>
                    ) : null}
                  </div>
                </div>
              </section>

              {/* Per-agent overrides table */}
              <section className="flex flex-col gap-2">
                <div className="flex items-center justify-between text-[12px] font-medium text-ink-muted">
                  <span>{t.agentOverrides}</span>
                  <span className="tabular-nums">{projectAgents.length}</span>
                </div>
                {projectAgents.length === 0 ? (
                  <div className="rounded-[12px] bg-surface px-4 py-6 text-center text-[13px] text-ink-muted shadow-hairline">
                    {t.noActiveAgents}
                  </div>
                ) : (
                  <div className="rounded-[12px] bg-surface shadow-hairline">
                    <div className="grid grid-cols-[1fr_54px_164px_138px] items-center gap-3 border-b border-hairline px-4 py-2 text-[11px] font-medium text-ink-muted">
                      <span>{t.agents}</span>
                      <span aria-hidden />
                      <span>{t.accessLevel}</span>
                      <span>{t.hostToolsPolicy}</span>
                    </div>
                    {projectAgents.map((agent) => {
                      const rowDisabled =
                        applyingPreset !== null ||
                        updatingAgentIds.has(agent.id)
                      const level = accessLevelFromAgent(agent)
                      return (
                        <div
                          className="grid grid-cols-[1fr_54px_164px_138px] items-center gap-3 border-b border-hairline px-4 py-2.5 last:border-b-0"
                          data-testid={`permissions-agent-row-${agent.id}`}
                          key={agent.id}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <AgentAvatar
                              avatar={agent.avatar}
                              name={agent.name}
                              providerId={agent.providerId}
                              ringBg="var(--bg-surface)"
                              size="sm"
                            />
                            <span className="truncate text-[13px] font-medium text-ink-primary">
                              {agent.name}
                            </span>
                          </div>
                          <AutonomyDots agent={agent} />
                          <Select
                            align="right"
                            ariaLabel={`${agent.name} ${t.accessLevel}`}
                            className="w-full"
                            disabled={rowDisabled}
                            onChange={(next) => {
                              void updateAgentField(
                                agent,
                                agentFieldsFromAccessLevel(next),
                              )
                            }}
                            options={accessOptions}
                            size="sm"
                            testId={`agent-policy-${agent.id}`}
                            value={level}
                            variant="field"
                          />
                          <Select
                            align="right"
                            ariaLabel={`${agent.name} ${t.hostToolsPolicy}`}
                            className="w-full"
                            disabled={rowDisabled}
                            onChange={(next) => {
                              void updateAgentField(agent, {
                                hostToolsPolicy: next,
                              })
                            }}
                            options={hostToolsOptions}
                            size="sm"
                            testId={`agent-host-tools-${agent.id}`}
                            value={agent.hostToolsPolicy ?? "agent"}
                            variant="field"
                          />
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>

              {/* Readonly guardrails ("Red lines") */}
              <section className="rounded-[12px] bg-surface p-4 shadow-hairline">
                <div className="pb-2 text-[12px] font-medium text-ink-muted">
                  {t.readonlyRulesTitle}
                </div>
                <ul className="flex flex-col gap-1.5 text-[12.5px] text-ink-secondary">
                  <li className="flex items-center gap-2">
                    <span
                      aria-hidden
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ background: "var(--status-fail-dot)" }}
                    />
                    <span>{t.readonlyRuleWrite}</span>
                  </li>
                  <li className="flex items-center gap-2">
                    <span
                      aria-hidden
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ background: "var(--status-warn-dot)" }}
                    />
                    <span>{t.readonlyRuleGate}</span>
                  </li>
                </ul>
              </section>

              {/* Resolved decision audit log */}
              <section className="flex flex-col gap-2">
                <div className="text-[12px] font-medium text-ink-muted">
                  {t.resolvedGatesAudit}
                </div>
                {resolvedGates.length === 0 ? (
                  <div
                    className="rounded-[12px] bg-surface px-4 py-6 text-center text-[13px] text-ink-muted shadow-hairline"
                    data-testid="resolved-gates-empty"
                  >
                    {t.noResolvedGates}
                  </div>
                ) : (
                  <div
                    className="overflow-hidden rounded-[12px] bg-surface shadow-hairline"
                    data-testid="resolved-gates-audit"
                  >
                    {resolvedGates.map((gate) => {
                      const { outcome, note } = readResolution(gate)
                      const badge = outcomeBadge(outcome)
                      return (
                        <div
                          className="flex flex-col gap-1 border-b border-hairline px-4 py-2.5 last:border-b-0"
                          data-testid={`audit-gate-${gate.id}`}
                          key={gate.id}
                        >
                          <div className="flex items-center justify-between gap-3">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="truncate text-[13px] font-medium text-ink-primary">
                                {gate.title}
                              </span>
                              <span className="shrink-0 text-[11px] text-ink-muted">
                                {gate.kind === "permission"
                                  ? t.gatePermission
                                  : t.gateQuestion}
                              </span>
                            </div>
                            <div className="flex shrink-0 items-center gap-2">
                              <StatusBadge
                                kind={badge.kind}
                                label={badge.label}
                              />
                              <span className="text-[11px] text-ink-muted tabular-nums">
                                {formatRelativeTime(
                                  gate.resolvedAt ?? gate.createdAt,
                                  locale,
                                )}
                              </span>
                            </div>
                          </div>
                          {note ? (
                            <div className="text-[12px] text-ink-secondary">
                              {note}
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

const defaults = {
  idleTimeoutMinutes: 3,
  maxAutoHops: 5,
  gateTimeoutMinutes: 10,
}
function Guardrails() {
  const { client, t } = useApp()
  const [values, setValues] = useState(defaults)
  const [feedback, setFeedback] = useState("")
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let active = true
    void client
      .call<typeof defaults>("settings.get")
      .then((data) => {
        if (active && data?.idleTimeoutMinutes != null) {
          const { idleTimeoutMinutes, maxAutoHops, gateTimeoutMinutes } = data
          setValues({ idleTimeoutMinutes, maxAutoHops, gateTimeoutMinutes })
        }
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [client])
  async function save(next: typeof defaults) {
    setBusy(true)
    try {
      await client.call("settings.patch", next)
      setValues(next)
      setFeedback(t.saved)
    } catch (error) {
      setFeedback(String(error))
    } finally {
      setBusy(false)
    }
  }
  const fields = [
    ["idleTimeoutMinutes", t.idleReapMinutes, 120],
    ["maxAutoHops", t.maxAutoHopsLabel, 20],
    ["gateTimeoutMinutes", t.gateTimeoutMinutes, 120],
  ] as const
  return (
    <section className="grid gap-3 rounded-xl bg-surface p-4 text-[13px] shadow-hairline">
      <h2 className="font-semibold">{t.runtimeGuardrails}</h2>
      {fields.map(([name, label, max]) => (
        <label className="flex items-center justify-between" key={name}>
          {label}
          <input
            type="number"
            min={1}
            max={max}
            disabled={busy}
            className="w-20 rounded-md bg-canvas px-2 py-1"
            value={Number.isNaN(values[name]) ? "" : values[name]}
            onChange={(e) => {
              setFeedback("")
              setValues({ ...values, [name]: e.target.valueAsNumber })
            }}
            onKeyDown={(e) => {
              if (isImeCompositionKey(e)) e.stopPropagation()
            }}
          />
        </label>
      ))}
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          disabled={
            busy ||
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
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => void save(defaults)}
        >
          {t.resetDefault}
        </Button>
        <span role="status" className="text-xs text-ink-muted">
          {feedback}
        </span>
      </div>
    </section>
  )
}
