import type { DecisionGate } from "@heph/protocol"
import { asRecord, firstNonBlank, firstNonEmpty } from "./record.js"

const resourceKeys = ["path", "filePath", "file_path", "resource", "url", "uri"]
const knownFields = new Set([
  ...resourceKeys,
  "command",
  "cmd",
  "cwd",
  "description",
  "reason",
  "request",
])

export function permissionDetails(gate: DecisionGate) {
  if (gate.kind !== "permission") return undefined
  const payload = asRecord(gate.payload)
  if (payload.source === "plugin_tool") {
    const resource = [
      firstNonBlank(payload.pluginId),
      firstNonBlank(payload.toolName),
    ]
      .filter(Boolean)
      .join(" · ")
    return {
      pluginTool: true,
      allowSessionOption: payload.allowSessionOption === true,
      description: firstNonEmpty(payload.detail),
      resources: resource ? [resource] : [],
      extraFields: [],
    }
  }

  const request = asRecord(payload.request)
  const tool = asRecord(asRecord(request.raw).toolCall)
  const input = asRecord(tool.rawInput)
  // Preserve argv boundaries, shell whitespace and exact file names.
  const command = firstNonBlank(
    ...[payload.command, payload.cmd, input.command, input.cmd].map((value) =>
      Array.isArray(value) ? JSON.stringify(value) : value,
    ),
  )
  const locations = Array.isArray(tool.locations) ? tool.locations : []
  const resources = [
    ...[payload, input].flatMap((source) =>
      resourceKeys.map((key) => source[key]),
    ),
    ...locations.map((location) => asRecord(location).path),
  ]
    .map((value) => firstNonBlank(value))
    .filter((value) => value !== undefined)
  const requestTitle = firstNonEmpty(request.title)
  const extraFields = Object.entries(payload)
    .filter(
      ([key, value]) =>
        !knownFields.has(key) &&
        (typeof value === "string" || typeof value === "number"),
    )
    .map(([key, value]) => ({ key, value: String(value) }))
  return {
    command,
    resources: [...new Set(resources)],
    cwd: firstNonBlank(payload.cwd, input.cwd),
    description:
      firstNonEmpty(payload.description, payload.reason) ??
      (requestTitle && !gate.title.endsWith(requestTitle)
        ? requestTitle
        : undefined),
    extraFields,
  }
}
