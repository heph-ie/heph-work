import type { Context } from "cordis"

interface ActionCard {
  workspaceId: string
  threadId: string
  turnId?: string
  title: string
  payload?: unknown
}

export function actionCards(ctx: Context) {
  // The kernel gate registry is observer-only. The store dispatches gate.raise
  // and enforces human-only resolution. Never forward callbacks or actor fields.
  function create({
    workspaceId,
    threadId,
    turnId,
    title,
    payload,
  }: ActionCard) {
    return ctx.store.gates.raise({
      workspaceId,
      threadId,
      ...(turnId ? { turnId } : {}),
      kind: "permission",
      title,
      payload: payload ?? {},
    })
  }
  return { create, requestApproval: create }
}
declare module "cordis" {
  interface Context {
    actionCards: ReturnType<typeof actionCards>
  }
}
