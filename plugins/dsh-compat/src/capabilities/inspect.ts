import { readFileSync, statSync } from "node:fs"
import { resolve } from "node:path"
import { lookupContract } from "../contracts/registry.js"
import { DshManifestSchema } from "../incompat-check.js"
import { patchPackages, pluginFile } from "../manifest-loader.js"
import {
  assessCapabilities,
  assessMetadata,
  type PluginCompatibilityAssessment,
} from "./compatibility.js"

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function keywords(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : []
}

function recommend(name: string) {
  return /^(?:@[a-z0-9-][a-z0-9._-]*\/)?[a-z0-9-][a-z0-9._-]*$/.test(name)
    ? { recommendedSpec: `npm:${name}` }
    : {}
}

export function inspectDshCatalogEntry(
  entry: unknown,
): PluginCompatibilityAssessment {
  const raw = record(entry)
  const nested = record(raw.raw)
  const pkg = [raw.npm, raw.packageName, raw.package]
    .find(
      (value): value is string => typeof value === "string" && value.length > 0,
    )
    ?.replace(/^npm:/, "")
  const id =
    pkg ??
    [raw.id, raw.name].find(
      (value): value is string => typeof value === "string",
    ) ??
    ""
  const category =
    typeof raw.category === "string"
      ? raw.category.toLowerCase()
      : typeof nested.category === "string"
        ? nested.category.toLowerCase()
        : ""
  const capabilities = keywords(raw.capabilities).concat(
    keywords(nested.capabilities),
  )
  const metadata = assessMetadata(id, raw.version ?? nested.version)
  if (category === "model") {
    return {
      ...(pkg ? recommend(id) : {}),
      level: "unsupported",
      missingCapabilities: ["llm"],
      reason:
        "依赖 DSH 内部模型/LLM 路由，不适用于 ACP-First 底座 / Requires DSH internal model/LLM routing",
    }
  }
  const blocking = capabilities.filter(
    (cap) => cap === "llm" || cap === "host-runtime",
  )
  if (blocking.length > 0) {
    return {
      ...(pkg ? recommend(id) : {}),
      level: "unsupported",
      missingCapabilities: blocking,
      reason: `依赖不支持的 DSH 底层能力 (${blocking.join(", ")}) / Requires unsupported DSH runtime capabilities (${blocking.join(", ")})`,
    }
  }
  return {
    ...(pkg ? recommend(id) : {}),
    ...metadata,
  }
}

function rootTarget(exports: unknown): string | undefined {
  if (typeof exports === "string") return exports
  const root = record(exports)["."] ?? exports
  if (typeof root === "string") return root
  const conditions = record(root)
  return [conditions.import, conditions.default, conditions.require].find(
    (value): value is string => typeof value === "string",
  )
}

interface InspectionContext {
  dir?: string
  companionFiles?: Record<string, string>
}

function safeTarget(path: string) {
  return path
    .replace(/^\.\//, "")
    .split("/")
    .every((part) => /^[\w.@+-]+$/.test(part) && part !== "." && part !== "..")
}

export function remoteCompanionFiles(manifest: Record<string, unknown>) {
  const patch = record(record(manifest.dsh).bundle).patch
  return typeof patch === "string" && safeTarget(patch) ? [patch] : []
}

function readPatch(path: string, context?: InspectionContext) {
  try {
    let source = context?.companionFiles?.[path]
    if (context?.dir) {
      const file = pluginFile(resolve(context.dir), path)
      if (!file || statSync(file).size > 65536) return
      source = readFileSync(file, "utf8")
    }
    if (typeof source === "string" && Buffer.byteLength(source) <= 65536)
      return patchPackages(source)
  } catch {
    // Missing or malformed evidence cannot establish compatibility.
  }
}

function hostToken(pkg: string) {
  const suffix = pkg.slice("@deepseek-ai/dsh-".length)
  if (suffix === "host-webserver") return "webServer"
  if (suffix === "session") return "sessions"
  const token = suffix.replace(/-([a-z])/g, (_, letter: string) =>
    letter.toUpperCase(),
  )
  return lookupContract("host", "service", token)?.id ?? pkg
}

function inspect(
  manifest: Record<string, unknown>,
  context?: InspectionContext,
): PluginCompatibilityAssessment {
  const name = typeof manifest.name === "string" ? manifest.name : ""
  const spec = manifest.private === true ? {} : recommend(name)
  const dsh = DshManifestSchema.safeParse(
    manifest.dsh === undefined ? {} : manifest.dsh,
  ).data
  if (!dsh) {
    return {
      ...spec,
      level: "unsupported",
      reason: "无效的 DSH 声明 / Invalid DSH declaration",
    }
  }

  const [patch] = remoteCompanionFiles(manifest)
  const packages = patch ? readPatch(patch, context) : undefined
  packages?.delete(name)
  const host = new Set([...(dsh.inject ?? []), ...(dsh.host?.inject ?? [])])
  const client = new Set(dsh.client?.inject)
  const external = new Set(dsh.client?.external)
  for (const pkg of [
    ...Object.keys(record(manifest.peerDependencies)),
    ...(packages ?? []),
  ]) {
    if (!pkg.startsWith("@deepseek-ai/dsh-")) continue
    if (/^@deepseek-ai\/dsh-(client|api)-/.test(pkg)) client.add(pkg)
    else host.add(hostToken(pkg))
  }
  const assessment = assessCapabilities([...host], [...client], [...external])
  if (assessment.level === "unsupported") return { ...spec, ...assessment }
  if (
    manifest.dsh === undefined &&
    !host.size &&
    !client.size &&
    !external.size
  )
    return { ...spec, level: "unverified" }

  const main = typeof manifest.main === "string" ? manifest.main : undefined
  const root = rootTarget(manifest.exports)
  const exported = record(manifest.exports)["./client"]
  const browser = record(exported).browser
  const clientEntry =
    (typeof browser === "string" ? browser : rootTarget(exported)) ??
    dsh.client?.entry
  if (
    (manifest.main !== undefined && main === undefined) ||
    (manifest.exports !== undefined &&
      typeof manifest.exports !== "string" &&
      (manifest.exports === null ||
        typeof manifest.exports !== "object" ||
        Array.isArray(manifest.exports))) ||
    (Object.hasOwn(record(manifest.exports), ".") && root === undefined) ||
    (exported !== undefined &&
      typeof browser !== "string" &&
      rootTarget(exported) === undefined)
  ) {
    return {
      ...spec,
      level: "unsupported",
      reason: "无效的构建入口 / Invalid main or exports entry",
    }
  }
  for (const target of new Set([main, root, clientEntry])) {
    if (
      target !== undefined &&
      (!safeTarget(target) ||
        (context?.dir && !pluginFile(resolve(context.dir), target)))
    ) {
      return {
        ...spec,
        level: "unsupported",
        reason: `缺少构建产物 / Missing or invalid build entry ${target}. Build the source package first.`,
        missingCapabilities: [target],
      }
    }
  }
  if (
    assessment.level === "unverified" &&
    (packages ||
      (dsh.bundle?.patch === undefined &&
        dsh.client &&
        (main || root || clientEntry)))
  )
    return { ...spec, level: "partial" }
  return { ...spec, ...assessment }
}

export const inspectDshManifest = Object.assign(inspect, {
  remoteCompanionFiles,
})
