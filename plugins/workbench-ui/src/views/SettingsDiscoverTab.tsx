import {
  Button,
  Dialog,
  EmptyState,
  Field,
  Input,
  StatusBadge,
  SurfaceCard,
  Switch,
} from "@heph/ui"
import { type KeyboardEvent, useEffect, useState } from "react"
import { useApp } from "../app-context.js"
import { isImeCompositionKey } from "../lib/ime.js"

const pageSize = 48

interface Assessment {
  level: "supported" | "partial" | "unsupported" | "unverified"
  verified?: boolean
  missingCapabilities?: string[]
  reason?: string
  recommendedSpec?: string
}

interface CatalogEntry {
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
  assessment: Assessment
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

interface DiscoverProps {
  installed: { id: string; source?: string }[]
  blocked: boolean
  onInstall: (spec: string) => Promise<void>
}

function guardIme(event: KeyboardEvent<HTMLInputElement>) {
  if (!isImeCompositionKey(event)) return
  event.stopPropagation()
  if (event.key === "Enter") event.preventDefault()
}

export function SettingsDiscoverTab(props: DiscoverProps) {
  const { client, t } = useApp()
  const [limit, setLimit] = useState(pageSize)
  const [query, setQuery] = useState("")
  const [category, setCategory] = useState("")
  const [onlyCompatible, setOnlyCompatible] = useState(true)
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [inspected, setInspected] = useState<Inspection>()
  const [catalog, setCatalog] = useState<Catalog>()
  const [error, setError] = useState("")
  const [request, setRequest] = useState({ query: "", refresh: false })
  function refresh() {
    setRequest({ query: query.trim(), refresh: true })
  }
  useEffect(() => {
    if (query.trim() === request.query) return
    const timer = setTimeout(
      () => setRequest({ query: query.trim(), refresh: false }),
      180,
    )
    return () => clearTimeout(timer)
  }, [query, request.query])
  useEffect(() => {
    let cancelled = false
    setLimit(pageSize)
    setCatalog(undefined)
    setError("")
    client
      .call<Catalog>("plugin.discover", request)
      .then((result) => {
        if (!cancelled) setCatalog(result)
      })
      .catch((cause) => {
        if (!cancelled) setError(String(cause))
      })
    return () => {
      cancelled = true
    }
  }, [client, request])
  const entries = catalog?.entries ?? []
  const categories = [
    ...new Set(
      entries.flatMap((entry) => (entry.category ? [entry.category] : [])),
    ),
  ]
  function updateInspection(entry: CatalogEntry, inspection: Inspection) {
    setInspected(inspection)
    setCatalog(
      (current) =>
        current && {
          ...current,
          entries: current.entries.map((row) =>
            row === entry ? { ...row, inspection } : row,
          ),
        },
    )
  }
  // Keep the just-opened diagnosis visible even if it reports incompatibility.
  // Reapplying the filter uses the new assessment.
  const selectedCategory = categories.includes(category) ? category : ""
  const visible = entries.filter(
    (entry) =>
      (!selectedCategory || entry.category === selectedCategory) &&
      (!onlyCompatible ||
        (inspected && inspected === entry.inspection) ||
        (entry.inspection?.assessment ?? entry.assessment).level !==
          "unsupported"),
  )
  return (
    <>
      <div className="flex flex-wrap items-center gap-3 text-[13px]">
        <Input
          type="search"
          className="min-w-40 flex-1"
          aria-label={t.searchPlugins}
          placeholder={t.searchPlugins}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setCategory("")
          }}
          onKeyDownCapture={guardIme}
        />
        <span className="flex items-center gap-2">
          <Switch
            ariaLabel={t.onlyCompatible}
            checked={onlyCompatible}
            onChange={(checked) => {
              setInspected(undefined)
              setLimit(pageSize)
              setOnlyCompatible(checked)
            }}
          />
          {t.onlyCompatible}
        </span>
        <Button size="sm" variant="secondary" onClick={refresh}>
          {t.refresh}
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
              onClick={() => {
                setLimit(pageSize)
                setCategory(value)
              }}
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
      {!!catalog?.warnings?.length && (
        <p
          role="status"
          className="whitespace-pre-wrap break-words text-xs text-status-warn-fg"
        >
          {catalog.warnings.join("\n")}
        </p>
      )}
      {!error && !catalog && (
        <p className="text-xs text-ink-muted">{t.loading}</p>
      )}
      {catalog && !visible.length && <EmptyState title={t.noCatalogResults} />}
      {visible.slice(0, limit).map((entry) => (
        <PluginCard
          key={JSON.stringify([
            entry.sourceId,
            entry.id,
            entry.repo,
            entry.npm,
          ])}
          entry={entry}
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
            setCategory("")
            refresh()
          }}
        />
      )}
    </>
  )
}

function PluginCard({
  entry,
  installed,
  blocked,
  onInstall,
  onInspect,
}: DiscoverProps & {
  entry: CatalogEntry
  onInspect: (inspection: Inspection) => void
}) {
  const { client, t, locale } = useApp()
  const { inspection } = entry
  const [expanded, setExpanded] = useState(false)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const { id, npm, repo } = entry
  const summary = inspection?.manifestSummary
  const assessment = inspection?.assessment ?? entry.assessment
  const { level, reason, verified, missingCapabilities } = assessment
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
    assessment.recommendedSpec ??
    entry.assessment.recommendedSpec ??
    (npm ? `npm:${npm}` : repo)
  const isInstalled =
    entry.installed ||
    installed.some(
      (plugin) =>
        plugin.id === id ||
        plugin.id === npm ||
        plugin.id === summary?.name ||
        (spec && plugin.source === spec),
    )
  async function inspect(install = false) {
    setBusy(true)
    setError("")
    try {
      const result =
        inspection ??
        (await client.call<Inspection>("plugin.inspectRemote", {
          id,
          npm,
          repo,
        }))
      setExpanded(true)
      onInspect(result)
      if (install && result.assessment.level !== "unsupported") {
        const target = result.assessment.recommendedSpec
        if (!target) throw new Error(t.requestFailed)
        await onInstall(target)
      }
    } catch (cause) {
      setError(String(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <SurfaceCard className="grid gap-2 p-4 text-[13px]">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">{entry.name}</h3>
        <span className="text-xs text-ink-muted">
          {[
            summary?.version ?? entry.version,
            entry.sourceName,
            entry.downloads ? `↓ ${formatMetric(entry.downloads)}` : undefined,
            entry.stars ? `★ ${formatMetric(entry.stars)}` : undefined,
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        <StatusBadge kind={kind[level]} label={label[level]} />
        {verified && <StatusBadge kind="done" label={t.pluginVerified} />}
        <div className="ml-auto flex items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            loading={busy}
            aria-expanded={expanded}
            onClick={() => (expanded ? setExpanded(false) : void inspect())}
          >
            {t.pluginDetails}
          </Button>
          {isInstalled ? (
            <StatusBadge kind="done" label={t.installed} />
          ) : (
            <Button
              size="sm"
              variant="primary"
              disabled={blocked || busy || !spec || level === "unsupported"}
              onClick={() => void inspect(true)}
            >
              {t.install}
            </Button>
          )}
        </div>
      </div>
      {description && <p className="text-ink-secondary">{description}</p>}
      {expanded && inspection && (
        <section
          aria-label={t.pluginDetails}
          className="grid gap-1 border-t border-hairline pt-2"
        >
          <code>{summary?.name ?? id}</code>
          {repo && <p className="break-all">{repo}</p>}
          {inspection.warnings?.map((warning) => (
            <p key={warning} role="status" className="text-status-warn-fg">
              {warning}
            </p>
          ))}
        </section>
      )}
      {spec && <code className="break-all text-xs text-ink-muted">{spec}</code>}
      {reason && (
        <p
          className={
            level === "unsupported"
              ? "text-status-fail-fg"
              : "text-ink-secondary"
          }
        >
          {reason}
        </p>
      )}
      {!!missingCapabilities?.length && (
        <p className="text-status-warn-fg">
          {t.missingCapabilities} · {missingCapabilities.join(", ")}
        </p>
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
  const [sources, setSources] = useState<Source[]>([])
  const [url, setUrl] = useState("")
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState("")

  useEffect(() => {
    let cancelled = false
    client
      .call<Source[]>("plugin.sources.list")
      .then((rows) => {
        if (!cancelled) setSources(rows)
      })
      .catch((cause) => {
        if (!cancelled) setError(String(cause))
      })
      .finally(() => {
        if (!cancelled) setBusy(false)
      })
    return () => {
      cancelled = true
    }
  }, [client])
  async function mutate(id?: string) {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      if (id) await client.call("plugin.sources.remove", { id })
      else {
        await client.call("plugin.sources.add", {
          name: new URL(url.trim()).host,
          url: url.trim(),
        })
        setUrl("")
      }
      onChange()
      setSources(await client.call<Source[]>("plugin.sources.list"))
    } catch (cause) {
      setError(String(cause))
    } finally {
      setBusy(false)
    }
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
                size="sm"
                disabled={busy}
                onClick={() => void mutate(source.id)}
              >
                {t.remove}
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
