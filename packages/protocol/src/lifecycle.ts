export type Transition<S, E = never> =
  | {
      readonly kind: "accepted"
      readonly state: S
      readonly effects: readonly E[]
    }
  | { readonly kind: "ignored"; readonly reason: "stale" | "duplicate" }
  | { readonly kind: "rejected"; readonly reason: string }

export type LifecycleReducer<S, A, E = never> = (
  state: S,
  action: A,
) => Transition<S, E>

export function accept<S, E = never>(
  state: S,
  effects: readonly E[] = [],
): Transition<S, E> {
  return { kind: "accepted", state, effects }
}
export function ignore<S, E = never>(
  reason: "stale" | "duplicate",
): Transition<S, E> {
  return { kind: "ignored", reason }
}
export function reject<S, E = never>(reason: string): Transition<S, E> {
  return { kind: "rejected", reason }
}
export function assertNever(value: never): never {
  throw new Error(`Unexpected lifecycle branch: ${JSON.stringify(value)}`)
}
