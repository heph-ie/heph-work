import type { ChildWorktreeCardData } from "../lib/delegation-roster.js"
import { DelegationRoster } from "./DelegationRoster.js"

export type { ChildWorktreeCardData } from "../lib/delegation-roster.js"

export function ChildWorktreeCards({
  cards,
}: {
  cards: readonly ChildWorktreeCardData[]
}) {
  return <DelegationRoster cards={cards} />
}
