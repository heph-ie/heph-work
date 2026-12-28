import type { ProjectConfigSummary, Workspace } from "@heph/protocol"
import {
  Button,
  EmptyState,
  Field,
  Input,
  SegmentedControl,
  SettingsCard,
  StatusBadge,
} from "@heph/ui"
import { Pencil, RefreshCw, Trash2 } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useApp } from "../app-context.js"
import { useStore } from "../hooks.js"
import { useKeyedMutation } from "../lib/async-resource.js"
import { isImeCompositionKey } from "../lib/ime.js"
import { removeEntity, upsertEntity } from "../lib/project-helpers.js"
import { useDangerConfirm } from "../lib/useDangerConfirm.js"
import type { WorktreeStatus } from "../rpc-client.js"
import { SettingsPage } from "./SettingsPreferencesView.js"
import { showSettingsSaved } from "./settings-saved.js"

type SetupPolicy = "auto" | "skip"
type ConfigStatus = Omit<ProjectConfigSummary, "config">

function ProjectBadges({ workspaceId }: { workspaceId: string }) {
  const { client, locale, t } = useApp()
  const [status, setStatus] = useState<ConfigStatus | null>()
  useEffect(() => {
    let active = true
    void Promise.resolve().then(async () => {
      if (!active) return
      try {
        const { hasHephJson, hasWorktreeInclude, includeCount, warnings } =
          await client.call<ProjectConfigSummary>("workspace.projectConfig", {
            workspaceId,
          })
        if (active)
          setStatus({ hasHephJson, hasWorktreeInclude, includeCount, warnings })
      } catch {
        if (active) setStatus(null)
      }
    })
    return () => {
      active = false
    }
  }, [client, workspaceId])
  if (status === null)
    return <StatusBadge kind="needs-you" label={t.statusUnavailable} />
  if (!status) return null
  return (
    <>
      {status.hasHephJson && <StatusBadge kind="idle" label="heph.json" />}
      {status.hasWorktreeInclude && (
        <StatusBadge
          kind="idle"
          label=".worktreeinclude"
          count={status.includeCount}
        />
      )}
      {!!status.warnings?.length && (
        <span title={status.warnings.join("\n")}>
          <StatusBadge
            kind="needs-you"
            label={locale === "zh-CN" ? "配置警告" : "Config warnings"}
            count={status.warnings.length}
          />
        </span>
      )}
    </>
  )
}

type StatusEntry =
  | { state: "loading" }
  | { state: "ok"; data: WorktreeStatus }
  | { state: "error"; message: string }

/**
 * Workspaces & Worktrees view: inline IME-guarded project rename
 * (`workspace.update`, read-only `rootPath`) and active Git worktree
 * inspection/removal (`worktree.status` + `worktree.remove`) guarding
 * active turns and confirming dirty removals.
 */
export function SettingsWorkspacesView() {
  const { client, stores, t, toast, locale } = useApp()
  const workspaces = useStore(stores.workspace)
  const worktrees = useStore(stores.worktree)

  const [editingWsId, setEditingWsId] = useState<string | null>(null)
  const [draftName, setDraftName] = useState("")
  const [savingWsId, setSavingWsId] = useState<string | null>(null)
  const [wsError, setWsError] = useState<string | null>(null)

  const [statuses, setStatuses] = useState<Record<string, StatusEntry>>({})
  const [confirmingWtId, setConfirmingWtId] = useState<string | null>(null)
  const removals = useKeyedMutation<string>()
  const confirm = useDangerConfirm()
  const [wtError, setWtError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const lastRefreshTickRef = useRef(refreshTick)
  const statusesRef = useRef(statuses)
  statusesRef.current = statuses

  const activeWorktrees = useMemo(
    () => worktrees.filter((wt) => wt.status === "active"),
    [worktrees],
  )
  const activeWorktreeIdsKey = useMemo(
    () => activeWorktrees.map((wt) => wt.id).join("\0"),
    [activeWorktrees],
  )
  const workspaceById = useMemo(
    () => new Map(workspaces.map((ws) => [ws.id, ws])),
    [workspaces],
  )

  const refreshStatuses = useCallback(() => {
    setRefreshTick((prev) => prev + 1)
  }, [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshTick and activeWorktreeIdsKey trigger explicit reloads
  useEffect(() => {
    const isExplicitRefresh = refreshTick !== lastRefreshTickRef.current
    lastRefreshTickRef.current = refreshTick

    if (isExplicitRefresh) {
      setConfirmingWtId(null)
    }

    if (activeWorktrees.length === 0) {
      setStatuses({})
      return
    }

    const activeIds = new Set(activeWorktrees.map((wt) => wt.id))
    const prevStatuses = statusesRef.current
    const toFetch = isExplicitRefresh
      ? activeWorktrees
      : activeWorktrees.filter((wt) => {
          const existing = prevStatuses[wt.id]
          return (
            existing === undefined ||
            (existing.state !== "ok" && existing.state !== "error")
          )
        })

    setStatuses((prev) => {
      const next: Record<string, StatusEntry> = {}
      for (const wt of activeWorktrees) {
        const existing = prev[wt.id]
        if (!isExplicitRefresh && existing !== undefined) {
          next[wt.id] = existing
        } else {
          next[wt.id] = { state: "loading" }
        }
      }
      return next
    })

    if (toFetch.length === 0) {
      return
    }

    let cancelled = false
    void Promise.all(
      toFetch.map(async (wt) => {
        try {
          const data = await client.call<WorktreeStatus>("worktree.status", {
            worktreeId: wt.id,
          })
          return [wt.id, { state: "ok", data } as StatusEntry] as const
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause)
          return [wt.id, { state: "error", message } as StatusEntry] as const
        }
      }),
    ).then((entries) => {
      if (cancelled) {
        return
      }
      setStatuses((prev) => {
        const next: Record<string, StatusEntry> = {}
        for (const id of activeIds) {
          if (id in prev) {
            next[id] = prev[id]
          }
        }
        for (const [id, entry] of entries) {
          if (activeIds.has(id)) {
            next[id] = entry
          }
        }
        return next
      })
    })

    return () => {
      cancelled = true
    }
  }, [client, activeWorktreeIdsKey, refreshTick])

  function startRename(ws: Workspace) {
    setWsError(null)

    setEditingWsId(ws.id)
    setDraftName(ws.name)
  }

  function cancelRename() {
    setEditingWsId(null)
    setDraftName("")
    setWsError(null)
  }

  async function saveRename(ws: Workspace) {
    if (savingWsId === ws.id) {
      return
    }
    const trimmed = draftName.trim()
    if (!trimmed) {
      setWsError(t.projectName)
      return
    }
    if (trimmed === ws.name) {
      cancelRename()
      return
    }
    setSavingWsId(ws.id)
    setWsError(null)
    try {
      const updated = await client.call<Workspace>("workspace.update", {
        id: ws.id,
        name: trimmed,
      })
      if (updated && typeof updated === "object" && "id" in updated) {
        stores.workspace.set((prev) => upsertEntity(prev, updated))
      }
      setEditingWsId(null)
      setDraftName("")

      showSettingsSaved(toast, t.saved)
    } catch (cause) {
      setWsError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSavingWsId(null)
    }
  }

  async function removeWorkspace(workspaceId: string) {
    if (savingWsId || !(await confirm(t.confirmRemoveProject, t.removeProject)))
      return
    setSavingWsId(workspaceId)
    setWsError(null)

    try {
      await client.call("workspace.delete", { workspaceId })
      stores.workspace.set((prev) => removeEntity(prev, workspaceId))
    } catch (cause) {
      setWsError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSavingWsId(null)
    }
  }

  async function executeRemove(
    worktreeId: string,
    mode: "request" | "confirmed" | "clean" = "request",
  ) {
    await removals.run(worktreeId, async () => {
      setWtError(null)
      try {
        const latest = await client.call<WorktreeStatus>("worktree.status", {
          worktreeId,
        })
        setStatuses((prev) => ({
          ...prev,
          [worktreeId]: { state: "ok", data: latest },
        }))
        if (latest.activeTurns !== 0 || !latest.isGit) return
        if (latest.dirty !== false) {
          if (mode === "clean") return
          const entry = statuses[worktreeId]
          if (
            mode !== "confirmed" ||
            entry?.state !== "ok" ||
            latest.changedFiles !== entry.data.changedFiles
          ) {
            setConfirmingWtId(worktreeId)
            return
          }
        }
        await client.call("worktree.remove", { worktreeId })
        stores.worktree.set((prev) => removeEntity(prev, worktreeId))
        setConfirmingWtId((prev) => (prev === worktreeId ? null : prev))
      } catch (cause) {
        if (mode === "clean") throw cause
        setWtError(cause instanceof Error ? cause.message : String(cause))
      }
    })
  }

  const zh = locale === "zh-CN"
  const hooksLabel = zh ? "工作树初始化钩子" : "Worktree Setup Hooks"
  const [policy, setPolicy] = useState<SetupPolicy>()
  const [savingPolicy, setSavingPolicy] = useState(false)
  async function savePolicy(next: SetupPolicy) {
    if (savingPolicy || next === policy) return
    setSavingPolicy(true)
    setFeedback("")
    try {
      await client.call("settings.patch", { worktreeSetupPolicy: next })
      setPolicy(next)
      showSettingsSaved(toast, t.saved)
    } catch (error) {
      setFeedback(String(error))
    } finally {
      setSavingPolicy(false)
    }
  }
  const [prefix, setPrefix] = useState("heph/")
  const [feedback, setFeedback] = useState("")
  const [cleaning, setCleaning] = useState(false)
  useEffect(() => {
    let active = true
    void Promise.resolve()
      .then(() =>
        active
          ? client.call<{
              worktreeBranchPrefix: string
              worktreeSetupPolicy: SetupPolicy
            }>("settings.get")
          : undefined,
      )
      .then((data) => {
        if (active && typeof data?.worktreeBranchPrefix === "string")
          setPrefix(data.worktreeBranchPrefix)
        if (active) setPolicy(data?.worktreeSetupPolicy)
      })
      .catch((error) => {
        if (active) setFeedback(String(error))
      })
    return () => {
      active = false
    }
  }, [client])
  const clean = activeWorktrees.filter(({ id }) => {
    const entry = statuses[id]
    return (
      entry?.state === "ok" &&
      entry.data.isGit &&
      !entry.data.dirty &&
      entry.data.activeTurns === 0
    )
  })
  async function cleanIdle() {
    if (
      !(await confirm(
        t.cleanCleanWorktrees,
        t.confirmRemove,
        <span className="whitespace-pre-wrap">
          {clean.map((w) => w.path).join("\n")}
        </span>,
      ))
    )
      return
    setCleaning(true)
    try {
      for (const { id } of clean) await executeRemove(id, "clean")
    } catch (error) {
      setWtError(String(error))
    } finally {
      setCleaning(false)
      refreshStatuses()
    }
  }

  return (
    <SettingsPage
      layout="wide"
      id="settings-workspaces-view"
      title={t.workspaces}
    >
      <SettingsCard title={t.worktreeDefaults}>
        <div className="flex flex-wrap items-center gap-2 px-4 py-3">
          <Field label={t.worktreeBranchPrefix}>
            <Input
              className="max-w-32 font-mono"
              value={prefix}
              onChange={(e) => {
                setPrefix(e.target.value)
                setFeedback("")
              }}
              onKeyDown={(e) => {
                if (isImeCompositionKey(e)) e.stopPropagation()
              }}
            />
          </Field>
          <Button
            size="sm"
            onClick={() =>
              void client
                .call("settings.patch", { worktreeBranchPrefix: prefix })
                .then(() => {
                  setFeedback("")
                  showSettingsSaved(toast, t.saved)
                })
                .catch((error) => setFeedback(String(error)))
            }
          >
            {t.save}
          </Button>
          {policy && (
            <fieldset
              disabled={savingPolicy}
              className="flex items-center gap-2 text-xs text-ink-muted"
            >
              <span>{hooksLabel}</span>
              <SegmentedControl<SetupPolicy>
                ariaLabel={hooksLabel}
                value={policy}
                options={[
                  { value: "auto", label: zh ? "自动" : "Auto" },
                  { value: "skip", label: zh ? "跳过" : "Skip" },
                ]}
                onChange={(next) => void savePolicy(next)}
              />
            </fieldset>
          )}
          <span className="text-xs text-ink-muted" role="status">
            {feedback}
          </span>
          {clean.length > 0 && (
            <Button
              size="sm"
              variant="secondary"
              disabled={
                cleaning || removals.pendingKeys.size > 0 || !!confirmingWtId
              }
              onClick={() => void cleanIdle()}
            >
              {t.cleanCleanWorktrees}
            </Button>
          )}
        </div>
      </SettingsCard>
      <section className="flex flex-col gap-2">
        <div className="text-[12px] font-medium text-ink-muted">
          {t.projects}
        </div>
        {wsError ? (
          <div
            className="rounded-[var(--r-sm)] bg-status-fail px-3 py-2 text-[12px] text-status-fail-fg"
            data-testid="workspace-error"
          >
            {wsError}
          </div>
        ) : null}
        {workspaces.length === 0 ? (
          <EmptyState title={t.noProjectSelected} />
        ) : (
          <div className="overflow-hidden rounded-[12px] bg-surface shadow-hairline">
            {workspaces.map((ws) => {
              const editing = editingWsId === ws.id
              const saving = savingWsId === ws.id
              return (
                <div
                  className="flex flex-col gap-2 border-b border-hairline px-4 py-3 last:border-b-0"
                  data-testid={`workspace-row-${ws.id}`}
                  key={ws.id}
                >
                  <div className="flex items-center justify-between gap-3">
                    {editing ? (
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <Input
                          aria-label={t.projectName}
                          size="sm"
                          className="flex-1"
                          data-testid={`workspace-name-input-${ws.id}`}
                          onChange={(event) => setDraftName(event.target.value)}
                          onKeyDown={(event) => {
                            if (isImeCompositionKey(event)) {
                              return
                            }
                            if (event.key === "Enter") {
                              event.preventDefault()
                              void saveRename(ws)
                            } else if (event.key === "Escape") {
                              event.preventDefault()
                              cancelRename()
                            }
                          }}
                          value={draftName}
                        />
                        <Button
                          data-testid={`workspace-save-${ws.id}`}
                          loading={saving}
                          onClick={() => {
                            void saveRename(ws)
                          }}
                          size="sm"
                          variant="primary"
                        >
                          {saving ? t.saving : t.save}
                        </Button>
                        <Button
                          onClick={cancelRename}
                          size="sm"
                          variant="ghost"
                        >
                          {t.cancel}
                        </Button>
                      </div>
                    ) : (
                      <>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-[13px] font-medium text-ink-primary">
                              {ws.name}
                            </span>
                            <ProjectBadges
                              key={refreshTick}
                              workspaceId={ws.id}
                            />
                          </div>
                          <div
                            className="truncate font-mono text-[11px] text-ink-muted"
                            data-testid={`workspace-path-${ws.id}`}
                          >
                            {ws.rootPath}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <Button
                            disabled={!!savingWsId}
                            data-testid={`workspace-rename-${ws.id}`}
                            onClick={() => startRename(ws)}
                            size="icon-sm"
                            aria-label={t.rename}
                            title={t.rename}
                            variant="secondary"
                          >
                            <Pencil size={14} />
                          </Button>
                          <Button
                            data-testid={`remove-workspace-${ws.id}`}
                            loading={saving}
                            disabled={!!savingWsId}
                            onClick={() => void removeWorkspace(ws.id)}
                            size="icon-sm"
                            aria-label={t.removeProject}
                            title={t.removeProject}
                            variant="destructive"
                          >
                            <Trash2 size={14} />
                          </Button>
                        </div>
                      </>
                    )}
                  </div>
                  {editing ? (
                    <div className="truncate font-mono text-[11px] text-ink-muted">
                      {ws.rootPath}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-ink-muted">
            {t.activeWorktrees}
          </span>
          {activeWorktrees.length > 0 ? (
            <Button
              data-testid="worktrees-refresh"
              onClick={refreshStatuses}
              size="icon-sm"
              aria-label={t.refresh}
              title={t.refresh}
              variant="ghost"
            >
              <RefreshCw size={14} />
            </Button>
          ) : null}
        </div>
        {wtError ? (
          <div
            className="rounded-[var(--r-sm)] bg-status-fail px-3 py-2 text-[12px] text-status-fail-fg"
            data-testid="worktree-error"
          >
            {wtError}
          </div>
        ) : null}
        {activeWorktrees.length === 0 ? (
          <div data-testid="worktrees-empty">
            <EmptyState title={t.noActiveWorktrees} />
          </div>
        ) : (
          <div className="overflow-hidden rounded-[12px] bg-surface shadow-hairline">
            {activeWorktrees.map((wt) => {
              const wsName = workspaceById.get(wt.workspaceId)?.name
              const entry = statuses[wt.id] ?? { state: "loading" }
              const status = entry.state === "ok" ? entry.data : null
              const blocked = status !== null && status.activeTurns > 0
              const confirming =
                confirmingWtId === wt.id && status !== null && !blocked
              const removing = removals.isPending(wt.id)
              const removeDisabled =
                cleaning || !status?.isGit || blocked || removing

              return (
                <div
                  className="flex flex-col gap-2 border-b border-hairline px-4 py-3 last:border-b-0"
                  data-testid={`worktree-row-${wt.id}`}
                  key={wt.id}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate font-mono text-[13px] font-medium text-ink-primary">
                          {wt.branch}
                        </span>
                        {wsName ? (
                          <span className="text-[11px] text-ink-muted">
                            {wsName}
                          </span>
                        ) : null}
                        <span data-testid={`worktree-status-${wt.id}`}>
                          {entry.state === "loading" ? (
                            <StatusBadge kind="idle" label={t.loading} />
                          ) : entry.state === "error" ? (
                            <StatusBadge
                              kind="failed"
                              label={t.statusUnavailable}
                            />
                          ) : entry.data.activeTurns > 0 ? (
                            <StatusBadge
                              count={entry.data.activeTurns}
                              kind="running"
                              label={t.running}
                            />
                          ) : !entry.data.isGit ? (
                            <StatusBadge kind="idle" label={t.notGitRepo} />
                          ) : entry.data.dirty ? (
                            <StatusBadge
                              count={entry.data.changedFiles}
                              kind="needs-you"
                              label={t.dirty}
                            />
                          ) : (
                            <StatusBadge kind="done" label={t.clean} />
                          )}
                        </span>
                      </div>
                      <div className="truncate pt-0.5 font-mono text-[11px] text-ink-muted">
                        {wt.path}
                      </div>
                      {entry.state === "error" ? (
                        <div className="pt-1 text-[12px] text-status-fail-fg">
                          {entry.message}
                        </div>
                      ) : null}
                    </div>
                    <Button
                      data-testid={`worktree-remove-${wt.id}`}
                      disabled={removeDisabled}
                      title={
                        blocked
                          ? t.activeTurnsBlocked(status.activeTurns)
                          : undefined
                      }
                      loading={removing}
                      onClick={() => void executeRemove(wt.id)}
                      size="sm"
                      variant="destructive"
                    >
                      {t.remove}
                    </Button>
                  </div>

                  {confirming ? (
                    <div
                      className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--r-sm)] bg-status-warn px-3 py-2 text-[12px] text-status-warn-fg"
                      data-testid={`worktree-confirm-${wt.id}`}
                    >
                      <span>{t.dirtyWorktreeWarning(status.changedFiles)}</span>
                      <div className="flex items-center gap-2">
                        <Button
                          data-testid={`worktree-confirm-cancel-${wt.id}`}
                          onClick={() => setConfirmingWtId(null)}
                          size="sm"
                          variant="ghost"
                        >
                          {t.cancel}
                        </Button>
                        <Button
                          data-testid={`worktree-confirm-remove-${wt.id}`}
                          loading={removing}
                          onClick={() => {
                            void executeRemove(wt.id, "confirmed")
                          }}
                          size="sm"
                          variant="destructive"
                        >
                          {t.confirmRemove}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </section>
    </SettingsPage>
  )
}
