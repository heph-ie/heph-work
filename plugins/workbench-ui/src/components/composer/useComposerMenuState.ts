import { useId, useLayoutEffect, useState } from "react"
import type {
  MentionCandidate,
  SlashCandidate,
} from "./useComposerAutocomplete.js"

type Candidate = MentionCandidate | SlashCandidate

export function candidateId(candidate: Candidate) {
  return "kind" in candidate
    ? `${candidate.kind}:${candidate.id}`
    : `${candidate.source}:${candidate.name}`
}

export function useComposerMenuState(candidates: readonly Candidate[]) {
  const menuId = useId()
  const [selectedId, setSelectedId] = useState<string>()
  const index = Math.max(
    0,
    candidates.findIndex((candidate) => candidateId(candidate) === selectedId),
  )
  const activeId = candidates.length
    ? candidateId(candidates[index])
    : undefined
  // Remember even the implicit first option if discovery later inserts a group above it.
  useLayoutEffect(() => {
    if (activeId !== selectedId) setSelectedId(activeId)
  }, [activeId, selectedId])

  function optionId(id: string) {
    return `${menuId}-${encodeURIComponent(id)}`
  }

  return {
    menuId,
    activeOptionId: activeId && optionId(activeId),
    optionProps(candidate: Candidate) {
      const id = candidateId(candidate)
      return {
        id: optionId(id),
        selected: activeId === id,
        onMouseEnter: () => setSelectedId(id),
      }
    },
    index,
    reset: () => setSelectedId(undefined),
    move(step: number) {
      const count = candidates.length
      if (count)
        setSelectedId(candidateId(candidates[(index + count + step) % count]))
    },
  }
}
