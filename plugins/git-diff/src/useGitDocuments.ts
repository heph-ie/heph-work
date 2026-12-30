import { useTabStripReducer } from "@heph/ui"

export type GitDocument =
  | { kind: "review_all"; path?: never; sha?: never }
  | { kind: "staged" | "unstaged" | "untracked"; path: string; sha?: never }
  | { kind: "commit"; path: string; sha: string }

export function useGitDocuments() {
  const strip = useTabStripReducer<GitDocument & { key: string }>()
  return {
    ...strip,
    open(doc: GitDocument) {
      const key = JSON.stringify([doc.kind, doc.path, doc.sha])
      strip.open({ ...doc, key })
    },
  }
}
