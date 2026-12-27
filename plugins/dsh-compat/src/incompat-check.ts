import { z } from "zod"
import { missingCapabilities } from "./capabilities/compatibility.js"
import { supportedHostServiceTokens } from "./contracts/registry.js"

/**
 * Tolerant schema for the `dsh` section of a DSH plugin package.json.
 * Matches the shape shipped by the golden `dsh-synapse` plugin
 * (`dsh.bundle.patch` + `dsh.client.inject`) plus the host-side inject
 * lists (`dsh.inject`, `dsh.host.inject`) declared by runtime plugins.
 */
const ServiceListSchema = z.array(z.string())

export const DshManifestSchema = z.object({
  inject: ServiceListSchema.optional(),
  host: z.object({ inject: ServiceListSchema.optional() }).optional(),
  bundle: z.object({ patch: z.string().optional() }).optional(),
  client: z
    .object({
      entry: z.string().min(1).optional(),
      external: ServiceListSchema.optional(),
      platform: z.string().optional(),
      inject: ServiceListSchema.optional(),
      immediately: z.boolean().optional(),
    })
    .optional(),
})
export type DshManifest = z.infer<typeof DshManifestSchema>

const ExportTargetSchema = z.union([
  z.string(),
  z.record(z.string(), z.string()),
])

export const DshPackageManifestSchema = z.object({
  name: z.string(),
  main: z.string().optional(),
  exports: z
    .union([z.string(), z.record(z.string(), ExportTargetSchema)])
    .optional(),
  dsh: DshManifestSchema.optional(),
})
export type DshPackageManifest = z.infer<typeof DshPackageManifestSchema>

export const SUPPORTED_DSH_HOST_SERVICES = supportedHostServiceTokens()

/**
 * LLM-internal DSH hooks this workbench never shims: intercepting or
 * replacing the internal LLM loop would bypass the ACP-First boundary
 * (design spec §4.6 compatibility boundary).
 */
export const UNSUPPORTED_LLM_INTERNAL_HOOKS = [
  "llmHttpInterceptor",
  "tokenCompactor",
  "systemPromptAssembler",
  "modelDriver",
] as const

export class IncompatibleDshPluginError extends Error {
  readonly unsupportedServices: string[]
  constructor(unsupportedServices: string[]) {
    super(
      `DSH plugin requires services that are not shimmed by @core/dsh-compat: ${unsupportedServices.join(", ")}`,
    )
    this.name = "IncompatibleDshPluginError"
    this.unsupportedServices = unsupportedServices
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

/**
 * Shape-tolerant collector: gathers required services from every inject
 * location (`dsh.inject`, `dsh.host.inject`, `dsh.client.inject`),
 * deduplicating while preserving first-occurrence order.
 */
export function collectRequiredServices(
  manifest: DshPackageManifest,
): string[] {
  const lists = [
    manifest.dsh?.inject,
    manifest.dsh?.host?.inject,
    manifest.dsh?.client?.inject,
  ]
  const services: string[] = []
  for (const list of lists) {
    if (!isStringArray(list)) continue
    for (const service of list) {
      if (!services.includes(service)) services.push(service)
    }
  }
  return services
}

export type DshCompatibilityResult =
  | { compatible: true }
  | { compatible: false; error: IncompatibleDshPluginError }

/**
 * Pure compatibility guard over a DSH plugin manifest: fails closed on
 * anything that is neither denylisted-known-bad nor allowlisted-known-good.
 */
export function checkDshPluginCompatibility(
  manifest: DshPackageManifest,
): DshCompatibilityResult {
  const dsh = manifest.dsh
  const unsupported = missingCapabilities(
    [...(dsh?.inject ?? []), ...(dsh?.host?.inject ?? [])],
    dsh?.client?.inject ?? [],
    dsh?.client?.external ?? [],
  )
  if (unsupported.length > 0) {
    return {
      compatible: false,
      error: new IncompatibleDshPluginError(unsupported),
    }
  }
  return { compatible: true }
}
