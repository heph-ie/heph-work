/// <reference lib="dom" />

import type { UiService } from "@core/workbench-ui"
import type { ConversationStores } from "../suites/conversation/index.js"
import type { DaemonStatus } from "../suites/foundation/connection.js"
import type {
  Listenable,
  SessionRegistryConfig,
} from "../suites/sessions/index.js"
import type { RuntimeNav, RuntimeShellLayout } from "../suites/shell/index.js"
import type {
  RuntimeNav as WorkspaceNav,
  WorkspaceStores,
} from "../suites/workspace/index.js"

import type { FrontendRuntime } from "./module-registry.js"

export type { Listenable }

export interface RuntimeContext {
  provide(name: string, value: unknown): void
  plugin(component: unknown, config?: unknown): unknown
  effect(setup: () => () => void, key?: string): void
  ui?: Pick<UiService, "register">
  extend?(meta: object): { ui: Pick<UiService, "register"> }
}

export interface ClientRuntimePluginSpec {
  id: string
  /** Daemon-relative URL of the plugin's browser module script. */
  scriptUrl: string
  immediately?: boolean
}

export interface ClientRuntimeConfig {
  client: SessionRegistryConfig["client"]
  stores: SessionRegistryConfig["stores"] &
    ConversationStores &
    WorkspaceStores & { daemon?: Listenable<DaemonStatus> }
  nav?: RuntimeNav & WorkspaceNav & SessionRegistryConfig["nav"]
  shellLayout?: RuntimeShellLayout
  frontendRuntime?: FrontendRuntime
  reportPluginError?: (id: string, error: unknown) => void
  resourceUrl?: (url: string) => string
  localeStore?: Listenable<string>
  themeStore?: Listenable<string>
  plugins: ClientRuntimePluginSpec[]
}
