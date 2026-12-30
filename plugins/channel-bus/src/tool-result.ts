export function isToolFailure(value: unknown): value is { ok: false } {
  return (
    !!value && typeof value === "object" && "ok" in value && value.ok === false
  )
}

export { boundSerializedJson as boundToolResultJson } from "@heph/node-kit/utf8"
