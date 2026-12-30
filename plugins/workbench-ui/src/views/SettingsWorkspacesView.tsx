import {
  DEFAULT_WORKTREE_BRANCH_PREFIX,
  isProjectWorkspace,
  normalizeWorktreeBranchPrefix,
  type ProjectConfigSummary,
  type Workspace,
  type Worktree,
} from "@heph/protocol"
import {
  Button,
  DropdownMenu,
  EmptyState,
  formatErrorMessage,
  Input,
  SegmentedControl,
  SettingsCard,
  SettingsRow,
  StatusBadge,
  useAsyncResource,
} from "@heph/ui"
import { ChevronRight, Ellipsis, RefreshCw } from "lucide-react"
import {
  type Ref,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react"
import { useApp } from "../app-context.js"
import { CopyButton } from "../components/CopyButton.js"
import { SettingsPage } from "../components/SettingsPage.js"
import { WorktreeRemovalDialog } from "../components/WorktreeRemovalDialog.js"
import { useStore } from "../hooks.js"
import { removeEntity, upsertEntity } from "../lib/project-helpers.js"
import { useDangerConfirm } from "../lib/useDangerConfirm.js"
import type { WorktreeStatus } from "../rpc-client.js"

type SetupPolicy = "auto" | "skip"

function InlineError({ error }: { error: unknown }) {
  return (
    <span role="alert" className="wrap-anywhere text-label text-status-fail-fg">
      {formatErrorMessage(error)}
    </span>
  )
}

function TextSetting({
  label,
  value,
  inputRef,
  testId,
  mono,
  normalize,
  invalid,
  save,
}: {
  label: string
  value?: string
  inputRef?: Ref<HTMLInputElement>
  testId?: string
  mono?: boolean
  normalize: (text: string) => string | undefined
  invalid: string
  save: (text: string) => Promise<void>
}) {
  const { t } = useApp()
  const [draft, setDraft] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<unknown>()
  const next = normalize(draft ?? value ?? "")
  const validation = draft !== undefined && !next ? invalid : error

  async function commit() {
    if (saving || value === undefined || draft === undefined || !next) return
    if (next === value) {
      setDraft(undefined)
      return
    }
    setSaving(true)
    setError(undefined)
    try {
      await save(next)
      setDraft(undefined)
      setSaved(true)
    } catch (cause) {
      setError(cause)
    } finally {
      setSaving(false)
    }
  }
  return (
    <SettingsRow
      label={label}
      disabled={value === undefined}
      feedback={
        validation ? (
          <InlineError error={validation} />
        ) : saving ? (
          t.saving
        ) : saved ? (
          `✓ ${t.saved}`
        ) : null
      }
    >
      <div className="w-[220px] max-w-full">
        <Input
          ref={inputRef}
          data-testid={testId}
          aria-label={label}
          aria-invalid={!!validation}
          className={mono ? "font-mono" : ""}
          readOnly={saving}
          value={draft ?? value ?? ""}
          onChange={(event) => {
            setDraft(event.target.value)
            setError(undefined)
            setSaved(false)
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !saving) {
              setDraft(undefined)
              setError(undefined)
            }
          }}
          onEnter={(event) => {
            event.preventDefault()
            void commit()
          }}
          onBlur={() => void commit()}
        />
      </div>
    </SettingsRow>
  )
}

function ProjectConfig({
  summary,
  skip,
}: {
  summary: ProjectConfigSummary
  skip: boolean
}) {
  const { t } = useApp()
  const config = summary.config
  const hooks = config?.worktree
  return (
    <>
      {(summary.hasHephJson || summary.hasWorktreeInclude) && (
        <div className="px-4 py-3 font-mono text-label text-ink-muted">
          {[
            summary.hasHephJson && "heph.json",
            summary.hasWorktreeInclude &&
              `.worktreeinclude (${summary.includeCount})`,
          ]
            .filter(Boolean)
            .join(" · ")}
        </div>
      )}
      {config?.defaultEnvMode && (
        <SettingsRow label={t.defaultEnvironment}>
          <code>{config.defaultEnvMode}</code>
        </SettingsRow>
      )}
      {[
        [t.setupCommand, hooks?.setup],
        [t.settleCommand, hooks?.settle],
        [t.sharedDirectories, hooks?.sharedDirectories?.join("\n")],
      ].map(
        ([label, text]) =>
          text && (
            <SettingsRow key={label} label={label} layout="stacked">
              <pre className="wrap-anywhere whitespace-pre-wrap rounded-[var(--r-sm)] bg-canvas p-2 font-mono text-label">
                {text}
              </pre>
            </SettingsRow>
          ),
      )}
      {skip && (
        <p className="px-4 py-2 text-label text-ink-secondary">
          {t.hooksSkipped}
        </p>
      )}
      {!!summary.warnings?.length && (
        <ul className="list-inside list-disc px-4 py-2 text-label text-status-warn-fg">
          {summary.warnings.map((warning) => (
            <li key={warning} className="wrap-anywhere">
              {warning}
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function WorktreeBadge({
  status,
  error,
}: {
  status?: WorktreeStatus
  error?: unknown
}) {
  const { t } = useApp()
  if (error || (status && !status.isGit))
    return <StatusBadge kind="failed" label={t.statusUnavailable} />
  if (!status) return <StatusBadge kind="idle" label={t.loading} />
  if (status.activeTurns > 0)
    return <StatusBadge kind="running" label={t.running} />
  return status.dirty ? (
    <StatusBadge
      kind="needs-you"
      label={t.worktreeChanges(status.changedFiles)}
    />
  ) : (
    <StatusBadge kind="done" label={t.clean} />
  )
}

function WorktreeRow({
  tree,
  review,
  markClean,
}: {
  tree: Worktree
  review: () => void
  markClean: (id: string) => void
}) {
  const { client, t } = useApp()
  const { data, error } = useAsyncResource(() =>
    client.call<WorktreeStatus>("worktree.status", { worktreeId: tree.id }),
  )
  useEffect(() => {
    if (data?.isGit && !data.dirty && data.activeTurns === 0) markClean(tree.id)
  }, [data, markClean, tree.id])
  const blocked = data && data.activeTurns > 0
  return (
    <div
      data-testid={`worktree-row-${tree.id}`}
      className="flex flex-wrap items-center gap-2 border-t-[0.5px] border-hairline px-4 py-3"
    >
      <div className="min-w-0 flex-auto basis-48 font-mono">
        <div className="truncate" title={tree.branch}>
          {tree.branch}
        </div>
        <div className="truncate text-caption text-ink-muted" title={tree.path}>
          {tree.path}
        </div>
        {!!error && <InlineError error={error} />}
      </div>
      <span data-testid={`worktree-status-${tree.id}`}>
        <WorktreeBadge status={data} error={error} />
      </span>
      <Button
        size="sm"
        variant="ghost"
        data-testid={`worktree-remove-${tree.id}`}
        disabled={blocked}
        title={blocked ? t.activeTurnsBlocked(data.activeTurns) : undefined}
        onClick={review}
      >
        {t.remove}
      </Button>
    </div>
  )
}

function ActiveWorktrees({ trees }: { trees: Worktree[] }) {
  const { t } = useApp()
  const [reviewIds, setReviewIds] = useState<string[]>([])
  const [revision, setRevision] = useState(0)
  const [cleanIds, setCleanIds] = useState<Set<string>>(() => new Set())
  const markClean = useCallback(
    (id: string) => setCleanIds((prev) => new Set(prev).add(id)),
    [],
  )
  const clean = trees.filter((tree) => cleanIds.has(tree.id))
  const review = trees.filter((tree) => reviewIds.includes(tree.id))
  return (
    <section>
      {review.length > 0 && (
        <WorktreeRemovalDialog
          trees={review}
          onClose={() => setReviewIds([])}
        />
      )}
      <header className="flex flex-wrap items-center gap-2 px-4 py-3">
        <h3 className="mr-auto font-medium">
          {t.activeWorktrees} · {trees.length}
        </h3>
        <Button
          data-testid="worktrees-refresh"
          size="icon-sm"
          variant="ghost"
          aria-label={t.refresh}
          title={t.refresh}
          onClick={() => {
            setReviewIds([])
            setCleanIds(new Set())
            setRevision((prev) => prev + 1)
          }}
        >
          <RefreshCw size={14} />
        </Button>
        {clean.length > 0 && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setReviewIds(clean.map((tree) => tree.id))}
          >
            {t.cleanUpWorktrees(clean.length)}
          </Button>
        )}
      </header>
      {!trees.length && (
        <p
          data-testid="worktrees-empty"
          className="px-4 pb-3 text-label text-ink-muted"
        >
          {t.noActiveWorktrees}
        </p>
      )}
      {trees.map((tree) => (
        <WorktreeRow
          key={`${revision}-${tree.id}`}
          tree={tree}
          markClean={markClean}
          review={() => setReviewIds([tree.id])}
        />
      ))}
    </section>
  )
}

function ProjectRow({
  workspace,
  trees,
  refresh,
  skip,
}: {
  workspace: Workspace
  trees: Worktree[]
  refresh: number
  skip: boolean
}) {
  const { t, client, stores } = useApp()
  const { id: workspaceId, name, rootPath } = workspace
  const confirm = useDangerConfirm()
  const [expanded, setExpanded] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState<unknown>()
  const nameRef = useRef<HTMLInputElement>(null)
  const detailsId = useId()
  const probe = useAsyncResource(
    () =>
      client.call<{ isGit: boolean }>("worktree.inspect", {
        workspaceId,
        probe: true,
      }),
    { key: refresh },
  )
  const config = useAsyncResource(
    () =>
      client.call<ProjectConfigSummary>("workspace.projectConfig", {
        workspaceId,
      }),
    { key: refresh },
  )
  const warnings = config.data?.warnings
  async function remove() {
    if (removing || !(await confirm(t.confirmRemoveProject, t.removeProject)))
      return
    setRemoving(true)
    setError(undefined)
    try {
      await client.call("workspace.delete", { workspaceId })
      stores.workspace.set((prev) => removeEntity(prev, workspaceId))
    } catch (cause) {
      setError(cause)
    } finally {
      setRemoving(false)
    }
  }
  return (
    <div data-testid={`workspace-row-${workspaceId}`}>
      <div className="flex items-center gap-2 px-4">
        <button
          type="button"
          data-testid={`workspace-toggle-${workspaceId}`}
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded(!expanded)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-3 text-start"
        >
          <ChevronRight
            className={`shrink-0 text-ink-muted ${expanded ? "rotate-90" : ""}`}
            size={14}
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{name}</span>
            <span
              data-testid={`workspace-path-${workspaceId}`}
              className="block truncate font-mono text-caption text-ink-muted"
              title={rootPath}
            >
              {rootPath}
            </span>
          </span>
          {!!warnings?.length && (
            <span
              title={warnings.join("\n")}
              className="size-1.5 shrink-0 rounded-full bg-[var(--status-warn-dot)]"
            >
              <span className="sr-only">
                {t.configWarnings} · {warnings.length}
              </span>
            </span>
          )}
          <span className="text-label text-ink-muted">
            {probe.error
              ? t.statusUnavailable
              : !probe.data
                ? t.loading
                : probe.data.isGit
                  ? t.worktreeCount(trees.length)
                  : t.localFolder}
          </span>
        </button>
        <DropdownMenu
          triggerTestId={`workspace-menu-${workspaceId}`}
          trigger={<Ellipsis size={16} />}
          triggerClassName="size-7 rounded-[var(--r-sm)] text-ink-muted hover:bg-hover"
          ariaLabel={`${t.moreActions} · ${name}`}
          align="right"
          items={[
            {
              id: "rename",
              label: t.rename,
              disabled: removing,
              onSelect: () => {
                setExpanded(true)
                requestAnimationFrame(() => {
                  nameRef.current?.focus()
                  nameRef.current?.select()
                })
              },
            },
            {
              id: "remove",
              label: t.removeProject,
              destructive: true,
              disabled: removing,
              onSelect: () => void remove(),
            },
          ]}
        />
      </div>
      {!!error && (
        <div className="px-4 pb-3">
          <InlineError error={error} />
        </div>
      )}
      <div
        hidden={!expanded}
        className="ml-5 divide-y-[0.5px] divide-hairline border-t-[0.5px] border-hairline"
        id={detailsId}
      >
        <h3 className="px-4 py-3 font-medium">{t.repositoryConfig}</h3>
        <TextSetting
          label={t.projectName}
          value={name}
          inputRef={nameRef}
          testId={`workspace-name-input-${workspaceId}`}
          normalize={(text) => text.trim()}
          invalid={t.workspaceRequired}
          save={async (name) => {
            const updated = await client.call<Workspace>("workspace.update", {
              id: workspaceId,
              name,
            })
            stores.workspace.set((prev) => upsertEntity(prev, updated))
          }}
        />
        <SettingsRow label={t.projectPath} layout="stacked">
          <div className="flex items-center justify-between gap-2">
            <code className="wrap-anywhere text-label">{rootPath}</code>
            <CopyButton value={rootPath} label={t.copyPath} />
          </div>
        </SettingsRow>
        {probe.status === "failed" && (
          <div className="px-4 py-2">
            <InlineError error={probe.error} />
          </div>
        )}
        {config.status === "failed" && (
          <div className="px-4 py-2">
            <InlineError error={config.error} />
          </div>
        )}
        {expanded && config.data && (
          <ProjectConfig
            summary={config.data}
            skip={skip && !!probe.data?.isGit}
          />
        )}
        {expanded && probe.data?.isGit && (
          <ActiveWorktrees key={refresh} trees={trees} />
        )}
      </div>
    </div>
  )
}

export function SettingsWorkspacesView() {
  const { client, stores, t } = useApp()
  const workspaces = useStore(stores.workspace).filter(isProjectWorkspace)
  const worktrees = useStore(stores.worktree)
  const settings = useAsyncResource(() =>
    client.call<{
      worktreeSetupPolicy: SetupPolicy
      worktreeBranchPrefix: string
    }>("settings.get"),
  )
  const [prefix, setPrefix] = useState<string>()
  const [policy, setPolicy] = useState<SetupPolicy>()
  const [savingPolicy, setSavingPolicy] = useState(false)
  const [policyError, setPolicyError] = useState<unknown>()
  const [refresh, setRefresh] = useState(0)
  const currentPolicy = policy ?? settings.data?.worktreeSetupPolicy
  async function savePolicy(next: SetupPolicy) {
    if (!currentPolicy || savingPolicy || currentPolicy === next) return
    setPolicyError(undefined)
    setSavingPolicy(true)
    try {
      await client.call("settings.patch", { worktreeSetupPolicy: next })
      setPolicy(next)
    } catch (error) {
      setPolicyError(error)
    } finally {
      setSavingPolicy(false)
    }
  }
  return (
    <SettingsPage id="settings-workspaces-view" title={t.workspaces}>
      <SettingsCard title={t.worktreeDefaults}>
        <TextSetting
          label={t.worktreeBranchPrefix}
          mono
          value={
            settings.data
              ? (prefix ??
                settings.data.worktreeBranchPrefix ??
                DEFAULT_WORKTREE_BRANCH_PREFIX)
              : undefined
          }
          normalize={normalizeWorktreeBranchPrefix}
          invalid={t.invalidBranchPrefix}
          save={async (next) => {
            await client.call("settings.patch", { worktreeBranchPrefix: next })
            setPrefix(next)
          }}
        />
        <SettingsRow
          label={t.worktreeSetupHooks}
          disabled={!currentPolicy || savingPolicy}
          feedback={policyError ? <InlineError error={policyError} /> : null}
        >
          <SegmentedControl<SetupPolicy>
            ariaLabel={t.worktreeSetupHooks}
            value={currentPolicy ?? "auto"}
            options={[
              { value: "auto", label: t.worktreeSetupAuto },
              { value: "skip", label: t.worktreeSetupSkip },
            ]}
            onChange={(next) => void savePolicy(next)}
          />
        </SettingsRow>
        {settings.status === "failed" && (
          <div className="flex items-center justify-between gap-2 px-4 py-2">
            <InlineError error={settings.error} />
            <Button size="sm" onClick={() => void settings.refresh()}>
              {t.retry}
            </Button>
          </div>
        )}
      </SettingsCard>
      <SettingsCard
        title={`${t.projects} · ${workspaces.length}`}
        actions={
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setRefresh((prev) => prev + 1)}
          >
            <RefreshCw size={14} />
            {t.refresh}
          </Button>
        }
      >
        {workspaces.length === 0 && <EmptyState title={t.noProjectSelected} />}
        {workspaces.map((workspace) => (
          <ProjectRow
            key={workspace.id}
            workspace={workspace}
            trees={worktrees.filter(
              (tree) =>
                tree.workspaceId === workspace.id && tree.status === "active",
            )}
            refresh={refresh}
            skip={currentPolicy === "skip"}
          />
        ))}
      </SettingsCard>
    </SettingsPage>
  )
}
