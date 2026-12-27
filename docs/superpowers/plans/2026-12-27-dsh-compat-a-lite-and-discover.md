# Plan A-Lite (DSH Compat Translation Layer) & Native Discover Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver the complete Plan A-Lite DSH compatibility layer (React 19 singleton sharing, 10 UI Slots, 13 `@heph/ui`-backed primitives, 19 semantic icons / 38 aliases, 32 `--dsw-*` tokens, 9 Host contracts, ESM clean-room peers, and both Synapse P1 fixes) alongside Heph Work's native Discover plugin store in one cohesive multi-wave rollout.

**Architecture:** All DSH-specific logic (module registry, slot/primitive/token translation, Host shims, ESM peer hooks, default DSH community catalog source, compatibility rules) stays 100% isolated inside `plugins/dsh-compat`. `packages/kernel`, `packages/daemon`, and `plugins/workbench-ui` add only generic, DSH-agnostic extension seams (`ctx.commands`, `PluginAdapter` catalog/inspect/hook extensions, Discover RPCs, `frontendRuntime`, `ctx.ui` enhancements, and native Discover UI).

**Tech Stack:** TypeScript (strict, ESM `NodeNext`), pnpm monorepo, Node `>= 22.19.0` (`node:sqlite`, `node:module` `register()`), Cordis 4, React 19.3, Vite 8, Tailwind CSS v4, `@heph/ui`, `lucide-react`, Vitest, Playwright, Biome.

**Spec:** [2026-12-27-dsh-compat-a-lite-and-discover-design.md](file:///Users/terenceliu/Downloads/development/codeg/docs/superpowers/specs/2026-12-27-dsh-compat-a-lite-and-discover-design.md)

## Global Constraints

- **Red Line #1 (DSH Isolation):** `packages/*` and `@core/acp-runtime`, `@core/worktree`, `@core/channel-bus`, `@core/workbench-ui` MUST have ZERO imports, dependencies, or comments referencing `@core/dsh-compat`, `dsh`, or `@deepseek-ai/*` (`pnpm check:boundaries` 0 violations).
- **UI System Discipline:** Use `@heph/ui` primitives (`pnpm check:ui` must stay `rawSelect: 0`, `modalBackdrop: 0`), 90% black/white/gray + 18 Morandi palette, `zh-CN` / `en` bilingual, CJK IME guards on all text inputs (`isComposing || keyCode === 229 || key === "Process"`).
- **Event Sourcing & Security:** Zero external I/O inside SQLite transactions; `npm install` defaults to `--ignore-scripts`; plugin `tools` & `actionCards` must never bypass `readonly`, Worktree write isolation, or human `DecisionGate`.
- **Browser Runtime Purity (Guardrail G1):** `plugins/dsh-compat/dist/client-runtime.js` must be a single browser-loadable ESM bundle with ZERO bare import specifiers and ZERO duplicated React runtime (must use Workbench's React 19 singleton passed via `frontendRuntime`).
- **Code Style:** Biome (2-space indent, no semicolons, 80-char line width), strict TypeScript (`noUnusedLocals`, `noUnusedParameters`).
- **Legacy Isolation:** Never touch `/Users/terenceliu/.heph-work`, `Heph Work Legacy.app`, or `codeg.app`.

## Review Focus

1. **Duplicate React / Hook Crash:** A compiled DSH client bundle calling `require("react")` and rendering Hooks + `createPortal` inside a Heph Work slot must share the exact same React dispatcher as `workbench-ui` (`frontendRuntime.react === React`), even under React 19 StrictMode double-invoke.
2. **Broken / Unbuilt / Unsupported Plugin Containment:** A plugin requesting `ui-dockkit`, `require.async`, missing `main` build output, or unsupported Host service must fail cleanly with a readable error in Settings → Plugins (never false-green `active`, never crashing sibling plugins or the shell).
3. **Remote Daemon Bearer Auth & Offline Discover:** Loading external plugin scripts via `resourceUrl()` must carry remote daemon origin + Bearer token; Discover must work gracefully offline from disk cache and fall back cleanly when npm/GitHub manifest fetch times out.
4. **Streaming Aggregation & Fork Alignment:** Aggregating contiguous `text_delta` / `thinking` chunks in `host/sessions-shim.ts` must keep `inheritedCut()` and `fork(atSeq)` aligned with SQLite turn boundaries, and auto-rebuild legacy un-aggregated `session.jsonl.zstd` logs on startup backfill without losing history.
5. **macOS `54px` Chrome & Style Cleanup:** Entering `shared-compact` overlay mode must hide conversation-only toolbar controls while keeping traffic lights + host sidebar toggle + Settings gear clickable at `54px` clearance, and unloading a DSH plugin must remove every `<style data-plugin>` tag and Portal container it created.

---

## Wave 1: Generic Kernel/Daemon/UI Seams + Synapse P1 & Peer Hook Foundation (Parallel)

### Task 1: Generic `ctx.commands`, `PluginAdapter` Extensions & Discover Backend (`packages/kernel`, `packages/daemon`)

**Files:**
- Modify: `packages/kernel/src/seams.ts`
- Modify: `packages/kernel/src/context.ts`
- Modify: `packages/kernel/src/index.ts`
- Modify: `packages/kernel/src/plugin-manager.ts`
- Modify: `packages/kernel/src/kernel.test.ts`
- Create: `packages/daemon/src/discover.ts`
- Modify: `packages/daemon/src/plugin-resolver.ts`
- Modify: `packages/daemon/src/cli.ts`
- Modify: `packages/daemon/src/server.ts`
- Modify: `packages/daemon/src/daemon.test.ts`

**Interfaces:**
- Produces in `@heph/kernel`:
  - `CommandSpec`, `CommandExecutionResult`, `CommandRegistryService` mounted as `ctx.commands` on `HostContext` (reversible `ctx.effect`, `register(spec)`, `list()`, `execute(name, input)`).
  - `PluginManager.install()` uses `npm install --ignore-scripts --prefix <target> --no-audit --no-fund <pkg>`.
- Produces in `@heph/daemon`:
  - Extended `PluginAdapter`: optional `defaultCatalogSources?: () => CatalogSourceSpec[]`, `inspectCatalogEntry?: (entry: RawCatalogEntry) => PluginCompatibilityAssessment | undefined`, `inspectManifest?: (manifest: Record<string, unknown>, context?: { dir?: string }) => PluginCompatibilityAssessment | undefined`, `registerRuntimeHooks?: () => void`.
  - RPC methods: `commands.list`, `commands.execute`, `plugin.discover`, `plugin.inspectRemote`, `plugin.sources.list`, `plugin.sources.add`, `plugin.sources.remove`.
  - `cli.ts` invokes `adapter.registerRuntimeHooks?.()` for discovered adapters before resolving/loading adopted plugins.

- [ ] **Step 1: Write failing kernel tests** in `packages/kernel/src/kernel.test.ts` covering `ctx.commands.register/list/execute`, fiber disposal cleanup, duplicate command error, and `PluginManager` passing `--ignore-scripts` to `npm install`.
- [ ] **Step 2: Implement `CommandRegistryService` (`ctx.commands`)** in `packages/kernel/src/seams.ts`, wire on `HostContext` in `context.ts`, export in `index.ts`, and add `--ignore-scripts` in `plugin-manager.ts`.
- [ ] **Step 3: Write failing daemon tests** in `packages/daemon/src/daemon.test.ts` covering `commands.list`/`commands.execute` RPCs, `plugin.sources.{list,add,remove}`, `plugin.discover` (local HTTP mock catalog + disk cache + offline fallback + adapter `defaultCatalogSources`/`inspectCatalogEntry`), `plugin.inspectRemote` (mock npm/GitHub manifest fetch + cache + adapter `inspectManifest`), and `adapter.registerRuntimeHooks()` invocation.
- [ ] **Step 4: Implement `packages/daemon/src/discover.ts` and wire RPCs** in `plugin-resolver.ts`, `cli.ts`, and `server.ts`. Ensure ZERO DSH references anywhere in `packages/*`.
- [ ] **Step 5: Run verification**: `pnpm --filter @heph/kernel test && pnpm --filter @heph/daemon test && pnpm check:boundaries`.

---

### Task 2: Workbench Generic `frontendRuntime`, `ctx.ui` Enhancements, `/` Commands & Native Discover UI (`plugins/workbench-ui`)

**Files:**
- Modify: `plugins/workbench-ui/src/nav.ts`
- Modify: `plugins/workbench-ui/src/client-kernel.ts`
- Modify: `plugins/workbench-ui/src/routes.ts`
- Modify: `plugins/workbench-ui/src/stores.ts`
- Modify: `plugins/workbench-ui/src/main.tsx`
- Modify: `plugins/workbench-ui/src/app-context.tsx`
- Modify: `plugins/workbench-ui/src/views/WorkbenchShell.tsx`
- Modify: `plugins/workbench-ui/src/components/Sidebar.tsx`
- Modify: `plugins/workbench-ui/src/components/SheetHeader.tsx`
- Modify: `plugins/workbench-ui/src/components/RightEdgeChrome.tsx`
- Modify: `plugins/workbench-ui/src/components/ChatComposer.tsx`
- Modify: `plugins/workbench-ui/src/components/TurnStream.tsx`
- Modify: `plugins/workbench-ui/src/views/SettingsPluginsView.tsx`
- Create: `plugins/workbench-ui/src/views/SettingsDiscoverTab.tsx`
- Modify: `plugins/workbench-ui/src/i18n/en.ts`
- Modify: `plugins/workbench-ui/src/i18n/zh-CN.ts`
- Modify: `plugins/workbench-ui/src/client-plugin-load.test.ts`
- Create: `plugins/workbench-ui/src/views/discover-and-commands.test.tsx`

**Interfaces:**
- Consumes from Task 1: `commands.list`, `commands.execute`, `plugin.discover`, `plugin.inspectRemote`, `plugin.sources.{list,add,remove}`.
- Produces for client plugins via `loadClientPlugins()` config:
  - `frontendRuntime: { react, jsxRuntime, reactDOM, reactDOMClient, ui }`
  - `localeStore: Store<"zh-CN" | "en">`, `themeStore: Store<"light" | "dark">`, `resourceUrl: (url: string) => string`
  - `shellLayout.chromeMode: Store<"default" | "shared-compact">`, `shellLayout.setChromeMode(mode)`
  - `ctx.ui` slots: `overlay` (`OverlaySpec`), `settingsPanel` (with `iconMount`, `getLabel`, rendered as independent Settings nav items), `sidebarItem` (with `iconMount`, `getLabel`, `mainViewId`, `onSelect`), `inspectorTab` (with `iconMount`, `getLabel`), `composerAction` (rendered in `ChatComposer`), `messageRenderer` (supports `match: { kind: "command" | "tool" | "artifact", name: string } | { agentId: string }`).

- [ ] **Step 1: Clean legacy DSH comments** in `client-kernel.ts` (lines 78, 167–168) and `routes.ts` (line 3) so `plugins/workbench-ui` has zero literal DSH references.
- [ ] **Step 2: Write failing tests** in `client-plugin-load.test.ts` and `discover-and-commands.test.tsx` covering `frontendRuntime` React singleton identity, `overlay` + `shared-compact` chrome hiding conversation toolbar while keeping traffic-light/sidebar/settings chrome, Settings sidebar plugin section rendering, `ChatComposer` `/` plugin command execution + `MessageRendererSpec` command card rendering, and `SettingsDiscoverTab` (search + IME guard, "Only compatible" filter, on-demand `plugin.inspectRemote`, source manager dialog, one-click install + restart banner).
- [ ] **Step 3: Implement `frontendRuntime`, `localeStore`, `themeStore`, `chromeMode`, and `ctx.ui` enhancements** across `nav.ts`, `client-kernel.ts`, `stores.ts`, `main.tsx`, `app-context.tsx`, `WorkbenchShell.tsx`, `Sidebar.tsx`, `SheetHeader.tsx`, `RightEdgeChrome.tsx`, `ChatComposer.tsx`, and `TurnStream.tsx`.
- [ ] **Step 4: Implement `SettingsDiscoverTab.tsx`** using `@heph/ui` primitives (`SurfaceCard`, `StatusBadge`, `Dialog`, `Input`, `Switch`, `Button`, `EmptyState`) and wire into `SettingsPluginsView.tsx` (`[ Installed | Discover | MCP | CLIs ]`) with full `en` + `zh-CN` copy.
- [ ] **Step 5: Run verification**: `pnpm --filter @core/workbench-ui test && pnpm check:boundaries && pnpm check:ui`.

---

### Task 3: DSH Capabilities Catalog, Assistant Streaming Aggregation (Synapse P1 #1) & ESM Clean-Room Peer Hook (`plugins/dsh-compat`)

**Files:**
- Create: `plugins/dsh-compat/src/capabilities/catalog.ts`
- Create: `plugins/dsh-compat/src/capabilities/inspect.ts`
- Create: `plugins/dsh-compat/src/capabilities/compatibility.ts`
- Create: `plugins/dsh-compat/src/host/esm-peer-hook.ts`
- Create: `plugins/dsh-compat/src/host/esm-peer-loader.ts`
- Create: `plugins/dsh-compat/src/host/peers/cordis.ts`
- Create: `plugins/dsh-compat/src/host/peers/schemastery.ts`
- Create: `plugins/dsh-compat/src/host/peers/dsh-settings.ts`
- Modify: `plugins/dsh-compat/src/host-sessions-shim.ts`
- Modify: `plugins/dsh-compat/src/compat-shims.test.ts`

**Interfaces:**
- Produces:
  - `DSH_CAPABILITY_CATALOG` (11 Module IDs, 10 Slots, 13 Primitives, 19 Icons / 38 aliases, 32 `--dsw-*` tokens, 9 Host services), `VERIFIED_DSH_PLUGINS` (concise verified table starting with `dsh-synapse`).
  - `inspectDshManifest(manifest, context?)` & `inspectDshCatalogEntry(entry)` returning `PluginCompatibilityAssessment`.
  - `registerDshEsmPeerHook(allowedRoots)` using `node:module` `register()` to resolve `@deepseek-ai/cordis`, `@deepseek-ai/schemastery`, `@deepseek-ai/dsh-settings` inside adopted DSH plugin roots to clean-room local shims (zero npm dependency on `@deepseek-ai/*`).
  - `aggregateTurnEvents(events)` in `host-sessions-shim.ts` merging contiguous `text_delta` (and contiguous `thinking`) per turn until `tool_call` / `tool_result` / `turn.completed` / `turn.failed` / next message, writing `hephLogVersion: 2` header and rebuilding legacy un-aggregated `session.jsonl.zstd` files on startup backfill while preserving `inheritedCut()` and `fork(atSeq)` alignment.

- [ ] **Step 1: Write failing unit tests** in `plugins/dsh-compat/src/compat-shims.test.ts` for:
  - `host-sessions-shim.ts` aggregating a Markdown link split across 5 `text_delta` chunks into 1 `ASSISTANT_MESSAGE`, preserving `tool_call`/`tool_result` boundaries, aligning `fork(atSeq)`, and rebuilding a legacy un-versioned `session.jsonl.zstd` file on startup;
  - `capabilities/` rejecting `ui-dockkit`, missing declared `main`, and unsupported services while accepting `dsh-synapse`, client-only DSH plugins, and `dshmarket`-shaped client injects (while flagging unsupported write-loader host actions);
  - `esm-peer-hook` resolving `@deepseek-ai/schemastery` & `@deepseek-ai/dsh-settings` from an external plugin dir outside workspace `node_modules`.
- [ ] **Step 2: Implement `capabilities/`** (`catalog.ts`, `inspect.ts`, `compatibility.ts`).
- [ ] **Step 3: Implement `host/esm-peer-hook.ts`, `host/esm-peer-loader.ts`, and clean-room `host/peers/*`**.
- [ ] **Step 4: Implement streaming delta aggregation & v2 log rebuild** in `host-sessions-shim.ts`.
- [ ] **Step 5: Run verification**: `pnpm --filter @core/dsh-compat test && pnpm --filter @core/dsh-compat typecheck`.

---

## Wave 2: Modular `@core/dsh-compat` Client Translation & Full Host Contracts (Parallel)

### Task 4: `@core/dsh-compat` Client Translation Runtime (`plugins/dsh-compat/src/client/` + Bundle Build)

**Files:**
- Create: `plugins/dsh-compat/src/client/index.ts`
- Create: `plugins/dsh-compat/src/client/module-loader.ts`
- Create: `plugins/dsh-compat/src/client/module-registry.ts`
- Create: `plugins/dsh-compat/src/client/locale.ts`
- Create: `plugins/dsh-compat/src/client/theme.ts`
- Create: `plugins/dsh-compat/src/client/slots.ts`
- Create: `plugins/dsh-compat/src/client/primitives.tsx`
- Create: `plugins/dsh-compat/src/client/icons.tsx`
- Create: `plugins/dsh-compat/src/client/tokens.css`
- Create: `plugins/dsh-compat/src/client/sessions-bridge.ts`
- Create: `plugins/dsh-compat/vite.client.config.ts`
- Modify: `plugins/dsh-compat/package.json` (build script outputs `dist/client-runtime.js` via Vite lib mode with zero bare imports)
- Modify: `plugins/dsh-compat/src/client-runtime.ts` (re-export or delegate cleanly so existing imports don't break)
- Create: `plugins/dsh-compat/src/client-translation.test.tsx`

**Interfaces:**
- Consumes from Task 2: `config.frontendRuntime`, `config.localeStore`, `config.themeStore`, `config.resourceUrl`, `config.nav`, `config.shellLayout` (including `setChromeMode`), `ctx.ui`.
- Consumes from Task 5: RPCs `dsh.sessions.{list,fork,create}`, `dsh.settings.{get,set}`.
- Produces: compiled single-file browser ESM `plugins/dsh-compat/dist/client-runtime.js` (zero bare import specifiers, verified by test!) supporting `factory(require)`, all 11 baseline Module IDs, `locale`, readonly `theme`, all 10 Slots (`priority`/`order`/`ownerProps`/ErrorBoundary -> `ctx.ui`), 9 required + 4 optional `@heph/ui`-backed primitives + independent Portal Root, 19 semantic icons / 38 aliases + Proxy fallback, 32 `--dsw-*` tokens, `<style data-plugin>` cleanup, and Synapse `shared-compact` chrome mode sync on macOS!

- [ ] **Step 1: Write failing tests** in `plugins/dsh-compat/src/client-translation.test.tsx` verifying:
  - `factory(require)` returns exact `frontendRuntime.react` singleton (Hooks + `createPortal` work cleanly);
  - Unknown module (`@deepseek-ai/dsh-client-ui-dockkit`) throws structured error without crashing sibling plugins;
  - All 10 Slots register/prioritize/dispose cleanly via `ctx.ui` and unmapped slots do NOT fire `slots.inject`;
  - All 9 required + 4 optional primitives and all 38 icon aliases render cleanly (including `Menu` open/select/keyboard, `Modal`, `Toast`, `Tooltip`, `DisclosureRow`, `Input` IME guard, and unknown icon Proxy fallback);
  - `--dsw-*` tokens inject onto `[data-compat-surface]` and Portal root, `theme` has no `setTheme()`, and plugin `<style data-plugin>` tags clean up on dispose;
  - Synapse opening triggers `shellLayout.setChromeMode("shared-compact")` on macOS and restores `"default"` on close, and plugin script URLs route through `config.resourceUrl()`.
- [ ] **Step 2: Implement `src/client/*` modules** (`module-loader.ts`, `module-registry.ts`, `locale.ts`, `theme.ts`, `tokens.css`, `icons.tsx`, `primitives.tsx`, `slots.ts`, `sessions-bridge.ts`, `index.ts`).
- [ ] **Step 3: Configure `vite.client.config.ts` and `package.json` build script** so `pnpm --filter @core/dsh-compat build` produces `dist/client-runtime.js` with zero bare import specifiers (verify with automated regex check in test).
- [ ] **Step 4: Run verification**: `pnpm --filter @core/dsh-compat build && pnpm --filter @core/dsh-compat test`.

---

### Task 5: `@core/dsh-compat` Full 9 Host Contracts, Relaxed Manifest Loader & Adapter Hooks (`plugins/dsh-compat/src/host/`)

**Files:**
- Create: `plugins/dsh-compat/src/host/settings-shim.ts`
- Create: `plugins/dsh-compat/src/host/commands-shim.ts`
- Create: `plugins/dsh-compat/src/host/loader-readonly.ts`
- Create: `plugins/dsh-compat/src/host/skills-shim.ts`
- Create: `plugins/dsh-compat/src/host/tools-shim.ts`
- Create: `plugins/dsh-compat/src/host/mcp-shim.ts`
- Create: `plugins/dsh-compat/src/host/action-cards-shim.ts`
- Modify: `plugins/dsh-compat/src/manifest-loader.ts`
- Modify: `plugins/dsh-compat/src/incompat-check.ts`
- Modify: `plugins/dsh-compat/src/host-plugin.ts`
- Modify: `plugins/dsh-compat/src/index.ts`
- Create: `plugins/dsh-compat/src/host-contracts.test.ts`

**Interfaces:**
- Consumes from Task 1 & Task 3: kernel `ctx.commands`, `ctx.mcp`, `ctx.gates`, `ctx.rpc`, `ctx.http`, `ctx.plugins`, `capabilities/*`, `esm-peer-hook`.
- Produces on `@core/dsh-compat` package exports (consumed by `packages/daemon`'s `discoverPluginAdapters`):
  - `canAdoptPlugin(pluginDir)` (recognizes any `dsh` package including client-only / patch-less)
  - `defaultCatalogSources()` (returns `awesome-dsh-plugin` community catalog source)
  - `inspectCatalogEntry(entry)` & `inspectManifest(manifest, context)`
  - `registerRuntimeHooks()` (activates `esm-peer-hook`)
- Produces on Host DSH context: `webServer`, `sessions`, `settings` (+ `dsh.settings.{get,set}` RPCs), `commands`, readonly `loader`, `skills`, `tools`, `mcpManager`, `actionCards`.
- Resolves client script entry dynamically from `package.json` `exports["./client"]` / `dsh.client.entry` (no hardcoded `/client.js`).

- [ ] **Step 1: Write failing tests** in `plugins/dsh-compat/src/host-contracts.test.ts` covering:
  - `settings-shim` file-backed namespaced persistence (`<homeDir>/plugin-settings/<id>.json`) + `dsh.settings.{get,set}` RPCs;
  - `commands-shim` registering onto kernel `ctx.commands` and unwinding on fiber dispose;
  - `loader-readonly` returning running plugin entries while rejecting write/restart attempts;
  - `skills-shim`, `tools-shim` (respecting `readonly` guard), `mcp-shim` (registering onto `ctx.mcp`), and `action-cards-shim` (creating a human-approved `DecisionGate` on `ctx.gates`);
  - `manifest-loader` adopting patch-less and client-only DSH plugins, dynamically resolving `./client/client.js`, and rejecting missing declared `main` files;
  - `defaultCatalogSources` + `inspectCatalogEntry` + `inspectManifest` exports.
- [ ] **Step 2: Implement all 7 new host shims** under `plugins/dsh-compat/src/host/`.
- [ ] **Step 3: Update `manifest-loader.ts`, `incompat-check.ts`, `host-plugin.ts`, and `index.ts`**.
- [ ] **Step 4: Run verification**: `pnpm --filter @core/dsh-compat build && pnpm --filter @core/dsh-compat test && pnpm check:boundaries`.

---

## Wave 3: Full E2E Fixtures, Regression Suite & macOS Packaging

### Task 6: Offline-Deterministic E2E Suite & `dsh-synapse` / `dshmarket` Client Verification (`tests/e2e/`)

**Files:**
- Create: `tests/e2e/fixtures/sample-dsh-react-plugin/` (synthetic DSH plugin compiled/bundled using `factory(require)` covering `settings.section`, `settings.section.icon`, `sidebar.panellist`, `main`, `shell.overlay`, `sidebar.right.pane.tab`, `conversation.chat.commandview`, `Menu`/`Modal`/`Toast`/`Tooltip`, React 19 hooks, `ctx.commands`, `ctx.settings`, `ctx.skills`, `ctx.tools`, `ctx.mcpManager`, `ctx.actionCards`)
- Create: `tests/e2e/dsh-compat-a-lite-and-discover.e2e.test.ts`
- Modify: `tests/e2e/dsh-synapse.e2e.test.ts`

- [ ] **Step 1: Create `tests/e2e/fixtures/sample-dsh-react-plugin/`** exercising real `window.__ModuleLoader__.load({ id, factory: (require) => ... })` with React 19 hooks + `createPortal` + `@deepseek-ai/dsh-client-ui-primitives` + host `commands`/`settings`/`actionCards`.
- [ ] **Step 2: Write `tests/e2e/dsh-compat-a-lite-and-discover.e2e.test.ts`** covering:
  1. Installing & running `sample-dsh-react-plugin` (React 19 singleton hooks without errors, Settings sidebar section + custom icon, Sidebar -> Main view, Overlay, Inspector tab, `Menu`/`Modal`/`Toast`, dark/light theme sync, `/` slash command in `ChatComposer` rendering `commandview` card, `actionCards` surfacing in Needs You / `DecisionGate`);
  2. Native Discover flow against a local mock catalog + manifest HTTP server (search, "Only compatible" filter, on-demand `plugin.inspectRemote` showing missing capabilities, one-click install + daemon restart, unverified broken plugin showing red error + one-click uninstall);
  3. Optional cached `dshmarket 1.89.1` client bundle test (when `/Users/terenceliu/.heph/plugins/dsh-market/client/client.js` exists locally, mounts against a controlled read-only stub host with zero React hook crashes and renders its Settings section!).
- [ ] **Step 3: Extend `tests/e2e/dsh-synapse.e2e.test.ts`** to assert:
  1. Multi-chunk `text_delta` Markdown reply renders as ONE aggregated assistant message in Synapse detail view (not fragmented rows);
  2. macOS `shared-compact` overlay mode hides conversation toolbar controls while keeping macOS traffic-light clearance (`54px`) + visible host sidebar toggle + Settings gear.
- [ ] **Step 4: Run full workspace verification**: `pnpm lint && pnpm typecheck && pnpm check:boundaries && pnpm check:ui && pnpm test && pnpm build && pnpm test:e2e`.

---

## Wave 4: Independent `@Codex CLI` Audit + Final Packaging & Live Acceptance

### Task 7: Independent `@Codex CLI` Verification & Acceptance Audit
- Dispatch a fresh independent `@Codex CLI` session to audit the entire diff against [2026-12-27-dsh-compat-a-lite-and-discover-design.md](file:///Users/terenceliu/Downloads/development/codeg/docs/superpowers/specs/2026-12-27-dsh-compat-a-lite-and-discover-design.md), check every Review Focus item and Red Line #1, run the full verification matrix, and fix/report any issues found.

### Task 8: Final Packaging, Local Install & Antigravity Live Acceptance
- Rebuild `pnpm package:mac`, cleanly install `/Applications/Heph Work.app` (never touching `Heph Work Legacy.app` or `~/.heph-work`), and run live acceptance via Computer Use (or HTTP + `ego-browser` if Computer Use is unavailable) confirming:
  - Synapse detail stream aggregated cleanly (no streaming fragments) + macOS map mode has zero double-header;
  - Native Discover tab works live (browse/search/filter/inspect/compatibility badges);
  - React-slot DSH plugin mounts cleanly with shared React 19 & Heph Work visual tokens;
  - Organize final clean commits and push to `heph-ie/heph-work`.
