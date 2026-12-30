import type { HephClientContext } from "@heph/plugin-sdk/client"
import { formatErrorMessage } from "@heph/ui"
import { useCallback, useLayoutEffect, useRef, useState } from "react"
import type { GitScope } from "./useGitSnapshot.js"

export function useCommitDraft(
  ctx: HephClientContext,
  scope: GitScope,
  mode: "staged" | "tracked",
  fingerprint: string,
) {
  const { worktreePath } = scope
  const [draft, setDraft] = useState<{
    worktreePath: string
    message: string
    generated?: { fingerprint: string; mode: typeof mode }
  }>()
  const [error, setError] = useState("")
  const [started, setStarted] = useState<number>()
  const request = useRef<string | undefined>(undefined)
  const edits = useRef(0)
  const cancel = useCallback(() => {
    const requestId = request.current
    if (!requestId) return
    request.current = undefined
    setStarted(undefined)
    void ctx.rpc
      .call("worktree.cancelGeneration", { requestId })
      .catch(() => {})
  }, [ctx.rpc])

  // Manual edits survive refreshes within the same checkout.
  useLayoutEffect(() => {
    setDraft((previous) => {
      if (previous?.worktreePath !== worktreePath) return
      const source = previous.generated
      if (
        source &&
        (source.mode !== mode || source.fingerprint !== fingerprint)
      )
        return
      return previous
    })
    setError("")
    return cancel
  }, [cancel, worktreePath, mode, fingerprint])

  async function generate() {
    if (request.current) return
    const requestId = crypto.getRandomValues(new Uint32Array(4)).join("-")
    request.current = requestId
    const revision = edits.current
    setStarted(Date.now())
    setError("")
    try {
      const { message } = await ctx.rpc.call<{ message: string }>(
        "worktree.generateCommitMessage",
        {
          ...scope,
          requestId,
          mode,
          locale: ctx.workbench.getSnapshot().locale,
        },
      )
      if (request.current === requestId && edits.current === revision)
        setDraft({ worktreePath, message, generated: { fingerprint, mode } })
    } catch (error) {
      if (request.current === requestId) setError(formatErrorMessage(error))
    } finally {
      if (request.current === requestId) {
        request.current = undefined
        setStarted(undefined)
      }
    }
  }

  function edit(value: string) {
    edits.current++
    setDraft({ worktreePath, message: value })
    setError("")
  }

  return {
    message: draft?.message ?? "",
    edit,
    generate,
    started,
    cancel,
    error,
  }
}
