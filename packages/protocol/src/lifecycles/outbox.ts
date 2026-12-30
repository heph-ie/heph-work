import {
  accept,
  assertNever,
  ignore,
  reject,
  type Transition,
} from "../lifecycle.js"
export type OutboxStatus = "pending" | "dispatched" | "done" | "failed"
export type OutboxAction =
  | { type: "dispatch" }
  | { type: "succeed" }
  | { type: "fail" }
  | { type: "unavailable" }
  | { type: "recover_stale" }
export function transitionOutbox(
  status: OutboxStatus,
  action: OutboxAction,
): Transition<OutboxStatus> {
  let next: OutboxStatus
  switch (action.type) {
    case "dispatch":
      next = "dispatched"
      break
    case "succeed":
      next = "done"
      break
    case "fail":
      next = "failed"
      break
    case "unavailable":
    case "recover_stale":
      next = "pending"
      break
    default:
      return assertNever(action)
  }
  if (status === next) return ignore("duplicate")
  if (status === "done" || status === "failed")
    return reject("effect is terminal")
  return accept(next)
}
