import type { DshProtocolProfile } from "./types.js"

export const UPSTREAM_DSH_REVISION = "e018ed8b99"
// Compatibility projection for clients that consume legacy chat snapshots.
export const COMPATIBILITY_PROFILE = "dsh-0.1.7" satisfies DshProtocolProfile
// Current baseline for contract declarations at the pinned upstream revision.
export const BASELINE_PROFILE = "dsh-0.4" satisfies DshProtocolProfile
