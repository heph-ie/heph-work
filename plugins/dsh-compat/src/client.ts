/**
 * Browser-safe contracts for `@core/dsh-compat/client-contracts`.
 * The daemon auto-mounts ./client exports. Only the configured bootstrap
 * registered by the host plugin should mount this runtime.
 *
 * Zero `node:*` imports and zero React imports — verified by
 * `compat-shims.test.ts` scanning the transitive local import closure.
 */
export type {
  ClientRuntimeConfig,
  ClientRuntimePluginSpec,
  RuntimeContext,
} from "./client/types.js"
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
