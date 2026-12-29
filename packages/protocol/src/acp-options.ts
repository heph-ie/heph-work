import { z } from "zod"
import { isReasoningOptionId } from "./automation.js"

const id = z.string().trim().min(1).max(256)
const name = z.string().optional()
const config = z.object({
  id,
  name,
  category: z.string().nullish(),
  currentValue: id.nullish().catch(undefined),
  options: z.array(z.object({ value: z.string(), name })).default([]),
})
const probe = z.object({
  available: z.boolean().optional(),
  models: z
    .object({
      currentModelId: id.nullish().catch(undefined),
      availableModels: z.array(z.object({ modelId: id, name })).default([]),
    })
    .nullish(),
  configOptions: z.array(config).default([]),
})

/** Project normalized ACP probe results onto safe automation choices. */
export function projectAcpOptions(meta: unknown) {
  const { data } = probe.safeParse(meta)
  const { configOptions: options = [], models } =
    data?.available === false ? {} : (data ?? {})
  const model = options.find(
    (o) =>
      o.category === "model" || (o.id === "model" && o.category !== "mode"),
  )
  const choices = model?.options.length
    ? model.options.map(({ value, name }) => ({ modelId: value, name }))
    : (models?.availableModels ?? [])
  return {
    currentModel: model?.currentValue ?? models?.currentModelId ?? undefined,
    availableModels: choices
      .filter(({ modelId }) => modelId.trim() && modelId.length <= 256)
      .slice(0, 256)
      .map(({ modelId, name }) => ({
        modelId,
        name: name?.slice(0, 256) || modelId,
      })),
    configOptions: options
      .filter(
        (o) =>
          isReasoningOptionId(o.id) &&
          o.category !== "mode" &&
          o.category !== "model" &&
          o.options.length,
      )
      .slice(0, 8)
      .map((o) => ({
        id: o.id,
        name: o.name?.slice(0, 256) || o.id,
        currentValue: o.currentValue ?? undefined,
        options: o.options
          .filter((choice) => choice.value.trim() && choice.value.length <= 128)
          .slice(0, 64)
          .map(({ value, name }) => ({
            value,
            name: name?.slice(0, 256) || value,
          })),
      })),
  }
}
