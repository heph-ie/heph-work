import type { MessageRendererSpec } from "@core/workbench-ui"
import { unsupported } from "../unsupported.js"

// Workbench supplies a bounded preview. Never mark truncated JSON as complete.
function argumentView(raw: string) {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = undefined
  }
  const object =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  const has = (key: string) => !!object && Object.hasOwn(object, key)
  const value = (key: string) => (has(key) ? object?.[key] : undefined)
  return {
    isSealed: true,
    invalid: parsed === undefined,
    closed: () => parsed !== undefined,
    keys: () => (object ? Object.keys(object) : []),
    has,
    complete: has,
    value,
    text(key: string) {
      const item = value(key)
      return typeof item === "string" ? item : undefined
    },
  }
}

export function toolProps(
  message: Parameters<MessageRendererSpec["render"]>[1],
) {
  const payload = message.card?.payload
  const data =
    payload && typeof payload === "object"
      ? (payload as Record<string, unknown>)
      : undefined
  const callId = data?.id ?? message.id
  const name = message.card?.name
  const argsRaw =
    typeof data?.rawInputPreview === "string" ? data.rawInputPreview : ""
  const phase =
    data?.status === "completed" || data?.status === "failed"
      ? "result"
      : data?.status === "pending"
        ? "preparing"
        : "start"
  const output = data?.resultDetail ?? data?.resultExcerpt
  const head = {
    name,
    callId,
    time: Date.parse(message.createdAt),
    args: argumentView(argsRaw),
    subCalls: [],
  }
  const block =
    phase === "result"
      ? {
          ...head,
          kind: "tool-result",
          seq: message.sequence,
          call: { name, argsRaw },
          callTime: null,
          isError: data?.status === "failed",
          content:
            typeof output === "string" ? [{ type: "text", text: output }] : [],
        }
      : { ...head, phase, argsRaw }
  return {
    callId,
    toolName: name,
    sessionId: message.threadId,
    phase,
    block,
    openFile: () => unsupported("toolUi.openFile"),
    loadImage: () => unsupported("toolUi.loadImage"),
  }
}
