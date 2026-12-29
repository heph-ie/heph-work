import { z } from "zod"
import type { DecisionGate } from "./entities.js"

const kind = z.enum([
  "allow_once",
  "allow_always",
  "reject_once",
  "reject_always",
])
const optionId = z.string().refine((value) => value.trim().length > 0)
const option = z.object({ optionId, name: z.string(), kind })
export type AcpPermissionOption = z.infer<typeof option>
export const AcpPermissionOptionsSchema = z
  .array(option)
  .refine(
    (options) =>
      new Set(options.map((item) => item.optionId)).size === options.length,
    "ACP permission option IDs must be unique",
  )
export const AcpPermissionResolutionSchema = z.union([
  z.strictObject({ outcome: z.literal("cancelled") }),
  z.strictObject({ outcome: kind, optionId }),
])

/** Undefined identifies non-ACP gates. Invalid or ambiguous offers authorize nothing. */
export function acpPermissionOptions(
  payload: unknown,
): AcpPermissionOption[] | undefined {
  if (
    !payload ||
    typeof payload !== "object" ||
    !("request" in payload) ||
    ("source" in payload && payload.source === "plugin_tool")
  )
    return undefined
  const request = payload.request
  if (!request || typeof request !== "object" || !("options" in request))
    return []
  return AcpPermissionOptionsSchema.safeParse(request.options).data ?? []
}

const choice = z.strictObject({
  outcome: kind.or(z.enum(["approved", "rejected", "cancelled"])),
  optionId: optionId.optional(),
})

/** Bind consent to the original offer inside the gate resolution transaction. */
export function resolveAcpPermission(
  gate: DecisionGate,
  resolution: unknown,
): unknown {
  if (gate.kind !== "permission") return resolution
  const options = acpPermissionOptions(gate.payload)
  if (!options) return resolution
  const decision = choice.parse(resolution)
  if (decision.outcome === "cancelled" && decision.optionId === undefined)
    return { outcome: "cancelled" }
  const outcome =
    decision.outcome === "approved"
      ? "allow_once"
      : decision.outcome === "rejected"
        ? "reject_once"
        : decision.outcome
  const matches = options.filter(
    (item) =>
      item.kind === outcome &&
      (decision.optionId === undefined
        ? outcome === "allow_once" || outcome === "reject_once"
        : item.optionId === decision.optionId),
  )
  if (matches.length !== 1)
    throw new Error(
      "Select an offered ACP permission option matching the decision",
    )
  return { outcome: matches[0].kind, optionId: matches[0].optionId }
}
