# Plugin SDK v1.1 & First-Wave Extraction (`heph.terminal` + `heph.skills`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade `@heph/plugin-sdk` / `@heph/kernel` / `@core/workbench-ui` to SDK v1.1 (unified Inspector + `heph://` URI routing with `extension > builtin > fallback` takeover, `bottomPanel`/`rightEdgeAction`/`command`/`keybinding`/`slashCommand`/`actions`/`ws` seams, runtime `manifest.permissions` enforcement, and `profiles/*.cordis.patch.yml` assembly), then prove every seam end-to-end by extracting `heph.terminal` (`plugins/terminal`, removing `@lydell/node-pty` from `@core/acp-runtime`) and `heph.skills` (`plugins/skills`, removing `skills-scan.ts` from `@heph/daemon`).

**Architecture:** Core packages (`@heph/kernel`, `@heph/daemon`, `@heph/plugin-sdk`) and `@core/workbench-ui` own only layout containers, URI/priority registries, and permission-checked SDK proxies. Bundled official plugins live under `plugins/<name>` with standard `heph-plugin.json` manifests (Host + Client ESM + optional CSS), are enabled declaratively in `profiles/{desktop,web}.cordis.patch.yml` (omitted from `headless`), and use the exact same public SDK contract as third-party plugins.

**Tech Stack:** TypeScript (strict, ESM `NodeNext`), pnpm workspace, Cordis, Zod, Node.js `>= 22.19.0`, React 19, Vite, `@xterm/xterm`, `@lydell/node-pty`, `ws`, Vitest, Playwright, Biome.

**Spec:** `docs/superpowers/specs/2026-12-28-heph-plugin-architecture-v2-design.md`

## Global Constraints

- **Architecture boundaries (`pnpm check:boundaries` = 0 violations):** `packages/*` MUST NEVER depend on or import `plugins/*` or `apps/*`; `packages/plugin-sdk` MUST NEVER depend on or import `@heph/store` or `@heph/daemon`.
- **UI drift audit (`pnpm check:ui`):** `rawSelect: 0`, `modalBackdrop: 0`.
- **Code style (`pnpm lint`):** Biome 2-space indent, no semicolons, 80-char line width; TypeScript `strict`, `noUnusedLocals`, `noUnusedParameters`.
- **CJK IME discipline:** All text inputs intercept `isComposing || keyCode === 229 || key === "Process"`.
- **No backward-compatibility shims:** Remove `PtyHost` / `pty.*` / `WS /api/pty` from `@core/acp-runtime` and `skills-scan.ts` / `skills.list` from `@heph/daemon` cleanly once extracted.
- **No external brand references:** Never mention unrelated third-party workbench names in code, comments, or tests.

## Review Focus

1. **Permission bypass on host plugin context:** A third-party host plugin declaring `permissions: ["rpc"]` (without `"http"`, `"ws"`, or `"storage"`) must receive a permission error when calling `ctx.http.register`, `ctx.storage.writeJson`, or attempting to read `ctx.store` / `ctx.homeDir`. -> Covered by Task 2 tests.
2. **Resource takeover & fallback on unmount:** Registering an `extension`-priority handler for `*.md` overrides a `builtin` `heph://file/**` handler when resolving `heph://file/README.md`, and disposing the `extension` fiber cleanly falls back to `builtin` without throwing. -> Covered by Task 4 tests.
3. **Headless profile isolation:** Running `heph-workd --profile headless` mounts only `CORE_PLUGIN_IDS` and MUST NOT mount `heph.terminal` or `heph.skills` (`pty.open` and `skills.list` are unregistered), whereas `--profile desktop` and `--profile web` mount both automatically. -> Covered by Task 7 & Task 8 tests.
4. **Terminal keep-alive across route transitions & unmount cleanup:** Opening the bottom terminal in a thread, navigating to Settings, and returning to the thread preserves the live PTY tab (no reconnect/reset), and disabling/unmounting `heph.terminal` closes active PTYs cleanly with zero orphan child processes. -> Covered by Task 7 & Task 9 tests.
5. **Packaged macOS desktop bundle staging:** `apps/desktop/scripts/package-mac.mjs` must stage `heph-plugin.json`, compiled `dist/` (both host & browser client ESM + CSS), and `@lydell/node-pty` from `plugins/terminal` so the packaged `.app` boots with working terminal and skills without reading repo paths. -> Covered by Task 8 tests.

---

## File Structure Map

- **SDK & Kernel (Wave 0):**
  - Modify: `packages/plugin-sdk/src/schema.ts`, `packages/plugin-sdk/schemas/heph-plugin.v1.schema.json` (add `styles?: string[]` and `"ws"` permission)
  - Modify: `packages/plugin-sdk/src/host.ts` (streaming `HttpRouteResponse`)
  - Modify: `packages/plugin-sdk/src/client.ts` (SDK v1.1 `InspectorTabSpec`, `BottomPanelSpec`, `RightEdgeActionSpec`, `ProjectMenuItemSpec`, `CommandSpec`, `KeybindingSpec`, `SlashCommandSpec`, extended `ReadonlyWorkbenchSnapshot`, `HephClientContext` services)
  - Modify: `packages/kernel/src/seams.ts`, `packages/kernel/src/context.ts`, `packages/kernel/src/kernel.test.ts` (streaming HTTP support, `createSandboxedHostContext` enforcing `manifest.permissions` and hiding `store`/`homeDir`)
  - Modify: `packages/daemon/src/server.ts`, `packages/daemon/src/plugin-resolver.ts`, `packages/daemon/src/daemon.test.ts` (stream HTTP responses + `206 Range`, `workspace.resolveRoot` RPC, pass `styles` in `ClientPluginEntry`, serve bundled native `heph-plugin.json` plugins under `plugins/*`)
- **Workbench UI Containers & Client Context (Wave 0):**
  - Create: `plugins/workbench-ui/src/lib/resource-registry.ts` + `plugins/workbench-ui/src/lib/resource-registry.test.ts` (`heph://` URI & glob matching + `extension > builtin > fallback` resolution)
  - Modify: `plugins/workbench-ui/src/client-kernel.ts` (new slot kinds, `inspector` / `bottomPanel` / `actions` / `commands` / `keybindings` / `slashCommands` controllers, extended `ReadonlyWorkbenchSnapshot`)
  - Modify: `plugins/workbench-ui/src/main.tsx` (inject `styles`, build clean `HephClientContext` with `ws`, `resourceUrl`, `events`, `toast`, `nav`, `actions`, `inspector`, `bottomPanel`; remove `config.stores` leak for SDK plugins)
  - Modify: `plugins/workbench-ui/src/components/ResizableInspector.tsx`, `plugins/workbench-ui/src/components/RightEdgeChrome.tsx`, `plugins/workbench-ui/src/components/ChatComposer.tsx`, `plugins/workbench-ui/src/views/WorkbenchShell.tsx` (unify plugin & built-in inspector tabs, render `bottomPanel`, `rightEdgeAction`, `command`, `keybinding`, `slashCommand` slots)
- **Wave 1 Bundled Plugins:**
  - Create: `plugins/skills/{package.json,tsconfig.json,tsconfig.build.json,heph-plugin.json,src/index.ts,src/skills-scan.ts,src/skills.test.ts}`
  - Delete: `packages/daemon/src/skills-scan.ts` (and remove `skills.list` wiring from `packages/daemon/src/server.ts`)
  - Create: `plugins/terminal/{package.json,tsconfig.json,tsconfig.build.json,vite.config.ts,heph-plugin.json,src/host.ts,src/pty-host.ts,src/client.tsx,src/BottomTerminalDrawer.tsx,src/TerminalDrawer.tsx,src/terminal.test.ts}`
  - Delete: `plugins/acp-runtime/src/pty-host.ts`, `plugins/workbench-ui/src/components/BottomTerminalDrawer.tsx`, `plugins/workbench-ui/src/components/TerminalDrawer.tsx` (remove `pty.*` / `/api/pty` / `@lydell/node-pty` from `@core/acp-runtime`, remove hardcoded terminal state from `app-context.tsx` & `workbench-ui/package.json`)
  - Modify: `profiles/desktop.cordis.patch.yml`, `profiles/web.cordis.patch.yml`, `apps/desktop/scripts/package-mac.mjs`

---

### Task 1: Extend `@heph/plugin-sdk` Schema, Host Streaming HTTP, and Client v1.1 Contracts

**Files:**
- Modify: `packages/plugin-sdk/src/schema.ts`
- Modify: `packages/plugin-sdk/schemas/heph-plugin.v1.schema.json`
- Modify: `packages/plugin-sdk/src/host.ts`
- Modify: `packages/plugin-sdk/src/client.ts`
- Test: `packages/plugin-sdk/src/sdk.test.ts` (create if absent, or extend existing test file in `packages/plugin-sdk/src/`)

**Interfaces:**
- Produces:
  - `HephPluginManifestSchema` accepting `styles?: string[]` (relative paths without `..`) and `"ws"` in `permissions`
  - `HttpRouteResponse` supporting `body?: string | Uint8Array`, `stream?: AsyncIterable<Uint8Array>`, `filePath?: string`
  - `ClientPluginEntry` adding `styles?: string[]`
  - `ResourcePriority = "extension" | "builtin" | "fallback"`
  - `InspectorTabSpec` extended with `kind?`, `keepAlive?`, `customHeader?`, `patterns?`, `priority?`, `canOpen?`, `isVisible?`, `hasDot?`, and `mount(container, params?)`
  - New `UiSlotRegistry` entries: `bottomPanel`, `rightEdgeAction`, `projectMenuItem`, `command`, `keybinding`, `slashCommand`
  - Extended `ReadonlyWorkbenchSnapshot` (`activeThread`, `activeWorktreePath`, `agents`, `preferences`, `activeTerminalTheme`, `daemon`)
  - Extended `HephClientContext` (`inspector`, `bottomPanel`, `actions`, `ws`, `resourceUrl`, `events`, `toast`, `nav`)

- [ ] **Step 1: Write failing schema & type tests in `packages/plugin-sdk/src/sdk.test.ts`**
  Assert:
  - `HephPluginManifestSchema.parse` accepts `permissions: ["rpc", "ws", "ui"]` and `styles: ["dist/client.css"]`.
  - `HephPluginManifestSchema.safeParse` rejects `styles: ["../escape.css"]` and unknown permissions.
  - Compile-time type checks (`expectTypeOf` / typed fixtures) verify `defineClientPlugin` receives `ctx.inspector.openResource`, `ctx.bottomPanel.toggle`, `ctx.ws.open`, `ctx.actions.invoke`, and `ctx.ui.register("bottomPanel", ...)`.
- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm --filter @heph/plugin-sdk test`
  Expected: FAIL (`styles` rejected by strict schema, `"ws"` invalid enum, new client types missing).
- [ ] **Step 3: Update `schema.ts`, `heph-plugin.v1.schema.json`, `host.ts`, and `client.ts`**
  Keep `@heph/plugin-sdk` strictly dependent only on `@heph/protocol` and `zod` (no `@heph/store` or `@heph/daemon` imports).
- [ ] **Step 4: Run tests and boundary check**
  Run: `pnpm --filter @heph/plugin-sdk typecheck && pnpm --filter @heph/plugin-sdk test && pnpm check:boundaries`
  Expected: PASS with 0 violations.
- [ ] **Step 5: Commit**
  `git add packages/plugin-sdk && git commit -m "feat(plugin-sdk): add v1.1 manifest styles/ws, streaming HTTP, and client container contracts"`

---

### Task 2: Enforce Host `manifest.permissions` & Sandboxed `HephHostContext` in `@heph/kernel`

**Files:**
- Modify: `packages/kernel/src/seams.ts` (update `HttpRouteResponse` & `ClientPluginEntry` re-exports to match SDK)
- Modify: `packages/kernel/src/context.ts` (add `createSandboxedHostContext(scope, pluginId, permissions)` used for non-core plugins)
- Test: `packages/kernel/src/kernel.test.ts`

**Interfaces:**
- Consumes: `HephHostContext`, `HephPluginManifest["permissions"]` from `@heph/plugin-sdk`
- Produces: `createSandboxedHostContext(scope: HostContext, opts: { pluginId: string; permissions: ReadonlySet<string>; hasClient?: boolean }): HephHostContext` and `mountHostPlugin` option `{ sandbox?: { permissions: readonly string[]; hasClient?: boolean } }` in `packages/kernel/src/context.ts`

- [ ] **Step 1: Write failing tests in `packages/kernel/src/kernel.test.ts`**
  Add tests covering Review Focus #1:
  - Sandboxed plugin with `permissions: ["rpc"]` succeeds calling `ctx.rpc.register` and `ctx.rpc.dispatch`, but throws `/Permission "http" required/` on `ctx.http.register({ kind: "http", ... })`, `/Permission "ws" required/` on `ctx.http.register({ kind: "ws", ... })`, and `/Permission "storage" required/` on `ctx.storage.writeJson`.
  - `(ctx as Record<string, unknown>).store` and `(ctx as Record<string, unknown>).homeDir` are `undefined` on a sandboxed plugin context, whereas core plugins (without `sandbox`) continue receiving full `HostContext`.
- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm --filter @heph/kernel test`
  Expected: FAIL (`createSandboxedHostContext` not defined / `store` leaked).
- [ ] **Step 3: Implement `createSandboxedHostContext` and wire it in `packages/kernel/src/context.ts`**
  Ensure every registration (`http`, `rpc`, `commands`, `mcpRegistry`, `gates`, `clientPlugins`) still binds to the plugin's Cordis `scope` effect lifecycle so unloading cleans up all registrations.
- [ ] **Step 4: Run tests and typecheck**
  Run: `pnpm --filter @heph/kernel typecheck && pnpm --filter @heph/kernel test`
  Expected: PASS.
- [ ] **Step 5: Commit**
  `git add packages/kernel && git commit -m "feat(kernel): enforce manifest.permissions via sandboxed HephHostContext"`

---

### Task 3: Daemon Streaming HTTP (`206 Range`), `workspace.resolveRoot` RPC, Styles & Sandboxed Native Resolution

**Files:**
- Modify: `packages/daemon/src/server.ts` (stream `HttpRouteResponse.stream` / `filePath` with `Range` support; add `workspace.resolveRoot` RPC; wire sandboxed permissions when mounting non-core plugins)
- Modify: `packages/daemon/src/plugin-resolver.ts` (expose `manifest.styles` URLs on `ClientPluginEntry`; pass `permissions` & `hasClient` metadata on `HostPluginMeta`; allow bundled `plugins/*` with `heph-plugin.json` to load via `resolvePluginComponent` and receive sandboxed host context)
- Test: `packages/daemon/src/daemon.test.ts`

**Interfaces:**
- Consumes: `createSandboxedHostContext` (Task 2), updated `HttpRouteResponse` & `ClientPluginEntry` (Task 1)
- Produces:
  - RPC `workspace.resolveRoot`: input `{ workspaceId: string; threadId?: string }`, output `{ rootPath: string; workspaceId: string; threadId?: string; worktreeId?: string }`
  - HTTP response streaming for `{ stream }` and `{ filePath }` (handling `Range: bytes=start-end` -> `206 Partial Content` + `Accept-Ranges: bytes` + `Content-Range`)
  - `plugin.clientEntries` items returning `{ id, url, styles?, config? }`

- [ ] **Step 1: Write failing tests in `packages/daemon/src/daemon.test.ts`**
  - `workspace.resolveRoot` returns workspace `rootPath` when no `threadId`, and returns worktree `path` when `threadId` has a bound worktree; throws cleanly on unknown `workspaceId`.
  - A plugin registering an HTTP route returning `{ status: 200, filePath }` serves full content on plain `GET` and `206 Partial Content` with exact byte slice on `Range: bytes=0-3`.
  - A native plugin with `heph-plugin.json` declaring `styles: ["style.css"]` exposes `/api/client-plugins/<id>/style.css` in `plugin.clientEntries` and serves it with `text/css`.
  - A native plugin with `permissions: ["rpc"]` is rejected if its host entrypoint attempts `ctx.http.register` or reads `ctx.store`.
- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm --filter @heph/daemon test`
  Expected: FAIL.
- [ ] **Step 3: Implement changes in `packages/daemon/src/server.ts` and `packages/daemon/src/plugin-resolver.ts`**
  Reuse `resolveWorkspaceRoot` from `packages/daemon/src/workspace-files.ts` for `workspace.resolveRoot`. Use `createReadStream` + `pipeline` for `filePath` / `stream` responses. Keep `CORE_PLUGIN_IDS` unsandboxed; sandbox all manifest-driven plugins.
- [ ] **Step 4: Run tests and typecheck**
  Run: `pnpm --filter @heph/daemon typecheck && pnpm --filter @heph/daemon test`
  Expected: PASS.
- [ ] **Step 5: Commit**
  `git add packages/daemon && git commit -m "feat(daemon): add workspace.resolveRoot RPC, streaming plugin HTTP, styles, and permission sandboxing"`

---

### Task 4: Implement `heph://` URI Resource Registry & Extend `workbench-ui` Client Kernel (`client-kernel.ts`)

**Files:**
- Create: `plugins/workbench-ui/src/lib/resource-registry.ts`
- Test: `plugins/workbench-ui/src/lib/resource-registry.test.ts`
- Modify: `plugins/workbench-ui/src/client-kernel.ts`

**Interfaces:**
- Consumes: SDK v1.1 client types (Task 1)
- Produces:
  - `matchResourcePattern(pattern: string, uri: string): number | null` (returns specificity length; patterns containing `:` match full URI, otherwise case-insensitive basename/path suffix glob like `*.md`)
  - `resolveInspectorTab(tabs: readonly InspectorTabSpec[], uri: string, preferredKind?: string): InspectorTabSpec | undefined` (ranking: `extension` > `builtin` > `fallback`, then specificity descending, then registration order; filters via `canOpen?.(uri)`)
  - `ActionBus` (`register(name, handler)` returning disposer, `invoke(name, payload?)`)
  - `ClientUiService` supporting all new slot kinds (`bottomPanel`, `rightEdgeAction`, `projectMenuItem`, `command`, `keybinding`, `slashCommand`) + `inspectorTab` `kind`/`priority` resolution

- [ ] **Step 1: Write failing tests in `plugins/workbench-ui/src/lib/resource-registry.test.ts`**
  Cover Review Focus #2:
  - `heph://file/docs/README.md` matches `builtin` `heph://file/**`, is overridden when an `extension` registers `*.md`, and falls back to `builtin` once the `extension` is removed.
  - `canOpen` returning `false` disqualifies a higher-priority candidate and selects the next candidate.
  - `preferredKind` skips glob check on matching `kind` while still honoring `canOpen` and `extension > builtin` priority.
- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm --filter @core/workbench-ui exec vitest run src/lib/resource-registry.test.ts`
  Expected: FAIL (module not found).
- [ ] **Step 3: Implement `resource-registry.ts` and extend `client-kernel.ts`**
  Extend `createReadonlyWorkbenchReader` to include `activeThread`, `activeWorktreePath`, `agents`, `preferences`, `activeTerminalTheme`, and `daemon` in its frozen snapshot.
- [ ] **Step 4: Run unit tests & typecheck**
  Run: `pnpm --filter @core/workbench-ui exec vitest run src/lib/resource-registry.test.ts && pnpm --filter @core/workbench-ui typecheck`
  Expected: PASS.
- [ ] **Step 5: Commit**
  `git add plugins/workbench-ui/src/lib/resource-registry* plugins/workbench-ui/src/client-kernel.ts && git commit -m "feat(workbench-ui): add heph:// resource priority registry and v1.1 client slots"`

---

### Task 5: Unify `ResizableInspector`, Wire v1.1 Client Containers & `HephClientContext` Services

**Files:**
- Modify: `plugins/workbench-ui/src/main.tsx` (inject plugin `styles` `<link>` elements with cleanup; expose full `HephClientContext` with `inspector`, `bottomPanel`, `actions`, `ws`, `resourceUrl`, `events`, `toast`, `nav`; stop passing `stores` / raw `client` in `config`)
- Modify: `plugins/workbench-ui/src/components/ResizableInspector.tsx` (unify built-in and plugin `inspectorTab` rendering, supporting `keepAlive`, `customHeader`, `params`, `isVisible`, `hasDot`, and `ctx.inspector.openTab`/`openResource`)
- Modify: `plugins/workbench-ui/src/components/RightEdgeChrome.tsx` (render registered `rightEdgeAction` buttons cleanly alongside built-in `[◫]` and `[⚙]`)
- Modify: `plugins/workbench-ui/src/components/ChatComposer.tsx` (consume `ctx.actions.register("composer.insertText", ...)` and registered client `slashCommand` entries)
- Modify: `plugins/workbench-ui/src/views/WorkbenchShell.tsx` (remove separate duplicate plugin-inspector rail when `inspector === null`; mount `bottomPanel` slot container with resize + `inert` keep-alive; feed registered `command` entries into `GlobalSearchModal` and wire `keybinding` slot listener)
- Test: `plugins/workbench-ui/src/views/discover-and-commands.test.tsx`

**Interfaces:**
- Consumes: Task 1 SDK v1.1 types, Task 4 `resource-registry` & `client-kernel`
- Produces: Complete browser host capable of mounting `heph.terminal` (and future `heph.git-diff` / `heph.files`) purely through `HephClientContext` without touching core code.

- [ ] **Step 1: Write failing integration tests in `plugins/workbench-ui/src/views/discover-and-commands.test.tsx`**
  - Registering a `bottomPanel` + `rightEdgeAction` + `keybinding` via `HephClientContext` renders the toggle icon in `RightEdgeChrome`, opens/closes the bottom panel on click and hotkey, and preserves DOM state across a route change to Settings (`inert` keep-alive).
  - Registering an `inspectorTab` with `patterns: ["heph://demo/**"]` opens directly inside the unified `ResizableInspector` (with resize handle & close button) via `ctx.inspector.openResource("heph://demo/1", { tab: "a" })` even when no built-in inspector was open.
  - Registering a client plugin with `styles: ["/api/client-plugins/demo/style.css"]` injects a `<link rel="stylesheet">` tag and removes it on dispose.
- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm --filter @core/workbench-ui exec vitest run src/views/discover-and-commands.test.tsx`
  Expected: FAIL.
- [ ] **Step 3: Implement unified containers and `HephClientContext` wiring across `main.tsx`, `ResizableInspector.tsx`, `RightEdgeChrome.tsx`, `ChatComposer.tsx`, and `WorkbenchShell.tsx`**
  Keep existing built-in `diff` / `files` / `subagent` inspector tabs working seamlessly alongside plugin tabs during Wave 1 (they migrate out in Waves 2 & 3). Keep `heph:insert-composer-quote` & `heph:open-workspace-file` bridged to `ctx.actions` until Waves 2 & 3 finish.
- [ ] **Step 4: Run tests, lint, and UI audit**
  Run: `pnpm --filter @core/workbench-ui test && pnpm check:ui && pnpm lint`
  Expected: PASS (`rawSelect: 0`, `modalBackdrop: 0`).
- [ ] **Step 5: Commit**
  `git add plugins/workbench-ui && git commit -m "feat(workbench-ui): unify ResizableInspector and wire SDK v1.1 client containers"`

---

### Task 6: Extract `heph.skills` (`plugins/skills`) Out of `@heph/daemon`

**Files:**
- Create: `plugins/skills/package.json`
- Create: `plugins/skills/tsconfig.json`
- Create: `plugins/skills/tsconfig.build.json`
- Create: `plugins/skills/heph-plugin.json` (`id: "heph.skills"`, `kind: "host"`, `host: "dist/index.js"`, `permissions: ["rpc"]`)
- Create: `plugins/skills/src/skills-scan.ts` (moved from `packages/daemon/src/skills-scan.ts`)
- Create: `plugins/skills/src/index.ts` (pure `defineHostPlugin` registering `skills.list` via `ctx.rpc.register`, resolving workspace root via `ctx.rpc.dispatch("workspace.resolveRoot", ...)`)
- Create: `plugins/skills/src/skills.test.ts`
- Delete: `packages/daemon/src/skills-scan.ts`
- Modify: `packages/daemon/src/server.ts` (remove hardcoded `skills.list` RPC & `skills-scan` import)
- Modify: `packages/daemon/src/daemon.test.ts` (remove daemon-internal `skills.list` test or update to assert `skills.list` is provided by `heph.skills`)

**Interfaces:**
- Consumes: `defineHostPlugin` (`@heph/plugin-sdk/host`), `workspace.resolveRoot` RPC (Task 3)
- Produces: Bundled native plugin `heph.skills` registering RPC `skills.list` (`{ workspaceId?: string } -> SkillEntry[]`)

- [ ] **Step 1: Write failing tests in `plugins/skills/src/skills.test.ts`**
  - Boots `heph.skills` inside a sandboxed `HephHostContext` (`permissions: ["rpc"]`, no `ctx.store`) with a mocked `workspace.resolveRoot` RPC, verifies workspace + user skill scanning, deduplication, and frontmatter parsing.
  - Verifies zero imports from `@heph/store` or `@heph/daemon`.
- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm --filter @heph/plugin-skills test`
  Expected: FAIL.
- [ ] **Step 3: Implement `plugins/skills` and remove hardcoded `skills-scan.ts` from `packages/daemon`**
- [ ] **Step 4: Run tests, typecheck, and boundary checks**
  Run: `pnpm --filter @heph/plugin-skills build && pnpm --filter @heph/plugin-skills test && pnpm --filter @heph/daemon test && pnpm check:boundaries`
  Expected: PASS with 0 violations.
- [ ] **Step 5: Commit**
  `git add plugins/skills packages/daemon && git commit -m "refactor(skills): extract workspace skills scanner into native plugin heph.skills"`

---

### Task 7: Extract `heph.terminal` (`plugins/terminal`) Out of `@core/acp-runtime` & `@core/workbench-ui`

**Files:**
- Create: `plugins/terminal/package.json` (owns `@lydell/node-pty`, `ws`, `@xterm/xterm`, `@xterm/addon-fit`)
- Create: `plugins/terminal/tsconfig.json`, `plugins/terminal/tsconfig.build.json`, `plugins/terminal/vite.config.ts` (builds `dist/host.js`, `dist/client.js`, and `dist/client.css` with externalized shared runtime `react`, `react-dom`, `@heph/ui`, `lucide-react`, `@heph/plugin-sdk/client`)
- Create: `plugins/terminal/heph-plugin.json` (`id: "heph.terminal"`, `kind: "hybrid"`, `host: "dist/host.js"`, `client: "dist/client.js"`, `styles: ["dist/client.css"]`, `permissions: ["rpc", "ws", "ui"]`)
- Create: `plugins/terminal/src/pty-host.ts` (moved from `plugins/acp-runtime/src/pty-host.ts`)
- Create: `plugins/terminal/src/host.ts` (`defineHostPlugin` registering `pty.open`, `pty.close`, `WS /api/pty`, disposing all PTYs on plugin teardown)
- Create: `plugins/terminal/src/client.tsx`, `plugins/terminal/src/BottomTerminalDrawer.tsx`, `plugins/terminal/src/TerminalDrawer.tsx` (`defineClientPlugin` registering `bottomPanel`, `rightEdgeAction`, `command`, `keybinding` (`Control+\`` & `Mod+j`), and `slashCommand` (`/terminal`), using `ctx.rpc.call`, `ctx.ws.open`, `ctx.workbench` for `activeThread`/`activeWorktreePath`/`preferences`/`activeTerminalTheme`)
- Create: `plugins/terminal/src/terminal.test.ts`
- Delete: `plugins/acp-runtime/src/pty-host.ts`, `plugins/workbench-ui/src/components/BottomTerminalDrawer.tsx`, `plugins/workbench-ui/src/components/TerminalDrawer.tsx`
- Modify: `plugins/acp-runtime/package.json` & `plugins/acp-runtime/src/index.ts` & `plugins/acp-runtime/src/contract.ts` (remove `PtyHost`, `pty.*`, `/api/pty`, `@lydell/node-pty`, `ws`)
- Modify: `plugins/workbench-ui/package.json`, `plugins/workbench-ui/vite.config.ts`, `plugins/workbench-ui/src/styles/tokens.css`, `plugins/workbench-ui/src/app-context.tsx`, `plugins/workbench-ui/src/components/RightEdgeChrome.tsx`, `plugins/workbench-ui/src/views/WorkbenchShell.tsx`, `plugins/workbench-ui/src/components/DiffDrawer.tsx` (remove hardcoded terminal deps/state/UI; `@xterm/xterm` CSS moves into `plugins/terminal/dist/client.css`)

**Interfaces:**
- Consumes: Task 1–5 SDK v1.1 Host (`rpc`, `http` WS) & Client (`bottomPanel`, `rightEdgeAction`, `command`, `keybinding`, `slashCommand`, `ws.open`, `workbench` snapshot)
- Produces: Self-contained hybrid plugin `heph.terminal` with zero coupling to `@core/acp-runtime`, `@heph/store`, or `@heph/daemon` internals

- [ ] **Step 1: Write failing tests in `plugins/terminal/src/terminal.test.ts`**
  Cover Review Focus #4:
  - Host plugin mounts in sandboxed `HephHostContext` (`permissions: ["rpc", "ws"]`), opens/closes PTY via `pty.open`/`pty.close`, upgrades `/api/pty`, and kills all live PTYs on fiber disposal.
  - Client plugin registers `bottomPanel`, `rightEdgeAction`, `command`, `keybinding`, and `slashCommand`, preserving existing `data-testid` attributes (`bottom-terminal-drawer`, `bottom-terminal-add-tab`, `bottom-terminal-close`, `inspector-terminal-button`, `terminal-tab-close-*`).
- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm --filter @heph/plugin-terminal test`
  Expected: FAIL.
- [ ] **Step 3: Implement `plugins/terminal` and remove PTY/xterm from `@core/acp-runtime` and `@core/workbench-ui`**
  Run `pnpm install` if workspace package links changed (`pnpm-workspace.yaml` already covers `plugins/*`).
- [ ] **Step 4: Run package builds, unit tests, and boundary checks**
  Run: `pnpm --filter @heph/plugin-terminal build && pnpm --filter @heph/plugin-terminal test && pnpm --filter @core/acp-runtime test && pnpm --filter @core/workbench-ui build && pnpm check:boundaries && pnpm check:ui`
  Expected: PASS (`@core/acp-runtime` no longer depends on `@lydell/node-pty`; `@core/workbench-ui` no longer bundles `terminal-*.js`).
- [ ] **Step 5: Commit**
  `git add plugins/terminal plugins/acp-runtime plugins/workbench-ui pnpm-lock.yaml && git commit -m "refactor(terminal): extract PTY host and xterm drawer into hybrid plugin heph.terminal"`

---

### Task 8: Wire `profiles/*.cordis.patch.yml` Assembly & Desktop Packaging

**Files:**
- Modify: `profiles/desktop.cordis.patch.yml` (enable `heph.terminal` and `heph.skills`)
- Modify: `profiles/web.cordis.patch.yml` (enable `heph.terminal` and `heph.skills`)
- Keep: `profiles/headless.cordis.patch.yml` (`plugins: {}` — verify zero non-core plugins loaded)
- Modify: `apps/desktop/scripts/package-mac.mjs` (copy `heph-plugin.json` when staging `plugins/*`)
- Modify: `tests/e2e/fixtures/daemon-harness.ts` (boot E2E daemon with `profile: "web"` or `"desktop"` where UI features are tested, and add a headless profile test)
- Test: `packages/daemon/src/daemon.test.ts` (add profile assembly tests for `desktop` vs `web` vs `headless`)

**Interfaces:**
- Consumes: Task 6 (`heph.skills`), Task 7 (`heph.terminal`)
- Produces: Declarative profile assembly across `desktop` / `web` / `headless` and complete `.app` runtime staging

- [ ] **Step 1: Write failing profile isolation test in `packages/daemon/src/daemon.test.ts`**
  Cover Review Focus #3:
  - Resolving `headless` profile loads only `CORE_PLUGIN_IDS` (`pty.open` & `skills.list` unavailable).
  - Resolving `web` and `desktop` profiles mounts `heph.terminal` and `heph.skills` cleanly (`pty.open`, `skills.list`, and `heph.terminal` client entry with `styles` all active).
- [ ] **Step 2: Run test to verify it fails**
  Run: `pnpm --filter @heph/daemon test`
  Expected: FAIL (`desktop`/`web` profiles empty).
- [ ] **Step 3: Update `profiles/{desktop,web}.cordis.patch.yml`, `apps/desktop/scripts/package-mac.mjs`, and E2E daemon harness**
  Also add a check in `package-mac.mjs` (or unit test) verifying `heph-plugin.json` is copied into `Resources/runtime/plugins/<name>/`.
- [ ] **Step 4: Run daemon tests and full build**
  Run: `pnpm --filter @heph/daemon test && pnpm build`
  Expected: PASS.
- [ ] **Step 5: Commit**
  `git add profiles apps/desktop/scripts/package-mac.mjs packages/daemon/src/daemon.test.ts tests/e2e/fixtures/daemon-harness.ts && git commit -m "feat(profiles): assemble heph.terminal and heph.skills via desktop/web profiles"`

---

### Task 9: Full End-to-End Verification, Desktop Packaging & Live Smoke Test

**Files:**
- Modify: `plugins/workbench-ui/src/workbench-ui.test.tsx` (reconcile any unit tests that mounted legacy `BottomTerminalDrawer` directly)
- Modify: `tests/e2e/daily-driver.e2e.test.ts`, `tests/e2e/desktop-shell.e2e.test.ts`, `tests/e2e/multi-agent-workbench.e2e.test.ts`, `tests/e2e/plugin-install-proof.e2e.test.ts` (verify terminal drawer, `/terminal`, `skills.list` slash picker, reload persistence, and `extension` inspector tab takeover through the real assembled daemon)

- [ ] **Step 1: Run full repository static checks**
  Run: `pnpm lint && pnpm typecheck && pnpm check:boundaries && pnpm check:ui`
  Expected: 0 lint errors, 0 TS errors, 0 boundary violations, `rawSelect: 0`, `modalBackdrop: 0`.
- [ ] **Step 2: Run full unit & integration test suite**
  Run: `pnpm test`
  Expected: 100% pass across all packages and plugins (including new `plugins/skills` & `plugins/terminal`).
- [ ] **Step 3: Run full Playwright E2E suite (real browser + Electron desktop shell)**
  Run: `pnpm test:e2e`
  Expected: 100% pass with 0 console/page errors, proving `heph.terminal` (PTY + keep-alive across Settings + shortcuts) and `heph.skills` (slash picker) work end-to-end when assembled purely via `cordis.patch.yml`.
- [ ] **Step 4: Package & smoke-test macOS `.app` (`Review Focus #5`)**
  Run: `pnpm package:mac`
  Verify `apps/desktop/release/Heph Work.app/Contents/Resources/runtime/plugins/{terminal,skills}/heph-plugin.json` and `dist/` exist, install cleanly into `/Applications/Heph Work.app` (without touching `Heph Work Legacy.app`), and verify terminal + skills live.
- [ ] **Step 5: Commit any remaining test reconciliations**
  `git add plugins/workbench-ui/src/workbench-ui.test.tsx tests/e2e && git commit -m "test: verify SDK v1.1 and extracted terminal/skills plugins end-to-end"`
