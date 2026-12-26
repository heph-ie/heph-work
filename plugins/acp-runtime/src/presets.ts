import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { access, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

/**
 * Launch presets for the mainstream ACP-capable CLI agents. Each preset
 * lists distribution channels in preference order; `resolvePreset` picks
 * the first channel whose binary resolves on this machine (preflight).
 */
export interface PresetChannel {
  kind: "binary" | "npx" | "uvx" | "registry"
  /** Program to exec (binary name, or "npx"/"uvx" runner). */
  command: string
  args: string[]
  /** Runner-attached package spec for npx/uvx channels. */
  packageSpec?: string
}

export interface AcpPreset {
  id: string
  label: string
  channels: PresetChannel[]
}

export const BUILT_IN_PRESETS: AcpPreset[] = [
  {
    id: "claude-code",
    label: "Claude Code",
    channels: [
      {
        kind: "binary",
        command: "claude-agent-acp",
        args: [],
      },
      {
        kind: "binary",
        command: "claude-code-acp",
        args: [],
      },
      {
        kind: "npx",
        command: "npx",
        args: ["-y"],
        packageSpec: "@agentclientprotocol/claude-agent-acp",
      },
    ],
  },
  {
    id: "codex",
    label: "Codex",
    channels: [
      { kind: "binary", command: "codex-acp", args: [] },
      {
        kind: "npx",
        command: "npx",
        args: ["-y"],
        packageSpec: "@agentclientprotocol/codex-acp",
      },
    ],
  },
  {
    id: "opencode",
    label: "OpenCode",
    channels: [{ kind: "binary", command: "opencode", args: ["acp"] }],
  },
  {
    id: "pi",
    label: "Pi",
    channels: [{ kind: "binary", command: "pi-acp", args: [] }],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    channels: [
      { kind: "binary", command: "agy", args: ["acp"] },
      { kind: "binary", command: "antigravity-acp", args: [] },
    ],
  },
]

export interface ResolvedPreset {
  presetId: string
  command: string
  args: string[]
  channel: PresetChannel["kind"]
  env?: Record<string, string>
}

export interface PresetProbeResult {
  id: string
  label: string
  available: boolean
  channel: "binary" | "npx" | "uvx" | "missing"
  resolvedPath?: string
  enabled?: boolean
  isCustom?: boolean
  args?: string[]
  command?: string
}

/**
 * Additional POSIX binary directories searched after `PATH` so GUI-launched
 * daemons with a minimal `PATH` can still locate user-installed CLI tools.
 */
export function extraBinaryDirs(): string[] {
  if (process.platform === "win32") return []
  const home = os.homedir()
  return Array.from(
    new Set([
      path.join(home, ".local", "bin"),
      path.join(home, ".opencode", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      path.join(home, ".npm-global", "bin"),
      path.join(home, ".bun", "bin"),
      path.join(home, ".cargo", "bin"),
    ]),
  )
}

async function isExecutableFile(p: string): Promise<boolean> {
  try {
    const info = await stat(p)
    if (!info.isFile()) return false
    await access(p, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolves a command name or explicit path to an executable file, skipping
 * directories. On POSIX, searches `process.env.PATH` first and falls back to
 * `extraBinaryDirs()`.
 */
export async function resolveExecutablePath(
  command: string,
  extraDirs?: string[],
): Promise<string | null> {
  if (command.length === 0) return null
  if (command.includes("/") || command.includes("\\")) {
    return (await isExecutableFile(command)) ? path.resolve(command) : null
  }
  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync("where", [command])
      const first = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      return first ?? null
    } catch {
      return null
    }
  }
  const pathEntries = (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((entry) => entry.length > 0)
  const searchDirs = Array.from(
    new Set([...pathEntries, ...(extraDirs ?? extraBinaryDirs())]),
  )
  for (const dir of searchDirs) {
    const candidate = path.resolve(dir, command)
    if (await isExecutableFile(candidate)) {
      return candidate
    }
  }
  return null
}

type Overrides = Record<
  string,
  import("./agent-config-store.js").AgentPresetOverride
>
type Options = { extraDirs?: string[]; customPresets?: AcpPreset[] }

async function findChannel(preset: AcpPreset, opts: Options) {
  for (const channel of preset.channels) {
    if (channel.kind === "registry") continue
    const resolvedPath = await resolveExecutablePath(
      channel.command,
      opts.extraDirs,
    )
    if (!resolvedPath) continue
    const args =
      channel.kind === "binary"
        ? channel.args
        : [...channel.args, channel.packageSpec]
    if (!args.every((arg): arg is string => arg !== undefined))
      throw new Error("Missing package spec")
    return {
      command: channel.command,
      channel: channel.kind,
      args,
      resolvedPath,
    }
  }
}

export async function probePresets(
  overrides: Overrides = {},
  opts: Options = {},
  customPresets = opts.customPresets ?? [],
): Promise<PresetProbeResult[]> {
  return Promise.all(
    [...BUILT_IN_PRESETS, ...customPresets].map(async (preset) => {
      const override = overrides[preset.id]
      const command = override?.command?.trim()
      const found = await findChannel(
        command
          ? {
              ...preset,
              channels: [
                { kind: "binary", command, args: override?.args ?? [] },
              ],
            }
          : preset,
        opts,
      )
      return {
        id: preset.id,
        label: preset.label,
        isCustom: customPresets.includes(preset),
        enabled: override?.enabled ?? true,
        available: !!found,
        channel: "missing" as const,
        ...found,
        args: override?.args ?? found?.args ?? preset.channels[0]?.args ?? [],
      }
    }),
  )
}

export async function resolvePreset(
  presetId: string,
  overrides: Overrides = {},
  opts: Options = {},
  customPresets = opts.customPresets ?? [],
): Promise<ResolvedPreset> {
  const override = overrides[presetId]
  if (override?.enabled === false)
    throw new Error(`Disabled ACP provider ${presetId}`)
  const command = override?.command?.trim()
  const preset = [...BUILT_IN_PRESETS, ...customPresets].find(
    (p) => p.id === presetId,
  )
  if (!command && !preset)
    throw new Error(`unknown acp provider preset "${presetId}"`)
  const found = command
    ? {
        command:
          (await resolveExecutablePath(command, opts.extraDirs)) ?? command,
        channel: "registry" as const,
        args: [],
      }
    : preset && (await findChannel(preset, opts))
  if (!found)
    throw new Error(
      `preset "${presetId}" has no resolvable launch channel on this machine`,
    )
  const result = {
    presetId,
    command: found.command,
    channel: found.channel,
    args: override?.args ?? found.args,
  }
  const env = Object.entries(override?.env ?? {})
  if (!env.length) return result
  if (env.some(([key]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)))
    throw new Error("Invalid ACP environment variable name")
  return {
    ...result,
    env: Object.fromEntries(env),
  }
}
