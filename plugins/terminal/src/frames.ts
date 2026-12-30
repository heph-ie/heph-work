import { z } from "zod"

export const dimensions = z.object({
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
})

export const clientFrame = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("stdin"), data: z.string() }),
  dimensions.extend({ type: z.literal("resize") }).strict(),
])

export type ClientFrame = z.infer<typeof clientFrame>
