import { z } from "zod"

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
  bundle: z.object({ patch: z.string() }).optional(),
  client: z
    .object({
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

/**
 * Host/client services `@core/dsh-compat` (Task 14 shims) actually maps:
 * Daemon webServer routes, session projection, and the DSH client
 * controller/UI token families.
 */
export const SUPPORTED_DSH_HOST_SERVICES = [
  "webServer",
  "sessions",
  "dsh-api-session-controller",
  "dsh-api-workspace-controller",
] as const

export const SUPPORTED_DSH_CLIENT_SERVICE_PREFIX = "dsh-client-ui-"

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

const DSH_TOKEN_SCOPE = "@deepseek-ai/"

/**
 * DSH client tokens are scoped (`@deepseek-ai/dsh-api-session-controller`);
 * matching normalizes the scope away so both scoped and bare forms
 * resolve against the same allow/deny lists.
 */
function normalizeServiceToken(service: string): string {
  return service.startsWith(DSH_TOKEN_SCOPE)
    ? service.slice(DSH_TOKEN_SCOPE.length)
    : service
}

/**
 * DSH client runtimes resolve the long package tokens to short service
 * aliases (`ctx.sessions`, `ctx.workspaces`, `ctx.uiWorkspace`,
 * `ctx.uiConversation`, `ctx.layout`), and plugins may declare either
 * form in `dsh.client.inject`. Aliases normalize onto the shimmed token
 * families before allow/deny matching — they never bypass the guard.
 */
export const DSH_SHORT_ALIASES: Record<string, string> = {
  sessions: "dsh-api-session-controller",
  workspaces: "dsh-api-workspace-controller",
  uiWorkspace: "dsh-client-ui-workspace",
  uiConversation: "dsh-client-ui-conversation",
  layout: "dsh-client-ui-layout",
}

function canonicalServiceToken(service: string): string {
  const token = normalizeServiceToken(service)
  return DSH_SHORT_ALIASES[token] ?? token
}

function isUnsupportedService(service: string): boolean {
  const token = canonicalServiceToken(service)
  const denylisted = (
    UNSUPPORTED_LLM_INTERNAL_HOOKS as readonly string[]
  ).includes(token)
  if (denylisted) return true
  const allowlisted =
    (SUPPORTED_DSH_HOST_SERVICES as readonly string[]).includes(token) ||
    token.startsWith(SUPPORTED_DSH_CLIENT_SERVICE_PREFIX)
  return !allowlisted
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
  const unsupported: string[] = []
  for (const service of collectRequiredServices(manifest)) {
    if (isUnsupportedService(service) && !unsupported.includes(service)) {
      unsupported.push(service)
    }
  }
  if (unsupported.length > 0) {
    return {
      compatible: false,
      error: new IncompatibleDshPluginError(unsupported),
    }
  }
  return { compatible: true }
}
