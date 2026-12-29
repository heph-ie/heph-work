import type { DelegatedTask } from "@heph/protocol"
import {
  DelegationRoster,
  type DelegationRosterProps,
} from "./DelegationRoster.js"

export {
  delegatedTaskStatusMeta,
  isDelegatedTaskActive,
} from "../lib/delegation-roster.js"

export interface DelegatedTaskRowsProps extends DelegationRosterProps {
  tasks: readonly DelegatedTask[]
}

export function DelegatedTaskRows(props: DelegatedTaskRowsProps) {
  return <DelegationRoster {...props} />
}
