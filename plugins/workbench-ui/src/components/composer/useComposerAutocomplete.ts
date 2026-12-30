import type {
  AgentAvatar as AgentAvatarModel,
  AgentProfile,
  PermissionPolicy,
} from "@heph/protocol"
import { useEffect, useMemo, useRef, useState } from "react"
import { useApp } from "../../app-context.js"
import { useStore, useUiSlots } from "../../hooks.js"
import { engineLabel } from "../../lib/project-helpers.js"
import { useEnginePresets } from "../../lib/useEngineIds.js"
import type { SlashSource } from "../../primitives/SlashCommandPill.js"
import { RpcCallError } from "../../rpc-client.js"
import { useComposerMenuState } from "./useComposerMenuState.js"
import type { AcpCommandInfo } from "./useComposerSessionMeta.js"

interface AgentMention {
  kind: "agent"
  id: string
  providerId: string
  label: string
  avatar?: AgentAvatarModel
  permissionPolicy: PermissionPolicy
  model?: string
}

interface EngineMention {
  kind: "engine"
  id: string
  providerId: string
  label: string
}

interface FileMention {
  kind: "file"
  id: string
  label: string
  name: string
}

export type MentionCandidate = AgentMention | EngineMention | FileMention

const engineAliases: Record<string, string> = {
  "claude-code": "cc",
  antigravity: "agy",
}

// Allow adjacent CJK text and punctuation, keeping email addresses intact.
const mentionPattern = /(?<![\w@])@([\p{L}\p{N}\p{M}_./ -]*)$/u

export function mentionSection(candidate: MentionCandidate) {
  if (candidate.kind === "file") return "files"
  if (candidate.kind === "engine") return "mentionEngines"
  return "mentionRoles"
}

export interface SlashCandidate extends AcpCommandInfo {
  source: SlashSource | "workbench"
  group: string
}

interface McpServer {
  id: string
  command: string
  workspaceId?: string
}

export function useComposerAutocomplete({
  activeAgents,
  threadId,
  workspaceId,
  availableCommands,
}: {
  activeAgents: readonly AgentProfile[]
  threadId: string
  workspaceId: string
  availableCommands?: AcpCommandInfo[]
}) {
  const { client, t, stores, ui } = useApp()
  const generation = client.endpointGeneration
  const [dismissed, setDismissed] = useState(false)
  const [before, setPrefix] = useState("")
  function setBefore(text: string) {
    menu.reset()
    setDismissed(false)
    setPrefix(text)
  }
  const slashCommands = useUiSlots(ui, "slashCommand")
  const clientCommands = useMemo(() => {
    const commands = new Map<string, (typeof slashCommands)[number]>()
    for (const command of slashCommands) {
      const name = command.name.replace(/^\//, "")
      if (name && !commands.has(name)) commands.set(name, { ...command, name })
    }
    return commands
  }, [slashCommands])
  const daemon = useStore(stores.daemon)
  const [fileMentions, setFileMentions] = useState<FileMention[]>([])
  const fileReqRef = useRef(0)
  const slashQuery = /(?:^|\s)\/([\w.:/-]*)$/.exec(before)?.[1] ?? null
  const mentionQuery =
    slashQuery === null ? (mentionPattern.exec(before)?.[1] ?? null) : null
  const presets = useEnginePresets(true, mentionQuery !== null && !dismissed)

  useEffect(() => {
    if (mentionQuery === null || dismissed) {
      setFileMentions([])
      return
    }
    setFileMentions([])
    let cancelled = false
    const reqId = fileReqRef.current + 1
    fileReqRef.current = reqId
    const timer = setTimeout(() => {
      if (generation !== client.endpointGeneration) return
      void client
        .call<Array<{ path: string; name: string }>>("workspace.listFiles", {
          workspaceId,
          threadId: threadId || undefined,
          query: mentionQuery,
          limit: 8,
        })
        .then((res) => {
          if (
            cancelled ||
            generation !== client.endpointGeneration ||
            fileReqRef.current !== reqId
          ) {
            return
          }
          if (Array.isArray(res)) {
            setFileMentions(
              res
                .filter(
                  (item): item is { path: string; name: string } =>
                    item !== null &&
                    typeof item === "object" &&
                    typeof item.path === "string" &&
                    typeof item.name === "string",
                )
                .map((item) => ({
                  kind: "file" as const,
                  id: item.path,
                  label: item.path,
                  name: item.name,
                })),
            )
          } else {
            setFileMentions([])
          }
        })
        .catch(() => {
          if (!cancelled && fileReqRef.current === reqId) {
            setFileMentions([])
          }
        })
    }, 150)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [client, dismissed, generation, mentionQuery, threadId, workspaceId])

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (mentionQuery === null || dismissed) {
      return []
    }
    const needle = mentionQuery.toLowerCase()
    function matches(...fields: (string | undefined)[]) {
      return fields.some((field) => field?.toLowerCase().includes(needle))
    }
    const roles: AgentMention[] = []
    for (const agent of activeAgents) {
      if (agent.kind === "engine") continue
      if (!matches(agent.name, agent.providerId, agent.description)) continue
      roles.push({
        kind: "agent",
        id: agent.id,
        providerId: agent.providerId,
        label: agent.name,
        avatar: agent.avatar,
        permissionPolicy: agent.permissionPolicy,
        model: agent.defaultModel,
      })
    }
    const engines: EngineMention[] = []
    for (const preset of presets) {
      const id = preset.id
      const label = engineLabel(preset)
      if (matches(label, id) || engineAliases[id] === needle)
        engines.push({ kind: "engine", id, providerId: id, label })
    }
    return [...engines, ...roles, ...fileMentions]
  }, [activeAgents, dismissed, fileMentions, mentionQuery, presets])

  const [pluginCommands, setPluginCommands] = useState<AcpCommandInfo[]>([])
  const commandRequest = useRef<Promise<AcpCommandInfo[]> | null>(null)
  const endpoint = daemon.endpoint?.url
  // biome-ignore lint/correctness/useExhaustiveDependencies: switchDaemon reuses the client
  useEffect(() => {
    async function loadCommands() {
      try {
        const commands = await client.call<AcpCommandInfo[]>("commands.list")
        return Array.isArray(commands) ? commands : []
      } catch (error) {
        // Older daemons have no plugin commands. Other failures leave routing
        // unknown, so a slash submission must not fall through to the agent.
        if (error instanceof RpcCallError && error.code === -32601) return []
        throw error
      }
    }
    setPluginCommands([])
    if (daemon.state !== "online" && daemon.state !== "idle") return
    const request = loadCommands()
    commandRequest.current = request
    void request
      .then((commands) => {
        if (
          generation === client.endpointGeneration &&
          commandRequest.current === request
        )
          setPluginCommands(commands)
      })
      .catch(() => {})
    return () => {
      commandRequest.current = null
    }
  }, [client, endpoint, generation, daemon.state])

  const [installedSkills, setInstalledSkills] = useState<AcpCommandInfo[]>([])
  const [mcpServers, setMcpServers] = useState<McpServer[]>([])
  useEffect(() => {
    let active = true
    setInstalledSkills([])
    setMcpServers([])
    async function loadSkills() {
      const skills = await client.skillsList(workspaceId)
      if (
        active &&
        generation === client.endpointGeneration &&
        Array.isArray(skills)
      )
        setInstalledSkills(skills)
    }
    async function loadServers() {
      const servers = await client.call<McpServer[]>("mcp.list")
      if (
        active &&
        generation === client.endpointGeneration &&
        Array.isArray(servers)
      )
        setMcpServers(
          servers.filter(
            (server) =>
              !server.workspaceId || server.workspaceId === workspaceId,
          ),
        )
    }
    void loadSkills().catch(() => {})
    void loadServers().catch(() => {})
    return () => {
      active = false
    }
  }, [client, generation, workspaceId])

  const catalog = useMemo<SlashCandidate[]>(() => {
    const candidates: SlashCandidate[] = []
    function add(
      source: SlashCandidate["source"],
      group: string,
      commands: AcpCommandInfo[],
    ) {
      for (const { name: rawName, description, inputHint } of commands) {
        const name = source === "agent" ? rawName.replace(/^\//, "") : rawName
        candidates.push({ source, group, name, description, inputHint })
      }
    }
    add("plugin", t.skills.commandsGroupLabel, [
      ...clientCommands.values(),
      ...pluginCommands.filter(({ name }) => !clientCommands.has(name)),
    ])
    add("agent", t.slashGroupAgent, availableCommands ?? [])
    add("skill", t.skills.groupLabel, installedSkills)
    add(
      "mcp",
      t.slashGroupMcp,
      mcpServers.map((server) => ({
        name: `mcp:${server.id}`,
        description: server.command,
      })),
    )
    add("workbench", t.slashGroupWorkbench, [
      { name: "clear", description: t.slashCmdClearDesc },
    ])
    return candidates
  }, [
    pluginCommands,
    clientCommands,
    availableCommands,
    installedSkills,
    mcpServers,
    t,
  ])

  // Share discovery with the stream, including manually typed commands.
  useEffect(() => {
    const sources = new Map<string, SlashSource>()
    for (const { name, source } of catalog) {
      const key = name.toLowerCase()
      if (source !== "workbench" && !sources.has(key)) sources.set(key, source)
    }
    stores.slashCatalogs.set((prev) => new Map(prev).set(threadId, sources))
    return () =>
      stores.slashCatalogs.set((prev) => {
        if (prev.get(threadId) !== sources) return prev
        const next = new Map(prev)
        next.delete(threadId)
        return next
      })
  }, [catalog, stores, threadId])

  const slashCandidates = useMemo(() => {
    if (slashQuery === null || dismissed) return []
    const needle = slashQuery.toLowerCase()
    const leading =
      before.trimStart().startsWith("/") && !/\s/.test(before.trimStart())
    return catalog.filter(
      ({ source, name, description }) =>
        (source !== "plugin" || leading) &&
        (name.toLowerCase().includes(needle) ||
          description?.toLowerCase().includes(needle)),
    )
  }, [before, catalog, dismissed, slashQuery])

  const menu = useComposerMenuState(
    mentionCandidates.length ? mentionCandidates : slashCandidates,
  )

  function handleCompletionKey(
    event: KeyboardEvent,
    applyMention: (entry: MentionCandidate) => void,
    applySlash: (entry: SlashCandidate) => void,
  ) {
    const count = mentionCandidates.length || slashCandidates.length
    if (!count) return false
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
        menu.move(event.key === "ArrowDown" ? 1 : -1)
        break
      case "Escape":
        setDismissed(true)
        break
      case "Enter":
      case "Tab": {
        const selected = menu.index
        if (mentionCandidates.length) applyMention(mentionCandidates[selected])
        else applySlash(slashCandidates[selected])
        break
      }
      default:
        return false
    }
    event.preventDefault()
    return true
  }
  return {
    clientCommands,
    endpoint,
    commandRequest,
    mentionCandidates,
    slashCandidates,
    menu,
    setBefore,
    handleCompletionKey,
  }
}
