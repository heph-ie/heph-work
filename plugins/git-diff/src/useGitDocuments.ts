import { useState } from "react"

export interface GitDocument {
  kind: "review_all" | "staged" | "unstaged" | "untracked" | "commit"
  path?: string
  sha?: string
}

interface Tab extends GitDocument {
  key: string
}

export function useGitDocuments() {
  const [tabs, setTabs] = useState<Tab[]>([])
  const [selected, select] = useState<string>()
  function open(doc: GitDocument) {
    const key = JSON.stringify([doc.kind, doc.path, doc.sha])
    setTabs((current) =>
      current.some((tab) => tab.key === key)
        ? current
        : [...current, { ...doc, key }],
    )
    select(key)
  }
  function close(index: number) {
    const remaining = tabs.filter((_, i) => i !== index)
    if (tabs[index].key === selected)
      select((remaining[index] ?? remaining.at(-1))?.key)
    setTabs(remaining)
  }
  return {
    tabs,
    active: tabs.find((tab) => tab.key === selected),
    select,
    open,
    close,
  }
}
