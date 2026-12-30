import type { HephCatalogEntry } from "@heph/plugin-sdk/schema"
import {
  Button,
  Dialog,
  EmptyState,
  Field,
  formatErrorMessage,
  Input,
  Select,
  StatusBadge,
  SurfaceCard,
  useAsyncResource,
  useKeyedMutation,
} from "@heph/ui"
import { RefreshCw, Trash2 } from "lucide-react"
import { type KeyboardEvent, useEffect, useState } from "react"
import { useApp, useEndpointGeneration } from "../app-context.js"
import { isImeCompositionKey } from "../lib/ime.js"
import type { DiscoverState } from "../plugin-restart.js"
import type { PluginInstallTarget } from "../rpc-client.js"
import { ColorSwatches } from "./ColorSwatches.js"

export function PluginKindBadge({
  kind,
  previewColors,
}: {
  kind?: HephCatalogEntry["kind"]
  previewColors?: string[]
}) {
  const { t } = useApp()
  if (!kind) return null
  const labels = {
    theme: t.theme,
    ui: "UI",
    host: t.pluginHost,
    mcp: "MCP",
    hybrid: t.pluginHybrid,
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <StatusBadge kind="idle" label={labels[kind]} />
      {kind === "theme" && <ColorSwatches colors={previewColors} />}
    </span>
  )
}

const pageSize = 48

interface Assessment {
  level: "supported" | "partial" | "unsupported" | "unverified"
  verified?: boolean
  availableCapabilities?: string[]
  missingCapabilities?: string[]
  reason?: string
  recommendedSpec?: string
  permissions?: string[]
}

interface CatalogEntry
  extends Partial<
    Pick<
      HephCatalogEntry,
      "kind" | "author" | "nameZh" | "previewColors" | "ref" | "path"
    >
  > {
  spec?: string
  permissions?: string[]
  id: string
  name: string
  version?: string
  description?: string
  descriptionZh?: string
  sourceId: string
  sourceName: string
  category?: string
  stars?: number
  downloads?: number
  npm?: string
  repo?: string
  installed: boolean
  assessment?: Assessment
  inspection?: Inspection
}

function formatMetric(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}

interface Catalog {
  entries: CatalogEntry[]
  warnings: string[]
}

interface Inspection {
  warnings?: string[]
  manifestSummary: { name?: string; version?: string; description?: string }
  assessment: Assessment
}

function matchesFilter(
  level: Assessment["level"],
  filter: DiscoverState["filter"],
) {
  if (filter === "all") return true
  if (filter === "available") return level !== "unsupported"
  if (filter === "compatible")
    return level === "supported" || level === "partial"
  return level === filter
}

interface DiscoverProps {
  initialState?: DiscoverState
  onStateChange?: (state: DiscoverState) => void
  installed: { id: string; source?: string; pendingRestart?: boolean }[]
  blocked: boolean
  onInstall: (target: PluginInstallTarget) => Promise<void>
}

function guardIme(event: KeyboardEvent<HTMLInputElement>) {
  if (!isImeCompositionKey(event)) return
  event.stopPropagation()
  if (event.key === "Enter") event.preventDefault()
}

export function SettingsDiscoverTab(props: DiscoverProps) {
  const generation = useEndpointGeneration()
  return <Discover key={generation} {...props} />
}

function Discover(props: DiscoverProps) {
  const { client, t } = useApp()
  const [limit, setLimit] = useState(pageSize)
  const [state, setState] = useState<DiscoverState>(
    props.initialState ?? {
      query: "",
      category: "",
      filter: "available",
      sort: "recommended",
    },
  )
  const { query, category, filter, sort } = state
  function update(changes: Partial<DiscoverState>) {
    const next = { ...state, ...changes }
    setState(next)
    props.onStateChange?.(next)
    setLimit(pageSize)
    setInspected(undefined)
  }
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [inspected, setInspected] = useState<Inspection>()
  const [inspections, setInspections] = useState(
    new Map<CatalogEntry, Inspection>(),
  )
  const [request, setRequest] = useState({
    query: query.trim(),
    refresh: false,
  })
  function refresh() {
    setLimit(pageSize)
    setInspections(new Map())
    setInspected(undefined)
    setRequest({ query: query.trim(), refresh: true })
  }
  useEffect(() => {
    if (query.trim() === request.query) return
    const timer = setTimeout(() => {
      setInspections(new Map())
      setRequest({ query: query.trim(), refresh: false })
    }, 180)
    return () => clearTimeout(timer)
  }, [query, request.query])
  const resource = useAsyncResource(
    () => client.call<Catalog>("plugin.discover", request),
    { key: request },
  )
  const catalog = resource.data
  const error =
    resource.status === "failed" ? formatErrorMessage(resource.error) : ""
  const entries = catalog?.entries ?? []
  function inspectionFor(entry: CatalogEntry) {
    return inspections.get(entry) ?? entry.inspection
  }
  const categories = [
    ...new Set(
      entries.flatMap((entry) => (entry.category ? [entry.category] : [])),
    ),
  ]
  function updateInspection(entry: CatalogEntry, inspection: Inspection) {
    setInspected(inspection)
    setInspections((current) => new Map(current).set(entry, inspection))
  }
  // Keep the just-opened diagnosis visible even if it reports incompatibility.
  // Reapplying the filter uses the new assessment.
  const selectedCategory = categories.includes(category) ? category : ""
  const visible = entries.filter(
    (entry) =>
      (!selectedCategory || entry.category === selectedCategory) &&
      ((inspected && inspected === inspectionFor(entry)) ||
        matchesFilter(
          inspectionFor(entry)?.assessment.level ??
            entry.assessment?.level ??
            "unverified",
          filter,
        )),
  )
  if (sort !== "recommended") {
    visible.sort((a, b) => (b[sort] ?? 0) - (a[sort] ?? 0))
  }
  return (
    <>
      <div className="flex flex-wrap items-center gap-3 text-[13px]">
        <Input
          type="search"
          className="min-w-40 flex-1"
          aria-label={t.searchPlugins}
          placeholder={t.searchPlugins}
          value={query}
          onChange={(event) =>
            update({ query: event.target.value, category: "" })
          }
          onKeyDownCapture={guardIme}
        />
        <Select<DiscoverState["filter"]>
          ariaLabel={t.catalogCompatibility}
          value={filter}
          options={[
            { value: "all", label: t.all },
            { value: "available", label: t.catalogAvailable },
            { value: "compatible", label: t.catalogCompatible },
            { value: "supported", label: t.catalogSupportedOnly },
            { value: "unverified", label: t.pluginUnverified },
            { value: "unsupported", label: t.catalogIncompatible },
          ]}
          onChange={(filter) => update({ filter })}
        />
        <Select<DiscoverState["sort"]>
          ariaLabel={t.catalogSort}
          value={sort}
          options={[
            { value: "recommended", label: t.catalogRecommended },
            { value: "downloads", label: t.catalogDownloads },
            { value: "stars", label: t.catalogStars },
          ]}
          onChange={(sort) => update({ sort })}
        />
        <Button
          size="icon-sm"
          aria-label={t.refresh}
          title={t.refresh}
          variant="secondary"
          onClick={refresh}
        >
          <RefreshCw size={14} />
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => setSourcesOpen(true)}
        >
          {t.catalogSources}
        </Button>
      </div>
      {categories.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {["", ...categories].map((value) => (
            <Button
              key={value}
              size="sm"
              variant={selectedCategory === value ? "secondary" : "ghost"}
              aria-pressed={selectedCategory === value}
              onClick={() => update({ category: value })}
            >
              {value || t.all}
            </Button>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="text-status-fail-fg">
          {error}
        </p>
      )}
      {!error && !catalog && (
        <p className="text-xs text-ink-muted">{t.loading}</p>
      )}
      {catalog && !catalog.entries.length && catalog.warnings.length > 0 ? (
        <div className="flex flex-col items-center gap-1.5">
          <EmptyState
            title={t.catalogUnavailable}
            description={t.catalogUnavailableHint}
          />
          <p
            role="status"
            className="whitespace-pre-wrap break-words text-xs text-status-warn-fg"
          >
            {catalog.warnings.join("\n")}
          </p>
        </div>
      ) : (
        <>
          {!!catalog?.warnings?.length && (
            <p
              role="status"
              className="whitespace-pre-wrap break-words text-xs text-status-warn-fg"
            >
              {catalog.warnings.join("\n")}
            </p>
          )}
          {catalog && !visible.length && (
            <EmptyState title={t.noCatalogResults} />
          )}
        </>
      )}
      {visible.slice(0, limit).map((entry) => (
        <PluginCard
          key={JSON.stringify([
            entry.sourceId,
            entry.id,
            entry.repo,
            entry.npm,
          ])}
          entry={entry}
          inspection={inspectionFor(entry)}
          onInspect={(inspection) => updateInspection(entry, inspection)}
          {...props}
        />
      ))}
      {visible.length > limit && (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => setLimit((current) => current + pageSize)}
        >
          {t.showMorePlugins}
        </Button>
      )}
      {sourcesOpen && (
        <SourcesDialog
          onClose={() => setSourcesOpen(false)}
          onChange={() => {
            update({ category: "" })
            refresh()
          }}
        />
      )}
    </>
  )
}

function PluginCard({
  entry,
  inspection,
  installed,
  blocked,
  onInstall,
  onInspect,
}: DiscoverProps & {
  entry: CatalogEntry
  inspection?: Inspection
  onInspect: (inspection: Inspection) => void
}) {
  const { client, t, locale } = useApp()
  const [expanded, setExpanded] = useState(false)
  const { id, npm, repo } = entry
  const preflight = useAsyncResource(
    () =>
      client.call<Inspection>("plugin.inspectRemote", {
        id,
        npm,
        repo,
        ref: entry.ref,
        path: entry.path,
      }),
    { key: entry, enabled: expanded && !inspection },
  )
  useEffect(() => {
    if (preflight.data && !inspection) onInspect(preflight.data)
  }, [preflight.data, inspection, onInspect])
  const installAction = useKeyedMutation()
  const checking = preflight.status === "loading"
  const installing = installAction.isPending("install")
  const busy = checking || installing
  const error =
    preflight.status === "failed"
      ? formatErrorMessage(preflight.error)
      : installAction.error !== undefined
        ? formatErrorMessage(installAction.error)
        : ""
  const summary = inspection?.manifestSummary
  const assessment: Assessment = inspection?.assessment ??
    entry.assessment ?? { level: "unverified" }
  const {
    level,
    reason,
    verified,
    availableCapabilities,
    missingCapabilities,
  } = assessment
  const description =
    (locale === "zh-CN" ? entry.descriptionZh : undefined) ??
    summary?.description ??
    entry.description ??
    entry.descriptionZh
  const label = {
    supported: t.pluginSupported,
    partial: t.pluginPartial,
    unsupported: t.pluginUnsupported,
    unverified: t.pluginUnverified,
  }
  const kind = {
    supported: "done",
    partial: "needs-you",
    unsupported: "failed",
    unverified: "idle",
  } as const
  const spec =
    entry.spec ??
    assessment.recommendedSpec ??
    entry.assessment?.recommendedSpec ??
    (npm ? `npm:${npm}` : repo)
  const plugin = installed.find(
    (plugin) =>
      plugin.id === id ||
      plugin.id === npm ||
      plugin.id === summary?.name ||
      (!entry.path && spec && plugin.source === spec),
  )
  const permissions = assessment.permissions ?? entry.permissions
  const canConfirm = expanded && inspection && level !== "unsupported"
  function inspect() {
    if (preflight.status === "failed") void preflight.refresh()
    else {
      setExpanded(true)
      if (inspection) onInspect(inspection)
    }
  }
  async function install() {
    if (!canConfirm || busy || blocked) return
    await installAction
      .run("install", async () => {
        if (repo && !npm)
          await onInstall({ repo, ref: entry.ref, path: entry.path })
        else if (assessment.recommendedSpec)
          await onInstall({ spec: assessment.recommendedSpec })
        else throw new Error(t.requestFailed)
      })
      .catch(() => {}) // Render the mutation error in this card.
  }
  return (
    <SurfaceCard className="grid min-w-0 gap-3 p-4 text-[13px]">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-[1_1_14rem]">
          <div className="flex items-center gap-2">
            <h3 className="truncate font-semibold">
              {locale === "zh-CN" ? (entry.nameZh ?? entry.name) : entry.name}
            </h3>
            <PluginKindBadge
              kind={entry.kind}
              previewColors={entry.previewColors}
            />
          </div>
          {description && (
            <p className="truncate text-ink-secondary" title={description}>
              {description}
            </p>
          )}
          <p className="truncate text-xs text-ink-muted">
            {[
              entry.author ?? entry.sourceName,
              summary?.version ?? entry.version,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            aria-expanded={!!inspection && expanded}
            onClick={() =>
              expanded && inspection ? setExpanded(false) : inspect()
            }
          >
            {busy && (plugin || entry.installed)
              ? t.pluginChecking
              : t.pluginDetails}
          </Button>
          {plugin?.pendingRestart ? (
            <StatusBadge kind="needs-you" label={t.restartRequired} />
          ) : plugin || entry.installed ? (
            <StatusBadge kind="done" label={t.installed} />
          ) : (
            !canConfirm && (
              <Button
                size="sm"
                variant="primary"
                disabled={blocked || busy || !spec || level === "unsupported"}
                onClick={inspect}
              >
                <span aria-live="polite">
                  {checking ? t.pluginChecking : t.install}
                </span>
              </Button>
            )
          )}
        </div>
      </div>
      {expanded && inspection && (
        <section
          aria-label={t.pluginDetails}
          className="grid min-w-0 gap-2 border-t-[0.5px] border-hairline pt-3 [overflow-wrap:anywhere]"
        >
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge kind={kind[level]} label={label[level]} />
            {verified && <StatusBadge kind="done" label={t.pluginVerified} />}
            <span className="text-xs text-ink-muted">
              {[
                entry.downloads
                  ? `↓ ${formatMetric(entry.downloads)}`
                  : undefined,
                entry.stars ? `★ ${formatMetric(entry.stars)}` : undefined,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </div>
          {!!permissions?.length && (
            <p>
              {t.permissions} · <code>{permissions.join(", ")}</code>
            </p>
          )}
          <code>{summary?.name ?? id}</code>
          {repo && <p className="break-all">{repo}</p>}{" "}
          {spec && spec !== repo && (
            <code className="break-all text-xs text-ink-muted">{spec}</code>
          )}
          {!!availableCapabilities?.length && (
            <div>
              <p className="text-ink-secondary">{t.availableCapabilities}</p>
              <ul className="list-disc pl-5">
                {availableCapabilities.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {!!missingCapabilities?.length && (
            <div className="text-status-warn-fg">
              <p>{t.missingCapabilities}</p>
              <ul className="list-disc pl-5">
                {missingCapabilities.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          )}
          {inspection.warnings?.map((warning) => (
            <p key={warning} role="status" className="text-status-warn-fg">
              {warning}
            </p>
          ))}
          {reason && <p className="text-ink-secondary">{reason}</p>}
          {canConfirm && !plugin && !entry.installed && (
            <Button
              className="justify-self-end"
              size="sm"
              variant="primary"
              disabled={busy || blocked}
              onClick={() => void install()}
            >
              {installing ? t.pluginInstalling : t.confirmPluginInstall}
            </Button>
          )}
        </section>
      )}
      {!expanded && level === "unsupported" && (
        <p className="text-status-fail-fg">{reason ?? label[level]}</p>
      )}
      {error && (
        <p role="alert" className="text-status-fail-fg">
          {error}
        </p>
      )}
    </SurfaceCard>
  )
}

interface Source {
  id: string
  name: string
  url: string
  bundled?: boolean
}

function SourcesDialog({
  onClose,
  onChange,
}: {
  onClose: () => void
  onChange: () => void
}) {
  const { client, t } = useApp()
  const [url, setUrl] = useState("")
  const key = client.endpointGeneration
  const resource = useAsyncResource(
    () => client.call<Source[]>("plugin.sources.list"),
    { key },
  )
  const sources = resource.data ?? []
  const mutation = useKeyedMutation()
  const busy = resource.status === "loading" || mutation.isPending("sources")
  const error =
    mutation.error !== undefined
      ? formatErrorMessage(mutation.error)
      : resource.status === "failed"
        ? formatErrorMessage(resource.error)
        : ""
  async function mutate(id?: string) {
    if (busy) return
    await mutation
      .run("sources", async () => {
        if (id) await client.call("plugin.sources.remove", { id })
        else {
          await client.call("plugin.sources.add", {
            name: new URL(url.trim()).host,
            url: url.trim(),
          })
          setUrl("")
        }
        if (key !== client.endpointGeneration) return
        onChange()
        await resource.refresh()
      })
      .catch(() => {}) // Render the mutation error in this dialog.
  }
  return (
    <Dialog
      open
      size="md"
      title={t.catalogSources}
      closeLabel={t.close}
      onClose={onClose}
    >
      <div className="grid gap-3 text-[13px]">
        {sources.map((source) => (
          <div key={source.id} className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              {source.name}
              <p className="break-all text-xs text-ink-muted">{source.url}</p>
            </div>
            {!source.bundled && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t.remove}
                title={t.remove}
                disabled={busy}
                onClick={() => void mutate(source.id)}
              >
                <Trash2 size={14} />
              </Button>
            )}
          </div>
        ))}
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            void mutate()
          }}
        >
          <Field label={t.catalogUrl}>
            <Input
              type="url"
              required
              aria-label={t.catalogUrl}
              value={url}
              disabled={busy}
              onChange={(event) => setUrl(event.target.value)}
              onKeyDownCapture={guardIme}
            />
          </Field>
          <Button
            className="justify-self-end"
            size="sm"
            type="submit"
            disabled={!url.trim() || busy}
          >
            {t.addSource}
          </Button>
        </form>
        {error && (
          <p role="alert" className="text-status-fail-fg">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  )
}
