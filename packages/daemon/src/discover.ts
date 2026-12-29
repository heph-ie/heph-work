import { createHash, randomUUID } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { parseNativeManifest } from "@heph/kernel"
import {
  HephCatalogEntrySchema,
  HephCatalogSchema,
  HephPluginManifestSchema,
} from "@heph/plugin-sdk/schema"
import { z } from "zod"

interface DiscoveryOptions {
  homeDir: string
  listInstalled: () => { id: string; version?: string; source?: string }[]
  fetchImpl?: typeof fetch
}

interface Remote {
  id?: string
  npm?: string
  repo?: string
  ref?: string
  path?: string
  refresh?: boolean
}

const entrySchema = HephCatalogEntrySchema.extend({
  apiVersion: z.number().optional(),
  permissions: HephPluginManifestSchema.shape.permissions,
})
const catalogSchema = HephCatalogSchema.extend({
  plugins: z.array(entrySchema),
})
export type RawCatalogEntry = z.infer<typeof entrySchema>
export interface PluginCompatibilityAssessment {
  level: "supported" | "unsupported"
  recommendedSpec?: string
  permissions?: RawCatalogEntry["permissions"]
}

const ttl = 60 * 60 * 1000
const sourceSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  url: z
    .string()
    .trim()
    .transform((value) => {
      const url = new URL(value)
      if (!["http:", "https:"].includes(url.protocol))
        throw new Error("Expected an HTTP or HTTPS URL")
      url.hash = ""
      return url.href
    }),
})
export type CatalogSourceSpec = z.infer<typeof sourceSchema> & {
  bundled?: boolean
}
const official: CatalogSourceSpec = {
  id: "heph-official",
  name: "Heph Official Plugins",
  url: "https://raw.githubusercontent.com/heph-ie/heph-plugins/main/heph-catalog.json",
  bundled: true,
}

interface ManifestCache {
  time: number
  manifest: Record<string, unknown>
  packageJson: boolean
}
type Catalog = Record<string, { time: number; entries: RawCatalogEntry[] }>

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

function target({ npm, repo, ref, path: dir }: Remote) {
  if (npm && /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(npm)) {
    return {
      spec: `npm:${npm}`,
      urls: [`https://registry.npmjs.org/${encodeURIComponent(npm)}/latest`],
    }
  }
  const slug = /^(?:https:\/\/github\.com\/|github:)?([\w.-]+\/[\w.-]+?)\/?$/
    .exec(repo ?? "")?.[1]
    ?.replace(/\.git$/, "")
  const subdir = dir?.replace(/^\.\//, "")
  if (
    !slug ||
    [slug, ref, subdir].some((value) =>
      value
        ?.split("/")
        .some(
          (part) => !/^[\w.-]+$/.test(part) || part === "." || part === "..",
        ),
    )
  )
    return
  const suffix = subdir ? `/${subdir}` : ""
  return {
    spec: `github:${slug}${suffix}${ref ? `@${ref}` : ""}`,
    urls: (ref ? [ref] : ["main", "master"]).flatMap((branch) =>
      ["heph-plugin.json", "package.json"].map(
        (file) =>
          `https://raw.githubusercontent.com/${slug}/${branch}${suffix}/${file}`,
      ),
    ),
  }
}

function assess(
  remote: Remote & { apiVersion?: number },
  cached?: ManifestCache,
): PluginCompatibilityAssessment {
  const spec = target(remote)?.spec
  const unsupported = { level: "unsupported" } as const
  if (!spec || (remote.apiVersion !== undefined && remote.apiVersion !== 1))
    return unsupported
  // A v1 catalog declares v1 support. A fetched manifest always takes precedence.
  if (!cached) return { level: "supported", recommendedSpec: spec }
  const { manifest, packageJson } = cached
  try {
    const native = parseNativeManifest(packageJson ? manifest.heph : manifest)
    if (remote.id && native.id !== remote.id) return unsupported
    const version = manifest.version
    const pinned =
      remote.npm &&
      typeof version === "string" &&
      /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version)
    return {
      level: "supported",
      permissions: native.permissions ?? [],
      recommendedSpec: pinned ? `${spec}@${version}` : spec,
    }
  } catch {
    return unsupported
  }
}

export class PluginDiscovery {
  private readonly sourcesFile: string
  private readonly catalogFile: string

  constructor(private readonly options: DiscoveryOptions) {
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
      .filter(
        (source) => source.id !== official.id && source.url !== official.url,
      )
  }

  listSources(): CatalogSourceSpec[] {
    return [official, ...this.customSources()]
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

  private async fetchJson(url: string) {
    const response = await (this.options.fetchImpl ?? fetch)(url, {
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.json()
  }

  private manifestFile(spec: string) {
    const key = createHash("sha256").update(spec).digest("hex")
    return path.join(
      this.options.homeDir,
      "cache",
      "plugin-manifests",
      `${key}.json`,
    )
  }

  async inspectRemote(input: Remote) {
    let remote: Remote = input
    if (input.id) {
      const cache = readCache<Catalog>(this.catalogFile)
      for (const { url } of this.listSources()) {
        const entry = cache?.[url]?.entries.find(
          (item) =>
            item.id === input.id &&
            (!input.repo || item.repo === input.repo) &&
            (!input.npm || item.npm === input.npm) &&
            (!input.ref || item.ref === input.ref) &&
            (!input.path || item.path === input.path),
        )
        if (entry) {
          remote = entry
          break
        }
      }
    }
    const source = target(remote)
    if (!source) throw new Error("Invalid package or GitHub repository")
    const file = this.manifestFile(source.spec)
    const cached = readCache<ManifestCache>(file)
    const warnings: string[] = []
    let snapshot = cached
    if (input.refresh || !cached || Date.now() - cached.time >= ttl) {
      for (const url of source.urls) {
        try {
          const manifest = z
            .record(z.string(), z.unknown())
            .catch({})
            .parse(await this.fetchJson(url))
          if (remote.npm && manifest?.name !== remote.npm)
            throw new Error("Unexpected package name")
          snapshot = {
            time: Date.now(),
            manifest,
            packageJson: !!remote.npm || url.endsWith("/package.json"),
          }
          save(file, snapshot)
          break
        } catch (error) {
          if (url !== source.urls.at(-1)) continue
          if (!cached) throw error
          warnings.push(`Using cached manifest: ${error}`)
        }
      }
    }
    if (!snapshot) throw new Error("Missing plugin manifest")
    const { name, version, description } = snapshot.manifest
    return {
      manifestSummary: { name, version, description },
      assessment: assess(remote, snapshot),
      ...(warnings.length ? { warnings } : {}),
    }
  }

  async discover(
    input: { refresh?: boolean; query?: string; category?: string } = {},
  ) {
    const warnings: string[] = []
    const cached = readCache<Catalog>(this.catalogFile)
    const next: Catalog = {}
    let updated = false
    const batches = await Promise.all(
      this.listSources().map(async (source) => {
        let batch = cached?.[source.url]
        if (!Array.isArray(batch?.entries)) batch = undefined
        if (input.refresh || !batch || !(Date.now() - batch.time < ttl)) {
          try {
            const { plugins: entries } = catalogSchema.parse(
              await this.fetchJson(source.url),
            )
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
    const installed = this.options.listInstalled()
    const query = input.query?.trim().toLowerCase()
    const entries = batches
      .flat()
      .filter((entry) => {
        if (input.category && entry.kind !== input.category) return false
        return (
          !query ||
          [
            entry.id,
            entry.name,
            entry.nameZh,
            entry.npm,
            entry.description,
            entry.descriptionZh,
            ...(entry.tags ?? []),
          ].some((value) => value?.toLowerCase().includes(query))
        )
      })
      .map((entry) => {
        const spec = target(entry)?.spec
        const manifest = spec
          ? readCache<ManifestCache>(this.manifestFile(spec))
          : undefined
        const assessment = assess(entry, manifest)
        const plugin = installed.find(
          ({ id, source }) => id === entry.id || (source && source === spec),
        )
        return {
          ...entry,
          category: entry.kind,
          assessment,
          installed: !!plugin,
          installedVersion: plugin?.version,
        }
      })
      .sort(
        (a, b) =>
          a.assessment.level.localeCompare(b.assessment.level) ||
          a.name.localeCompare(b.name),
      )
    return { entries, warnings }
  }
}
