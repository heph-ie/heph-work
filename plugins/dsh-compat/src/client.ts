/**
 * Browser-safe entry for the DSH client shims (`@core/dsh-compat/client`).
 *
 * Zero `node:*` imports and zero React imports — verified by
 * `compat-shims.test.ts` scanning the transitive local import closure.
 */
export {
  DSH_CLIENT_SHORT_ALIASES,
  DSH_CLIENT_TOKENS,
  type DshClientShimDeps,
  mountDshClientShims,
} from "./client-shims.js"
export type {
  DshCompatSession,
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
