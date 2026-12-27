import { statSync } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { z } from "zod"
import {
  assessCapabilities,
  assessMetadata,
  type PluginCompatibilityAssessment,
} from "./compatibility.js"

const tokens = z.array(z.string()).default([])
const declaration = z.object({
  inject: tokens,
  host: z.object({ inject: tokens }).optional(),
  client: z.object({ inject: tokens, external: tokens }).optional(),
})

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

function built(dir: string, target: string) {
  const path = resolve(dir, target)
  const local = relative(dir, path)
  if (isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`))
    return false
  try {
    return statSync(path).isFile()
  } catch {
    return false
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

export function inspectDshManifest(
  manifest: Record<string, unknown>,
  context?: { dir?: string },
): PluginCompatibilityAssessment {
  const name = typeof manifest.name === "string" ? manifest.name : ""
  const spec = manifest.private === true ? {} : recommend(name)
  const main = typeof manifest.main === "string" ? manifest.main : undefined
  const root = rootTarget(manifest.exports)
  const parsed = declaration.safeParse(manifest.dsh)
  const dsh = parsed.data
  if (manifest.dsh === undefined) return { ...spec, level: "unverified" }
  if (!dsh) {
    return {
      ...spec,
      level: "unsupported",
      reason: "无效的 DSH 声明 / Invalid DSH declaration",
    }
  }
  if (context?.dir) {
    for (const target of new Set([main, root])) {
      if (target && !built(context.dir, target)) {
        return {
          ...spec,
          level: "unsupported",
          reason: `缺少构建产物 / Missing main or exports entry ${target}. Build the source package first.`,
          missingCapabilities: [target],
        }
      }
    }
  }
  return {
    ...spec,
    ...assessCapabilities(
      [...dsh.inject, ...(dsh.host?.inject ?? [])],
      dsh.client?.inject ?? [],
      dsh.client?.external ?? [],
    ),
  }
}
