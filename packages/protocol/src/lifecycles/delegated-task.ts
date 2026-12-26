import type { DelegatedTask, DelegatedTaskStatus } from "../entities.js"
import {
  accept,
  assertNever,
  ignore,
  reject,
  type Transition,
} from "../lifecycle.js"

type Active = "queued" | "starting" | "running" | "waiting_question"
export type DelegatedTaskLifecycleState = { handoffVersion: number } & (
  | {
      status: Active
      completedAt: undefined
      resultSummary: undefined
      errorMessage: undefined
    }
  | {
      status: "completed"
      completedAt: string
      resultSummary?: string
      errorMessage: undefined
    }
  | {
      status: "failed"
      completedAt: string
      resultSummary: undefined
      errorMessage?: string
    }
  | {
      status: "cancelled"
      completedAt: string
      resultSummary: undefined
      errorMessage: undefined
    }
)

export type DelegatedTaskAction =
  | { type: "start" }
  | { type: "run" }
  | { type: "wait_question" }
  | {
      type: "complete"
      now: string
      expectedHandoffVersion?: number
      resultSummary?: string
    }
  | {
      type: "fail"
      now: string
      expectedHandoffVersion?: number
      errorMessage?: string
    }
  | { type: "cancel"; now: string }
  | { type: "follow_up"; nextHandoffVersion: number }

export function isTerminalDelegatedTaskStatus(
  status: DelegatedTaskStatus,
): boolean {
  return status === "completed" || status === "failed" || status === "cancelled"
}
function active(
  status: Active,
  handoffVersion: number,
): DelegatedTaskLifecycleState {
  return {
    status,
    handoffVersion,
    completedAt: undefined,
    resultSummary: undefined,
    errorMessage: undefined,
  }
}

export function delegatedTaskToLifecycleState(
  task: Pick<
    DelegatedTask,
    | "status"
    | "handoffVersion"
    | "completedAt"
    | "resultSummary"
    | "errorMessage"
  >,
): DelegatedTaskLifecycleState {
  const { status, handoffVersion } = task
  // The wire schema permits missing terminal timestamps. Empty means unknown.
  const completedAt = task.completedAt ?? ""
  switch (status) {
    case "completed":
      return {
        status,
        handoffVersion,
        completedAt,
        resultSummary: task.resultSummary,
        errorMessage: undefined,
      }
    case "failed":
      return {
        status,
        handoffVersion,
        completedAt,
        resultSummary: undefined,
        errorMessage: task.errorMessage,
      }
    case "cancelled":
      return {
        status,
        handoffVersion,
        completedAt,
        resultSummary: undefined,
        errorMessage: undefined,
      }
    default:
      return active(status, handoffVersion)
  }
}

export function reduceDelegatedTask(
  state: DelegatedTaskLifecycleState,
  action: DelegatedTaskAction,
): Transition<DelegatedTaskLifecycleState> {
  const { status, handoffVersion } = state
  switch (action.type) {
    case "start":
      if (status === "starting") return ignore("duplicate")
      return status === "queued"
        ? accept(active("starting", handoffVersion))
        : reject(`cannot start task from ${status}`)
    case "run":
    case "wait_question": {
      const next = action.type === "run" ? "running" : "waiting_question"
      if (status === next) return ignore("duplicate")
      return isTerminalDelegatedTaskStatus(status)
        ? reject("task is terminal")
        : accept(active(next, handoffVersion))
    }
    case "complete":
    case "fail":
    case "cancel":
      if (
        action.type !== "cancel" &&
        action.expectedHandoffVersion !== undefined &&
        action.expectedHandoffVersion !== handoffVersion
      )
        return ignore("stale")
      if (isTerminalDelegatedTaskStatus(status)) return ignore("duplicate")
      return accept(
        delegatedTaskToLifecycleState({
          handoffVersion,
          completedAt: action.now,
          status:
            action.type === "complete"
              ? "completed"
              : action.type === "fail"
                ? "failed"
                : "cancelled",
          resultSummary:
            action.type === "complete" ? action.resultSummary : undefined,
          errorMessage:
            action.type === "fail" ? action.errorMessage : undefined,
        }),
      )
    case "follow_up":
      if (status === "cancelled")
        return reject("cannot follow up cancelled task")
      return accept(
        active(
          status === "completed" || status === "failed" ? "running" : status,
          action.nextHandoffVersion,
        ),
      )
    default:
      return assertNever(action)
  }
}
