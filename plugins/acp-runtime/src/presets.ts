import { execFile } from "node:child_process"
import { constants, readdirSync, statSync } from "node:fs"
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
  extraDirs?: string[]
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

export function managedToolsDir(homeDir: string) {
  return path.join(homeDir, "tools")
}

export function managedToolsBinDir(homeDir: string) {
  return path.join(managedToolsDir(homeDir), "node_modules", ".bin")
}

function latestNvmBin(home: string) {
  const root = path.join(home, ".nvm", "versions", "node")
  try {
    return readdirSync(root)
      .filter((version) => /^v?\d+\.\d+\.\d+$/.test(version))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
      .map((version) => path.join(root, version, "bin"))
      .find((bin) => statSync(bin, { throwIfNoEntry: false })?.isDirectory())
  } catch {
    return undefined
  }
}

export function extraBinaryDirs(homeDir?: string): string[] {
  const dirs: string[] = []
  if (process.platform !== "win32") {
    const home = os.homedir()
    dirs.push(
      path.join(home, ".local/bin"),
      path.join(home, ".opencode/bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      path.join(home, ".npm-global/bin"),
      path.join(home, ".bun/bin"),
      path.join(home, ".cargo/bin"),
      path.join(home, ".volta/bin"),
      path.join(home, ".fnm/current/bin"),
      path.join(home, ".local/share/fnm/aliases/default/bin"),
      path.join(home, ".local/share/mise/shims"),
      path.join(home, ".asdf/shims"),
    )
    const nvm = latestNvmBin(home)
    if (nvm) dirs.push(nvm)
  }
  if (homeDir) dirs.push(managedToolsBinDir(homeDir))
  return dirs
}

export function enrichedPath(
  command: string,
  extraDirs = extraBinaryDirs(),
  base = process.env.PATH ?? "",
) {
  const dirs = new Set(base.split(path.delimiter).filter(Boolean))
  if (path.isAbsolute(command) && !extraDirs.includes(path.dirname(command)))
    dirs.add(path.dirname(command))
  for (const dir of extraDirs) dirs.add(dir)
  return [...dirs].join(path.delimiter)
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
      const { stdout } = await execFileAsync("where", [command], {
        env: { ...process.env, PATH: enrichedPath(command, extraDirs) },
      })
      const first = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      return first ?? null
    } catch {
      return null
    }
  }
  const searchDirs = enrichedPath(command, extraDirs)
    .split(path.delimiter)
    .filter(Boolean)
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
    extraDirs: opts.extraDirs,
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
