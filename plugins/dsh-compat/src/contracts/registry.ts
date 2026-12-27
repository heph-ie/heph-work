import {
  BASELINE_PROFILE,
  COMPATIBILITY_PROFILE,
  UPSTREAM_DSH_REVISION,
} from "./profiles.js"
import type {
  ContractDescriptor,
  ContractKind,
  ContractSide,
  ContractStatus,
  VerifiedPluginEvidence,
} from "./types.js"

function contract(
  side: ContractSide,
  kind: ContractKind,
  id: string,
  status: ContractStatus,
  options: Pick<ContractDescriptor, "aliases" | "notes" | "readonly"> = {},
): ContractDescriptor {
  return {
    side,
    kind,
    id,
    status,
    ...options,
    profile: BASELINE_PROFILE,
    upstreamRevision: UPSTREAM_DSH_REVISION,
    testId: `${side}.${kind}.${id}`,
  }
}
function client(
  id: string,
  suffix: string,
  status: ContractStatus,
  notes?: string,
  aliases: string[] = [],
) {
  return contract("client", "service", id, status, {
    aliases: [`@deepseek-ai/dsh-${suffix}`, ...aliases],
    notes,
  })
}

export const CONTRACT_REGISTRY: readonly ContractDescriptor[] = [
  client("sessions", "api-session-controller", "supported"),
  client(
    "workspaces",
    "api-workspace-controller",
    "partial",
    "List only, no archiveSession",
  ),
  client("uiWorkspace", "client-ui-workspace", "partial", "openSession"),
  client("uiConversation", "client-ui-conversation", "supported"),
  client(
    "layout",
    "client-ui-layout",
    "partial",
    "toggleSidebar, panelInfo, selectPanel",
  ),
  client("locale", "client-locale", "supported"),
  client("theme", "client-ui-theme", "partial", "Read only, no setTheme"),
  client("slots", "client-ui-slots", "partial", "Declared slots only"),
  client("remotes", "api-remotes", "unsupported"),
  client("gateway", "api-gateway", "unsupported"),
  client("runtime", "client-runtime", "unsupported"),
  client(
    "connection",
    "client-connection",
    "partial",
    "Daemon state, generation id and same-origin fetch only. No private RPC, sockets or recovery control.",
  ),
  client(
    "renderer",
    "client-ui-renderer",
    "partial",
    "Scoped slot composition only. Application root remains with Workbench.",
    ["uiRenderer"],
  ),
  client(
    "sidebar",
    "client-ui-sidebar",
    "partial",
    "Panel selection, registration and session-local pins.",
  ),
  client(
    "sidebarRight",
    "client-ui-sidebar-right",
    "partial",
    "Tab selection within the adapter. No DockKit or host inspector control.",
  ),
  contract("client", "service", "sidebarRightTabs", "partial", {
    notes: "Scoped right-pane tab definitions.",
  }),
  client(
    "settings",
    "client-ui-settings",
    "partial",
    "Settings section slots and plugin configuration forms.",
    ["configForms"],
  ),
  contract("client", "service", "settingsSchema", "partial", {
    notes: "Plugin settings schema projection only.",
  }),
  client(
    "toolUi",
    "client-ui-tool",
    "partial",
    "Keyed tool.call.toolview contributions.",
  ),
  client(
    "commandUi",
    "client-ui-commands",
    "partial",
    "Slash action registration, decoration, directory and execution. No popup or composer takeover.",
  ),
  contract(
    "client",
    "module",
    "@deepseek-ai/dsh-client-ui-commands",
    "partial",
    { notes: "CommandDirectory only." },
  ),
  contract(
    "client",
    "module",
    "@deepseek-ai/dsh-client-connection",
    "partial",
    { notes: "Browser protocol values only. No transport installation." },
  ),
  ...["react", "react/jsx-runtime", "react-dom", "react-dom/client"].map((id) =>
    contract("client", "module", id, "supported"),
  ),
  ...[
    "@deepseek-ai/cordis",
    "zod",
    "@tanstack/react-virtual",
    "@deepseek-ai/dsh-client-store",
    "@deepseek-ai/dsh-client-ui-slots",
    "@deepseek-ai/dsh-client-ui-primitives",
  ].map((id) => contract("client", "module", id, "partial")),
  ...["api-remotes", "api-gateway", "client-runtime", "client-ui-dockkit"].map(
    (suffix) =>
      contract("client", "module", `@deepseek-ai/dsh-${suffix}`, "unsupported"),
  ),
  ...[
    "settings.section",
    "settings.section.icon",
    "sidebar.panellist",
    "main",
    "shell.overlay",
    "sidebar.right.pane.tab",
    "conversation.chat.commandview",
    "tool.call.toolview",
    "conversation.input.dock",
    "conversation.chat.node",
  ].map((id) => contract("client", "slot", id, "supported")),
  contract("host", "service", "homePaths", "partial", {
    aliases: ["@deepseek-ai/dsh-home-paths"],
    notes:
      "Plugin-local category, cache, display and watch paths under Heph home.",
  }),
  contract("host", "module", "@deepseek-ai/dsh-home-paths", "partial", {
    notes: "Plugin-scoped home helpers. External roots rejected.",
  }),
  ...["webServer", "sessions", "settings"].map((id) =>
    contract("host", "service", id, "partial"),
  ),
  contract("host", "service", "loader", "partial", {
    readonly: true,
    notes: "Read only",
  }),
  ...["commands", "skills", "tools", "mcpManager", "actionCards"].map((id) =>
    contract("host", "service", id, "partial", {
      notes: "Internal shim only. Standard DSH behavior is unverified.",
    }),
  ),
  ...[
    "desktopPnpm",
    "pluginManager",
    "desktopProfiles",
    "hotTree",
    "systemPrompt",
    "llm",
    "dsh-llm",
    "dsh-credentials",
    "compaction",
    "agentLoop",
    "subprocess",
  ].map((id) => contract("host", "service", id, "unsupported")),
]

export function lookupContract(
  side: ContractSide,
  kind: ContractKind,
  token: string,
) {
  return CONTRACT_REGISTRY.find(
    (c) =>
      c.side === side &&
      c.kind === kind &&
      (c.id === token || c.aliases?.includes(token)),
  )
}
function available(side: ContractSide, kind: ContractKind) {
  return CONTRACT_REGISTRY.filter(
    (c) => c.side === side && c.kind === kind && c.status !== "unsupported",
  ).flatMap((c) => [c.id, ...(c.aliases ?? [])])
}
export const supportedClientServiceTokens = () => available("client", "service")
export const supportedHostServiceTokens = () => available("host", "service")
export const supportedClientModuleIds = () => available("client", "module")
export const supportedClientSlotNames = () => available("client", "slot")

export function resolveClientModule(id: string) {
  return (
    lookupContract("client", "module", id) ??
    lookupContract("client", "module", id.replace(/\/client$/, ""))
  )
}

// Golden fixture coverage only. Prompt submission is outside this evidence.
export const VERIFIED_PLUGIN_EVIDENCE: readonly VerifiedPluginEvidence[] = [
  {
    id: "dsh-synapse",
    version: "0.5.13",
    dshProfile: COMPATIBILITY_PROFILE,
    verifiedAt: "2026-12-27",
    operations: ["manifest preflight", "host and client entry resolution"],
  },
]
