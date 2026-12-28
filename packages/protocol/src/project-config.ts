import { z } from "zod"

const text = z
  .string()
  .regex(/\S/)
  .refine((value) => !value.includes("\0"), "NUL is not allowed")

export const ProjectScriptSchema = z.strictObject({
  name: text,
  command: text,
  icon: z
    .enum(["play", "test", "lint", "configure", "build", "debug"])
    .optional(),
})
export type ProjectScript = z.infer<typeof ProjectScriptSchema>

export const ProjectConfigSchema = z.strictObject({
  defaultEnvMode: z.enum(["local", "worktree"]).optional(),
  worktree: z
    .strictObject({
      sharedDirectories: z.array(text).optional(),
      setup: text.optional(),
      setupPolicy: z.enum(["wait", "async"]).optional(),
      settle: text.optional(),
    })
    .optional(),
  scripts: z.array(ProjectScriptSchema).max(50).optional(),
})
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>

export const ProjectConfigSummarySchema = z.object({
  hasHephJson: z.boolean(),
  hasWorktreeInclude: z.boolean(),
  config: ProjectConfigSchema.optional(),
  includeCount: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
})
export type ProjectConfigSummary = z.infer<typeof ProjectConfigSummarySchema>
