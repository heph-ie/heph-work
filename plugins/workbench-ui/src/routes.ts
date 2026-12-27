/**
 * Main-area route state, deliberately defined in a React-free module so
 * both the React shell and framework-agnostic client plugins
 * can share it without pulling a renderer into their graph.
 */
export type MainRoute =
  | { kind: "start"; workspaceId?: string }
  | { kind: "dm"; channelId: string; threadId?: string }
  | { kind: "channel"; channelId: string; threadId: string }
  | { kind: "needs-you" }
  | { kind: "tasks" }
  | { kind: "agents" }
  | { kind: "settings-preferences" }
  | { kind: "settings-workspaces" }
  | { kind: "settings-permissions" }
  | { kind: "sidebar-item"; itemId: string }
  | { kind: "settings-plugin-panel"; panelId: string }
  | {
      kind: "settings-plugins"
      initialTab?: "discover"
      restart?: import("./plugin-restart.js").PluginRestartContext
    }
  | { kind: "settings-mcp" }
  | { kind: "settings-daemon" }
  | { kind: "settings-chat" }
  | { kind: "settings-notifications" }
  | { kind: "settings-acp-agents" }
  | { kind: "settings-roles" }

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
      kind: "terminal"
      threadId: string
      cwd: string
      title: string
      workspaceId?: string
      channelId?: string
      worktreePath?: string
    }
  | {
      kind: "activity"
      threadId: string
      title: string
      workspaceId?: string
      channelId?: string
      worktreePath?: string
    }
  | {
      kind: "team"
      workspaceId: string
      channelId?: string
      threadId?: string
      worktreePath?: string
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
