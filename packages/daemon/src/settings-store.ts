import { randomUUID } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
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
  worktreeBranchPrefix: z.string(),
  defaultShell: z.string(),
})
export const DaemonSettingsPatchSchema = preferences.partial()
const settingsSchema = preferences.extend({
  mcpServers: z.array(StoredMcpServerSchema),
})
export type DaemonSettings = z.infer<typeof settingsSchema>
export const DEFAULT_DAEMON_SETTINGS: DaemonSettings = {
  idleTimeoutMinutes: 3,
  maxAutoHops: 5,
  gateTimeoutMinutes: 10,
  worktreeBranchPrefix: "heph/",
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
  return settingsSchema.parse({
    ...DEFAULT_DAEMON_SETTINGS,
    ...settingsSchema.partial().parse(raw),
  })
}

export function saveDaemonSettings(homeDir: string, settings: DaemonSettings) {
  const next = settingsSchema.parse(settings)
  mkdirSync(homeDir, { recursive: true })
  const file = path.join(homeDir, "settings.json")
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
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
