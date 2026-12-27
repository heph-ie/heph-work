export type ContractStatus = "supported" | "partial" | "unsupported"
export type ContractKind = "service" | "module" | "slot" | "event"
export type ContractSide = "host" | "client"
export type DshProtocolProfile = "dsh-0.1.7" | "dsh-0.4"
export interface ContractDescriptor {
  id: string
  aliases?: readonly string[]
  kind: ContractKind
  side: ContractSide
  status: ContractStatus
  upstreamRevision: string
  profile: DshProtocolProfile
  notes?: string
  testId: string
  readonly?: boolean
}
export interface VerifiedPluginEvidence {
  id: string
  version: string
  dshProfile: DshProtocolProfile
  verifiedAt: string
  operations: readonly string[]
}
