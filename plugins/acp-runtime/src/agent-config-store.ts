import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { extname, isAbsolute, join, resolve } from "node:path"
import { writeFileAtomicSync } from "@heph/node-kit/fs"
import type { HostToolsPolicy, PermissionPolicy } from "@heph/protocol"
import { BUILT_IN_PRESETS } from "./presets.js"

export interface AgentPresetOverride {
  enabled?: boolean
  command?: string
  args?: string[]
  env?: Record<string, string>
  defaultModel?: string | null
  defaultConfigOptions?: Record<string, string>
  permissionPolicy?: PermissionPolicy
  hostToolsPolicy?: HostToolsPolicy
}
export interface CustomAcpAgent extends AgentPresetOverride {
  id: string
  label: string
  command: string
  args: string[]
  enabled: boolean
  nativeConfigPath?: string
}
export interface AcpAgentsConfigFile {
  overrides: Record<string, AgentPresetOverride>
  customAgents: CustomAcpAgent[]
}

function readOptional(path: string) {
  try {
    return readFileSync(path, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}
export class AgentConfigStore {
  constructor(private readonly homeDir?: string) {}
  load(): AcpAgentsConfigFile {
    const data = this.homeDir
      ? readOptional(join(this.homeDir, "acp-agents.json"))
      : undefined
    if (data === undefined) return { overrides: {}, customAgents: [] }
    const config: AcpAgentsConfigFile = JSON.parse(data)
    for (const entry of [
      ...Object.values(config.overrides),
      ...config.customAgents,
    ]) {
      const policy: unknown = entry.hostToolsPolicy
      if (policy !== undefined && policy !== "host" && policy !== "agent")
        entry.hostToolsPolicy = "agent"
    }
    return config
  }
  save(config: AcpAgentsConfigFile) {
    if (!this.homeDir) throw new Error("Agent config requires a home directory")
    writeFileAtomicSync(
      join(this.homeDir, "acp-agents.json"),
      `${JSON.stringify(config, null, 2)}\n`,
    )
  }
  add(agent: CustomAcpAgent) {
    const config = this.load()
    if (
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(agent.id) ||
      [...BUILT_IN_PRESETS, ...config.customAgents].some(
        (p) => p.id === agent.id,
      )
    )
      throw new Error("Invalid or duplicate agent ID")
    config.customAgents.push(agent)
    this.save(config)
  }
  delete(id: string) {
    if (BUILT_IN_PRESETS.some((p) => p.id === id))
      throw new Error("Cannot delete built-in agent")
    const config = this.load()
    const i = config.customAgents.findIndex((p) => p.id === id)
    if (i < 0) throw new Error("Unknown custom agent")
    config.customAgents.splice(i, 1)
    delete config.overrides[id]
    this.save(config)
  }
}
function spec(file: string, packageSpec?: string) {
  return {
    path: join(homedir(), file),
    format: file.endsWith(".toml") ? ("toml" as const) : ("json" as const),
    install: packageSpec
      ? {
          kind: "npm" as const,
          packageSpec,
          commandHint: `npm install -g ${packageSpec}`,
        }
      : {
          kind: "manual" as const,
          commandHint: "Install Antigravity CLI (agy)",
        },
  }
}
export const NATIVE_CONFIG_SPECS: Record<
  string,
  ReturnType<typeof spec>
> = Object.assign(Object.create(null), {
  "claude-code": spec(
    ".claude/settings.json",
    "@agentclientprotocol/claude-agent-acp",
  ),
  codex: spec(".codex/config.toml", "@agentclientprotocol/codex-acp"),
  opencode: spec(".config/opencode/opencode.json", "opencode-ai"),
  pi: spec(".pi/agent/settings.json", "pi-acp"),
  antigravity: spec(".gemini/antigravity/settings.json"),
})
export function nativeLocation(id: string, agents: CustomAcpAgent[] = []) {
  const builtin = NATIVE_CONFIG_SPECS[id]
  if (builtin) return { path: builtin.path, format: builtin.format }
  const file = agents.find((a) => a.id === id)?.nativeConfigPath
  if (!file) return undefined
  const path = isAbsolute(file)
    ? resolve(file)
    : resolve(homedir(), file.replace(/^~\//, ""))
  if (!isAbsolute(file) && !path.startsWith(`${homedir()}/`))
    throw new Error("Invalid relative native config path")
  const ext = extname(path).toLowerCase()
  return {
    path,
    format:
      ext === ".json"
        ? ("json" as const)
        : ext === ".toml"
          ? ("toml" as const)
          : ("text" as const),
  }
}
export function readNativeConfig(id: string, agents?: CustomAcpAgent[]) {
  const location = nativeLocation(id, agents)
  if (!location) throw new Error("No native config path")
  const content = readOptional(location.path)
  return { ...location, exists: content !== undefined, content: content ?? "" }
}
function checkToml(content: string) {
  const stack: string[] = []
  let quote = ""
  for (const [index, line] of content.split("\n").entries()) {
    const invalid = () => new Error(`Invalid TOML at line ${index + 1}`)
    let code = ""
    const continuation = !!quote || stack.length > 0
    for (let i = 0; i < line.length; i++) {
      const ch = line.charAt(i)
      if (quote) {
        if (ch === "\\" && quote.startsWith('"')) i++
        else if (line.startsWith(quote, i)) {
          i += quote.length - 1
          quote = ""
        }
        continue
      }
      if (ch === "#") break
      if (ch === '"' || ch === "'") {
        quote = line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch
        i += quote.length - 1
        code += "x"
        continue
      }
      code += ch
      if (ch === "[" || ch === "{") stack.push(ch === "[" ? "]" : "}")
      if ((ch === "]" || ch === "}") && stack.pop() !== ch) throw invalid()
    }
    code = code.trim()
    if (quote.length === 1) throw invalid()
    if (!continuation && code) {
      if (code.startsWith("[")) {
        if (stack.length || !/^\[\[?[^[\]]+\]\]?$/.test(code)) throw invalid()
      } else if (!/^[\w.-][\w. -]*=\s*[^\s=]/.test(code)) throw invalid()
    }
  }
  if (stack.length || quote)
    throw new Error("Invalid TOML: unclosed quote or bracket")
}
export function writeNativeConfig(
  id: string,
  content: string,
  agents?: CustomAcpAgent[],
) {
  const { path, format, exists, content: old } = readNativeConfig(id, agents)
  if (format === "json") {
    try {
      const value = JSON.parse(content)
      if (!value || typeof value !== "object")
        throw new Error("Expected object or array")
    } catch (error) {
      throw new Error(`Invalid JSON: ${String(error)}`)
    }
  }
  if (format === "toml") checkToml(content)
  if (exists) writeFileAtomicSync(`${path}.bak`, old)
  writeFileAtomicSync(path, content)
  return { path, backedUp: exists, bytes: Buffer.byteLength(content) }
}
