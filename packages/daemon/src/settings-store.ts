import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { writeFileAtomicSync } from "@heph/node-kit/fs"
import {
  DEFAULT_WORKTREE_BRANCH_PREFIX,
  normalizeWorktreeBranchPrefix,
} from "@heph/protocol"
import { z } from "zod"

export const StoredMcpServerSchema = z.object({
  id: z.string().trim().min(1),
  command: z.string().trim().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  workspaceId: z.string().optional(),
})
export type StoredMcpServer = z.infer<typeof StoredMcpServerSchema>

const bounded = (max: number) =>
  z
    .number()
    .int()
    .transform((n) => Math.max(1, Math.min(max, n)))
const preferences = z.strictObject({
  idleTimeoutMinutes: bounded(120),
  maxAutoHops: bounded(20),
  gateTimeoutMinutes: bounded(120),
  worktreeBranchPrefix: z
    .string()
    .transform(normalizeWorktreeBranchPrefix)
    .pipe(z.string("Invalid worktree branch prefix")),
  worktreeSetupPolicy: z.enum(["auto", "skip"]),
  defaultShell: z.string(),
})
export const DaemonSettingsPatchSchema = preferences.partial()
// Defaults belong on the complete settings only. A partial patch must
// preserve an existing "skip" preference when another field changes.
export const DaemonSettingsSchema = preferences.extend({
  worktreeBranchPrefix: preferences.shape.worktreeBranchPrefix.catch(
    DEFAULT_WORKTREE_BRANCH_PREFIX,
  ),
  worktreeSetupPolicy: preferences.shape.worktreeSetupPolicy.default("auto"),
  mcpServers: z.array(StoredMcpServerSchema),
})
export type DaemonSettings = z.infer<typeof DaemonSettingsSchema>
export const DEFAULT_DAEMON_SETTINGS: DaemonSettings = {
  idleTimeoutMinutes: 3,
  maxAutoHops: 5,
  gateTimeoutMinutes: 10,
  worktreeBranchPrefix: DEFAULT_WORKTREE_BRANCH_PREFIX,
  worktreeSetupPolicy: "auto",
  defaultShell: "",
  mcpServers: [],
}

export function loadDaemonSettings(homeDir: string): DaemonSettings {
  const file = path.join(homeDir, "settings.json")
  if (!existsSync(file)) return structuredClone(DEFAULT_DAEMON_SETTINGS)
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    throw new Error("Cannot read settings.json")
  }
  return DaemonSettingsSchema.parse({
    ...DEFAULT_DAEMON_SETTINGS,
    ...DaemonSettingsSchema.partial().parse(raw),
  })
}

export function saveDaemonSettings(homeDir: string, settings: DaemonSettings) {
  const next = DaemonSettingsSchema.parse(settings)
  writeFileAtomicSync(
    path.join(homeDir, "settings.json"),
    `${JSON.stringify(next, null, 2)}\n`,
  )
}

export function patchDaemonSettings(
  homeDir: string,
  current: DaemonSettings,
  patch: unknown,
) {
  const next = {
    ...current,
    ...DaemonSettingsPatchSchema.parse(patch),
  }
  saveDaemonSettings(homeDir, next)
  return next
}

export function redactMcpServer({
  id,
  command,
  args,
  workspaceId,
  env,
}: StoredMcpServer) {
  return { id, command, args, workspaceId, envKeys: Object.keys(env ?? {}) }
}
export function redactDaemonSettings(settings: DaemonSettings) {
  return { ...settings, mcpServers: settings.mcpServers.map(redactMcpServer) }
}
