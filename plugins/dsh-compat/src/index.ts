/**
 * Node host entry (`@core/dsh-compat`). Pulls in `node:fs` via the
 * manifest loader — browser consumers must import `./client` instead.
 */

export * from "./contracts/profiles.js"
export * from "./contracts/registry.js"
export * from "./contracts/types.js"
export type {
  DshCompatSession,
  DshSessionBinding,
  DshSessionController,
  DshSessionEvent,
  DshSessionHeader,
  DshSessionReference,
  DshSessionSnapshot,
  DshUiConversation,
  DshUiLayout,
  DshUiWorkspace,
  DshWorkspaceController,
} from "./dsh-types.js"
export { DSH_SESSION_EVENT_TYPE } from "./dsh-types.js"
export {
  canAdoptPlugin,
  DshCompatPlugin,
  type DshCompatPluginConfig,
  type DshCompatPluginEntry,
  default,
  defaultCatalogSources,
  inspectCatalogEntry,
  inspectManifest,
  registerRuntimeHooks,
} from "./host-plugin.js"
export {
  DshSessionsService,
  deriveThreadCwd,
  translateTurnEvent,
} from "./host-sessions-shim.js"
export {
  adaptDshHandler,
  createDshWebServerShim,
  DshReservedPathError,
  type DshServerResponse,
  type DshWebRequestHandler,
  type DshWebServer,
  type DshWebServerRegistration,
  isReservedDshPath,
} from "./host-webserver-shim.js"
export {
  checkDshPluginCompatibility,
  collectRequiredServices,
  type DshCompatibilityResult,
  type DshManifest,
  DshManifestSchema,
  type DshPackageManifest,
  DshPackageManifestSchema,
  IncompatibleDshPluginError,
  SUPPORTED_DSH_HOST_SERVICES,
  UNSUPPORTED_LLM_INTERNAL_HOOKS,
} from "./incompat-check.js"
export {
  type LoadedDshPlugin,
  loadDshPluginManifest,
  UnsupportedDshJsTagError,
} from "./manifest-loader.js"
