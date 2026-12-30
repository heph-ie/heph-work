import type { ProviderSubagent } from "@heph/protocol"

/**
 * Main-area route state, deliberately defined in a React-free module so
 * both the React shell and framework-agnostic client plugins
 * can share it without pulling a renderer into their graph.
 */
export type MainRoute =
  | { kind: "start"; workspaceId?: string }
  | { kind: "channel"; channelId: string; threadId: string }
  | { kind: "needs-you" }
  | { kind: "settings-preferences" }
  | { kind: "settings-workspaces" }
  | { kind: "sidebar-item"; itemId: string }
  | { kind: "settings-plugin-panel"; panelId: string }
  | {
      kind: "settings-plugins"
      initialTab?: "discover" | "mcp"
      restart?: import("./plugin-restart.js").PluginRestartContext
    }
  | { kind: "settings-daemon" }
  | { kind: "settings-agents" }
  | { kind: "settings-acp-agents" }

export type SubagentInspector = {
  kind: "subagent"
  parentThreadId: string
  title: string
  workspaceId?: string
  channelId?: string
} & (
  | {
      origin?: "heph"
      taskId: string
      childThreadId: string
      worktreePath?: string
    }
  | { origin: "list" }
  | { origin: "provider"; provider: ProviderSubagent }
)

export type InspectorState = { kind: "overview" } | SubagentInspector | null
