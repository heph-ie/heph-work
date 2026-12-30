import { homedir } from "node:os"
import { join, resolve } from "node:path"

export function resolveDaemonHomeDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.HEPH_HOME?.trim()
  return override ? resolve(override) : join(homedir(), ".heph")
}
