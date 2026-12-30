import type { HephClientContext } from "@heph/plugin-sdk/client"
import { useCallback, useEffect, useRef, useState } from "react"
import type { GitScope } from "./useGitSnapshot.js"

export function useCommitDraft(
  ctx: HephClientContext,
  scope: GitScope,
  mode: "staged" | "tracked",
  fingerprint: string,
) {
  const [message, setMessage] = useState("")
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

  // A draft belongs to exactly one snapshot, even if the file count is unchanged.
  useEffect(() => {
    if (fingerprint) return cancel
  }, [cancel, fingerprint])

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
        setMessage(message)
    } catch (error) {
      if (request.current === requestId)
        setError(error instanceof Error ? error.message : String(error))
    } finally {
      if (request.current === requestId) {
        request.current = undefined
        setStarted(undefined)
      }
    }
  }

  function edit(value: string) {
    edits.current++
    setMessage(value)
    setError("")
  }

  return { message, edit, generate, started, cancel, error }
}
