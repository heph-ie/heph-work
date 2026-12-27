import os from "node:os"
import path from "node:path"

function resolveHome(): string {
  const override = process.env.HEPH_HOME?.trim()
  return override ? path.resolve(override) : path.join(os.homedir(), ".heph")
}

export function dshHomePath(...segments: string[]): string {
  return path.join(resolveHome(), ...segments)
}

export function getDshHomeDir(): string {
  return resolveHome()
}

export default { dshHomePath, getDshHomeDir }
