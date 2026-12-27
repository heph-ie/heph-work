import {
  CONTRACT_REGISTRY,
  supportedClientModuleIds,
  supportedClientServiceTokens,
  supportedClientSlotNames,
  supportedHostServiceTokens,
} from "../contracts/registry.js"

const legacy14 = [
  "ChevronDownOutline",
  "ChevronLeftOutline",
  "ChevronRightOutline",
  "ChevronUpOutline",
  "CordisPluginOutline",
  "LinkOutline",
  "QuestionOutline",
  "RefreshOutline",
]
const legacy16 = [
  "CheckOutline",
  "CloseOutline",
  "CodeOutline",
  "CopyOutline",
  "DownloadOutline",
  "FolderOpen",
  "FullscreenOutline",
  "LoadingOutline",
  "SearchOutline",
  "Sparkle",
  "WarningOutline",
]

function aliases(names: string[], size: number) {
  return names.flatMap((name) => [`Icon${name}Regular`, `Icon${name}${size}`])
}

export const DSH_CAPABILITY_CATALOG = {
  version: 1,
  clientModules: supportedClientModuleIds(),
  unsupportedClientModules: CONTRACT_REGISTRY.filter(
    (c) =>
      c.side === "client" && c.kind === "module" && c.status === "unsupported",
  ).map((c) => c.id),
  clientSlots: supportedClientSlotNames(),
  clientServices: supportedClientServiceTokens(),
  hostServices: supportedHostServiceTokens(),
  readonlyHostServices: CONTRACT_REGISTRY.filter(
    (c) => c.side === "host" && c.kind === "service" && c.readonly,
  ).map((c) => c.id),
  unsupportedHostServices: CONTRACT_REGISTRY.filter(
    (c) =>
      c.side === "host" && c.kind === "service" && c.status === "unsupported",
  ).map((c) => c.id),
  primitives: [
    "Menu",
    "DisclosureRow",
    "Tooltip",
    "Toast",
    "Button",
    "Input",
    "Pill",
    "StateDot",
    "Modal",
    // Optional exports
    "Tag",
    "Switch",
    "Checkbox",
    "MenuItemButton",
  ],
  icons: [...aliases(legacy14, 14), ...aliases(legacy16, 16)],
  cssTokens: [
    ...[
      "bg-base",
      "bg-layer-1",
      "bg-layer-2",
      "bg-layer-3",
      "bg-module-platform",
      "bg-overlay",
      "border-l1",
      "border-l2",
      "border-l3",
      "border-l4",
      "brand-primary",
      "button-primary-fill",
      "interactive-bg-hover",
      "link",
      "label-primary",
      "label-primary-foreground",
      "label-secondary",
      "label-tertiary",
      "label-dimmed",
      "settings-card-fill",
      "settings-card-stroke",
      "state-business-primary",
      "state-error-primary",
      "state-success-primary",
      "state-success-tertiary",
      "state-warn-primary",
      "state-warn-tertiary",
    ].map((name) => `--dsw-alias-${name}`),
    "--dsw-radius-sm",
    "--dsw-radius-md",
    "--dsw-radius-lg",
    "--dsw-radius-xl",
    "--dsw-shadow-lv1",
  ],
} as const

export const DEFAULT_DSH_CATALOG_SOURCES = [
  {
    id: "awesome-dsh-plugin",
    name: "DSH Community Plugins",
    url: "https://awesome-dsh-plugin.com/plugins.json",
    bundled: true,
  },
]
