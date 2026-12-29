import { z } from "zod"

export const DEFAULT_WORKTREE_BRANCH_PREFIX = "heph/"

/** A safe Git branch namespace, including exactly one separator before the thread ID. */
export function normalizeWorktreeBranchPrefix(
  value: string,
): string | undefined {
  const prefix = value.trim().replace(/\/$/, "")
  if (prefix.startsWith("-") || prefix.includes("..")) return
  for (const part of prefix.split("/")) {
    if (
      !/^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_.-]*$/u.test(part) ||
      part.endsWith(".") ||
      part.endsWith(".lock")
    )
      return
  }
  return `${prefix}/`
}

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
