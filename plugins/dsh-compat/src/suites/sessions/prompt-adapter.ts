import type {
  DshClientSession,
  RemoteResult,
  SessionRpcClient,
} from "./types.js"

function failure(code: string, message: string): RemoteResult<never> {
  return { ok: false, error: { code, message } }
}
export class PromptAdapter {
  constructor(
    private client: SessionRpcClient,
    private sessionId: string,
    private live: () => boolean,
  ) {}
  readonly prompt: DshClientSession["prompt"] = async (
    blocks,
    mode = "queue",
  ) => {
    if (!this.live())
      return failure("SESSION_RELEASED", "Session has been released")
    if (mode !== "queue")
      return failure(
        "UNSUPPORTED_MODE",
        mode === "steer"
          ? "steer mode is not supported"
          : "Only queue mode is supported",
      )
    if (!Array.isArray(blocks) || !blocks.length)
      return failure("INVALID_BLOCKS", "Expected text blocks")
    for (const block of blocks) {
      if (
        block?.type !== "text" ||
        typeof block.text !== "string" ||
        !block.text.trim()
      )
        return failure("INVALID_BLOCKS", "Expected non-empty text")
    }
    try {
      const result = (await this.client.call("dsh.sessions.prompt", {
        sessionId: this.sessionId,
        blocks,
        mode,
      })) as RemoteResult<{ accepted: true }> | undefined
      if (result?.ok === true && result.value?.accepted === true)
        return { ok: true, value: { accepted: true } }
      if (
        result?.ok === false &&
        typeof result.error?.code === "string" &&
        typeof result.error.message === "string"
      )
        return failure(result.error.code, result.error.message)
      return failure("PROMPT_FAILED", "Invalid prompt response")
    } catch (error) {
      return failure(
        "PROMPT_FAILED",
        error instanceof Error ? error.message : String(error),
      )
    }
  }
}
