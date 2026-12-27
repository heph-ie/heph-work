import { createHash, randomUUID } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { z } from "zod"
import {
  type CatalogSourceSpec,
  declaredHostEntry,
  type PluginAdapter,
  type PluginCompatibilityAssessment,
  type RawCatalogEntry,
} from "./plugin-resolver.js"

interface DiscoveryOptions {
  homeDir: string
  adapters?: PluginAdapter[]
  listInstalled: () => { id: string; version?: string; source?: string }[]
  fetchImpl?: typeof fetch
}

interface Remote {
  id?: string
  npm?: string
  repo?: string
  refresh?: boolean
}

type Manifest = Record<string, unknown>
interface ManifestCache {
  schemaVersion: 2
  time: number
  manifest: Manifest
  companionFiles: Record<string, string>
}

type Catalog = Record<string, { time: number; entries: RawCatalogEntry[] }>

const packageVersion = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/
const ttl = 60 * 60 * 1000
const sourceSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  url: z.string().trim().transform(httpUrl),
})

function httpUrl(value: string) {
  const url = new URL(value)
  if (!["http:", "https:"].includes(url.protocol))
    throw new Error("Expected an HTTP or HTTPS URL")
  url.hash = ""
  return url.href
}

function save(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function readCache<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

function record(value: unknown): value is Manifest {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function field(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim()
  }
}

function positiveCount(...values: unknown[]) {
  for (const value of values) {
    const n = typeof value === "number" ? value : Number(value)
    if (Number.isFinite(n) && n > 0) return Math.floor(n)
  }
}

const LEVEL_RANK = {
  supported: 0,
  partial: 1,
  unverified: 2,
  unsupported: 3,
} as const

function normalize(data: unknown): RawCatalogEntry[] {
  const rows = record(data) ? (data.plugins ?? data.items) : data
  if (!Array.isArray(rows)) throw new Error("Invalid catalog format")
  const entries: RawCatalogEntry[] = []
  for (const raw of rows) {
    if (!record(raw)) continue
    const npm = field(raw.npm, raw.package)?.replace(/^npm:/, "")
    const id = field(raw.id, npm, raw.name)
    if (!id) continue
    const repo = field(
      raw.repo,
      record(raw.repository) ? raw.repository.url : raw.repository,
      raw.github,
      raw.url,
    )
      ?.replace(/^git\+/, "")
      .replace(/^(?:github:)?([\w.-]+\/[\w.-]+)$/, "https://github.com/$1")
    const localized = record(raw.description) ? raw.description : {}
    entries.push({
      id,
      name: field(raw.name) ?? id,
      description: field(raw.description, localized.en, localized.zh),
      descriptionZh: field(localized.zh),
      version: field(raw.version),
      npm,
      repo,
      homepage: field(raw.homepage),
      tags: Array.isArray(raw.tags)
        ? raw.tags.filter((tag): tag is string => typeof tag === "string")
        : undefined,
      category: field(raw.category),
      stars: positiveCount(raw.stars, raw.stargazers_count),
      downloads: positiveCount(raw.downloads),
      raw,
    })
  }
  if (rows.length && !entries.length) throw new Error("Invalid catalog entries")
  return entries
}

function manifestUrls({ npm, repo }: Remote) {
  if (npm)
    return [`https://registry.npmjs.org/${encodeURIComponent(npm)}/latest`]
  if (!repo) throw new Error("Missing package or repository")
  const url = new URL(httpUrl(repo))
  if (url.hostname !== "github.com") return [url.href]
  const slug = url.pathname.replace(/\/$/, "").replace(/\.git$/, "")
  if (!/^\/[\w.-]+\/[\w.-]+$/.test(slug))
    throw new Error("Invalid GitHub repository")
  return ["main", "master"].map(
    (branch) =>
      `https://raw.githubusercontent.com${slug}/${branch}/package.json`,
  )
}

function companionBase(remote: Remote, url: string, manifest: Manifest) {
  if (remote.npm) {
    const version = field(manifest.version)
    if (!version || !packageVersion.test(version)) return
    if (!/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(remote.npm)) return
    return `https://unpkg.com/${remote.npm}@${version}/`
  }
  if (new URL(url).origin === "https://raw.githubusercontent.com")
    return new URL(".", url).href
}

async function readCompanion(response: Response) {
  if (!response.ok || !response.body) return
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done)
      return new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.concat(chunks),
      )
    size += value.byteLength
    if (size > 64 * 1024) {
      await reader.cancel()
      return
    }
    chunks.push(value)
  }
}

function nativeAssessment(manifest: Manifest): PluginCompatibilityAssessment {
  const client = record(manifest.heph) && field(manifest.heph.client)
  return {
    level:
      client || field(declaredHostEntry(manifest))
        ? "supported"
        : "unsupported",
  }
}

export class PluginDiscovery {
  private readonly adapters: PluginAdapter[]
  private readonly sourcesFile: string
  private readonly catalogFile: string

  constructor(private readonly options: DiscoveryOptions) {
    this.adapters = options.adapters ?? []
    this.sourcesFile = path.join(options.homeDir, "plugin-sources.json")
    this.catalogFile = path.join(
      options.homeDir,
      "cache",
      "plugin-catalog.json",
    )
  }

  private customSources() {
    if (!existsSync(this.sourcesFile)) return []
    return sourceSchema
      .array()
      .parse(JSON.parse(readFileSync(this.sourcesFile, "utf8")))
  }

  listSources(warnings: string[] = []) {
    const sources: CatalogSourceSpec[] = []
    function add(source: CatalogSourceSpec) {
      if (
        !sources.some(
          (item) => item.id === source.id || item.url === source.url,
        )
      )
        sources.push(source)
    }
    for (const adapter of this.adapters) {
      try {
        for (const source of adapter.defaultCatalogSources?.() ?? []) {
          try {
            add({ ...sourceSchema.parse(source), bundled: true })
          } catch (error) {
            warnings.push(`${adapter.id}: ${error}`)
          }
        }
      } catch (error) {
        warnings.push(`${adapter.id}: ${error}`)
      }
    }
    for (const source of this.customSources()) add(source)
    return sources
  }

  addSource({ name, url }: { name: string; url: string }) {
    const source = sourceSchema.parse({ id: randomUUID(), name, url })
    if (this.listSources().some((item) => item.url === source.url))
      throw new Error("Duplicate catalog source URL")
    save(this.sourcesFile, [...this.customSources(), source])
    return source
  }

  removeSource(id: string) {
    const source = this.listSources().find((item) => item.id === id)
    if (!source) throw new Error("Unknown catalog source")
    if (source.bundled) throw new Error("Cannot remove bundled source")
    save(
      this.sourcesFile,
      this.customSources().filter((item) => item.id !== id),
    )
    return { ok: true }
  }

  private async fetchJson(url: string, timeout = 8000) {
    const response = await (this.options.fetchImpl ?? fetch)(url, {
      signal: AbortSignal.timeout(timeout),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.json()
  }

  private inspect(
    hook: (adapter: PluginAdapter) => PluginCompatibilityAssessment | undefined,
    warnings?: string[],
  ) {
    let fallback: PluginCompatibilityAssessment | undefined
    for (const adapter of this.adapters) {
      try {
        const assessment = hook(adapter)
        if (
          assessment &&
          ["supported", "partial", "unsupported", "unverified"].includes(
            assessment.level,
          )
        ) {
          if (assessment.level !== "unverified") return assessment
          fallback ??= assessment
        }
      } catch (error) {
        warnings?.push(`${adapter.id}: ${error}`)
      }
    }
    return fallback
  }

  private manifestFile({ npm, repo }: Remote) {
    const key = createHash("sha256")
      .update(npm ? `npm:${npm}` : `repo:${repo}`)
      .digest("hex")
    return path.join(
      this.options.homeDir,
      "cache",
      "plugin-manifests",
      `${key}.json`,
    )
  }

  private async fetchCompanions(
    remote: Remote,
    url: string,
    manifest: Manifest,
    warnings: string[],
  ) {
    const files: Record<string, string> = Object.create(null)
    const base = companionBase(remote, url, manifest)
    if (!base) return files
    const paths = new Set<string>()
    for (const adapter of this.adapters) {
      try {
        for (const file of adapter.remoteCompanionFiles?.(manifest) ?? [])
          paths.add(file)
      } catch (error) {
        warnings.push(`${adapter.id}: ${error}`)
      }
    }
    await Promise.all(
      [...paths].map(async (file) => {
        if (typeof file !== "string") return
        const parts = file.replace(/^\.\//, "").split("/")
        if (
          parts.some(
            (part) =>
              !/^[\w.@+-]+$/.test(part) || part === "." || part === "..",
          )
        )
          return
        try {
          const response = await (this.options.fetchImpl ?? fetch)(
            base + parts.join("/"),
            {
              signal: AbortSignal.timeout(3000),
              redirect: "error",
            },
          )
          const text = await readCompanion(response)
          if (text !== undefined) files[file] = text
        } catch {
          // Optional files may be absent from the published package.
        }
      }),
    )
    return files
  }

  private cachedManifest(remote: Remote) {
    if (!remote.npm && !remote.repo) return
    const cached = readCache<ManifestCache>(this.manifestFile(remote))
    if (
      cached?.schemaVersion === 2 &&
      record(cached.manifest) &&
      record(cached.companionFiles)
    )
      return cached
  }

  private assessManifest(
    { manifest, companionFiles }: ManifestCache,
    remote: Remote,
    warnings: string[],
  ) {
    const adapted = this.inspect(
      (adapter) => adapter.inspectManifest?.(manifest, { companionFiles }),
      warnings,
    )
    const assessment =
      adapted?.level === "unverified" && record(manifest.heph)
        ? nativeAssessment(manifest)
        : (adapted ?? nativeAssessment(manifest))
    const name = field(manifest.name)
    const version = field(manifest.version)
    if (
      !remote.npm &&
      remote.repo &&
      new URL(remote.repo).hostname === "github.com"
    )
      return { ...assessment, recommendedSpec: remote.repo }
    const pkg =
      remote.npm ??
      (assessment.recommendedSpec === `npm:${name}` ? name : undefined)
    if (pkg && name === pkg && version && packageVersion.test(version)) {
      return { ...assessment, recommendedSpec: `npm:${pkg}@${version}` }
    }
    return assessment
  }

  async inspectRemote(input: Remote) {
    let remote = input
    if (!input.npm && !input.repo && input.id) {
      const cache = readCache<Catalog>(this.catalogFile)
      for (const { url } of this.listSources()) {
        const entry = cache?.[url]?.entries.find((item) => item.id === input.id)
        if (entry) {
          remote = entry
          break
        }
      }
    }
    const warnings: string[] = []
    const cached = this.cachedManifest(remote)
    let snapshot =
      !input.refresh && cached && Date.now() - cached.time < ttl
        ? cached
        : undefined
    if (!snapshot) {
      const urls = manifestUrls(remote)
      for (const url of urls) {
        try {
          const data = await this.fetchJson(url)
          if (!record(data)) throw new Error("Invalid package manifest")
          if (remote.npm && data.name !== remote.npm)
            throw new Error("Unexpected package name")
          const companionFiles = await this.fetchCompanions(
            remote,
            url,
            data,
            warnings,
          )
          snapshot = {
            schemaVersion: 2,
            time: Date.now(),
            manifest: data,
            companionFiles,
          }
          break
        } catch (error) {
          if (url !== urls.at(-1)) continue
          if (!cached) throw error
          snapshot = cached
          warnings.push(`Using cached manifest: ${error}`)
        }
      }
      if (!snapshot) throw new Error("Missing package manifest")
      if (snapshot !== cached) save(this.manifestFile(remote), snapshot)
    }
    const { manifest } = snapshot
    return {
      manifestSummary: {
        name: field(manifest.name),
        version: field(manifest.version),
        description: field(manifest.description),
      },
      assessment: this.assessManifest(snapshot, remote, warnings),
      ...(warnings.length ? { warnings } : {}),
    }
  }

  async discover(
    input: { refresh?: boolean; query?: string; category?: string } = {},
  ) {
    const warnings: string[] = []
    const sources = this.listSources(warnings)
    const cached = readCache<Catalog>(this.catalogFile)
    const next: Catalog = {}
    let updated = false
    const batches = await Promise.all(
      sources.map(async (source) => {
        let batch = cached?.[source.url]
        if (!Array.isArray(batch?.entries)) batch = undefined
        if (input.refresh || !batch || !(Date.now() - batch.time < ttl)) {
          try {
            const entries = normalize(await this.fetchJson(source.url, 30000))
            batch = { time: Date.now(), entries }
            updated = true
          } catch (error) {
            warnings.push(`${source.name}: ${error}`)
          }
        }
        if (!batch) return []
        next[source.url] = batch
        return batch.entries.map((entry) => ({
          ...entry,
          sourceId: source.id,
          sourceName: source.name,
        }))
      }),
    )
    if (updated) save(this.catalogFile, next)
    // Avoid opening a nonexistent cache file for every uninspected package.
    const dir = path.dirname(this.manifestFile({}))
    const files = new Set(existsSync(dir) ? readdirSync(dir) : [])
    const installed = this.options.listInstalled()
    const query = input.query?.trim().toLowerCase()
    const entries = batches
      .flat()
      .filter((entry) => {
        if (input.category && entry.category !== input.category) return false
        return (
          !query ||
          [
            entry.id,
            entry.name,
            entry.npm,
            entry.description,
            entry.descriptionZh,
            ...(entry.tags ?? []),
          ].some((value) => value?.toLowerCase().includes(query))
        )
      })
      .map((entry) => {
        const initial = this.inspect(
          (adapter) => adapter.inspectCatalogEntry?.(entry),
          warnings,
        ) ?? {
          level: "unverified" as const,
          recommendedSpec: entry.npm ? `npm:${entry.npm}` : entry.repo,
        }
        const cached =
          files.size && files.has(path.basename(this.manifestFile(entry)))
            ? this.cachedManifest(entry)
            : undefined
        const assessment = cached
          ? this.assessManifest(cached, entry, warnings)
          : !entry.npm && entry.repo
            ? { ...initial, recommendedSpec: entry.repo }
            : initial
        const plugin = installed.find(
          ({ id, source }) =>
            id === entry.id ||
            id === entry.npm ||
            id === cached?.manifest.name ||
            (source &&
              (source === entry.repo || source === assessment.recommendedSpec)),
        )
        const stars = positiveCount(
          entry.stars,
          entry.raw?.stars,
          entry.raw?.stargazers_count,
        )
        const downloads = positiveCount(entry.downloads, entry.raw?.downloads)
        return {
          ...entry,
          ...(stars !== undefined ? { stars } : {}),
          ...(downloads !== undefined ? { downloads } : {}),
          raw: undefined,
          assessment,
          installed: !!plugin,
          installedVersion: plugin?.version,
        }
      })
      .sort((a, b) => {
        const verifiedDiff =
          Number(Boolean(b.assessment.verified)) -
          Number(Boolean(a.assessment.verified))
        if (verifiedDiff !== 0) return verifiedDiff
        const levelDiff =
          LEVEL_RANK[a.assessment.level] - LEVEL_RANK[b.assessment.level]
        if (levelDiff !== 0) return levelDiff
        const npmDiff = Number(Boolean(b.npm)) - Number(Boolean(a.npm))
        if (npmDiff !== 0) return npmDiff
        const dlDiff = (b.downloads ?? 0) - (a.downloads ?? 0)
        if (dlDiff !== 0) return dlDiff
        const starDiff = (b.stars ?? 0) - (a.stars ?? 0)
        if (starDiff !== 0) return starDiff
        return a.name.localeCompare(b.name)
      })
    return { entries, warnings }
  }
}
