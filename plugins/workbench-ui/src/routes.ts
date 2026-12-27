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
  | { kind: "settings-acp-agents" }

export interface TerminalTabSession {
  id: string
  threadId: string
  cwd: string
  title: string
}

export interface BottomTerminalState {
  open: boolean
  tabs: TerminalTabSession[]
  activeTabId: string | null
  workspaceId?: string
  channelId?: string
}

export type InspectorState =
  | {
      kind: "diff"
      worktreePath: string
      title: string
      threadId?: string
      workspaceId?: string
      channelId?: string
    }
  | {
      kind: "files"
      title?: string
      workspaceId: string
      channelId?: string
      threadId?: string
      worktreePath?: string
      filePath?: string
      line?: number
    }
  | {
      kind: "subagent"
      taskId: string
      childThreadId: string
      parentThreadId: string
      title: string
      workspaceId?: string
      channelId?: string
      worktreePath?: string
    }
  | null
