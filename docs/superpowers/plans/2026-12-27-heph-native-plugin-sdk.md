# Heph Work Native Plugin SDK v1 & First-Party Theme Plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the obsolete compatibility layer, publish the minimal native `@heph/plugin-sdk` v1 + `heph-plugin.json` contract, add hot-applied declarative Theme Plugins (`github-vscode-theme` + Appearance Color Theme picker + `xterm.js` sync), and verify end-to-end with native plugin & theme E2E proofs.

**Architecture:** All third-party compatibility code is deleted while preserving the generic plugin health, Discover, desktop restart, and UI slot infrastructure in `packages/*`, `apps/desktop/*`, and `plugins/workbench-ui/*`. A thin `@heph/plugin-sdk` package owns manifest/theme/catalog Zod schemas + host/client contracts; `packages/kernel` and `packages/daemon` add per-plugin `ctx.storage`, hot-applied `theme.list` + WS invalidation, GitHub subdirectory installation, and a minimal Node SDK resolver; `plugins/workbench-ui` adds a browser `/runtime/*` import map, readonly `ctx.workbench`, and `<style id="heph-plugin-theme">` + `xterm.js` theme application.

**Tech Stack:** TypeScript (strict ESM `NodeNext`), Node.js >= 22.19 (`node:module` `registerHooks`), pnpm Monorepo, Cordis, Zod, React 19, Tailwind CSS v4, `@heph/ui`, `@xterm/xterm`, Vitest, Playwright, Biome.

**Spec:** [2026-12-27-heph-native-plugin-sdk-design.md](../specs/2026-12-27-heph-native-plugin-sdk-design.md)

## Global Constraints

- Zero references to retired packages or third-party competitor workbench names anywhere in source code, manifests, tests, or documentation.
- `packages/plugin-sdk` MUST NOT depend on `@heph/store`, `@heph/daemon`, `@core/*`, or `apps/*`; `packages/*` MUST NOT depend on `plugins/*` or `apps/*` (enforced by `pnpm check:boundaries`).
- UI system discipline: `pnpm check:ui` MUST report `rawSelect: 0` and `modalBackdrop: 0` (always use `@heph/ui` `<Select>`).
- Bilingual copy strictly `zh-CN` and `en`; all text inputs keep CJK IME Enter guarding.
- Pure-data `kind: "theme"` plugins MUST reject arbitrary CSS injection (`url(`, `@import`, `{`, `}`, `;`, `expression(`, `var(`) and hot-apply with `requiresRestart: false`; JS `host`/`client` plugins keep the restart-required lifecycle.
- Never touch `/Users/terenceliu/.heph-work` or `Heph Work Legacy.app`.

## Review Focus

- Malicious or malformed theme JSON containing CSS injection (`url(javascript:...)`, `}; body { display: none`, `@import`, unknown `--custom-prop`) → rejected by schema/validator, plugin surfaces structured error without injecting any `<style>` tag.
- Active color theme plugin uninstalled or disabled while selected in `DevicePreferences` → live `plugins.themesChanged` WS refresh immediately removes `<style id="heph-plugin-theme">`, resets `TerminalDrawer` to built-in theme, and falls back to `Heph Default` without crashing.
- Single-variant theme (`github-dark-dimmed`) selected while Appearance is `Light`, followed by user clicking `Light` → selecting syncs `theme.mode` to `"dark"`; clicking `Light` resets `colorTheme` to `"default"` instead of ignoring the click.
- Path traversal in `heph-plugin.json` (`themes[].path: "../../etc/passwd"`, `host: "../outside.js"`) or GitHub subdirectory spec (`github:owner/repo/../../secret@main`) or `ctx.storage.resolvePath("../escape")` → rejected cleanly before any disk read/write.
- Leftover third-party folders in `~/.heph/plugins/` without `heph-plugin.json` or `package.json#heph` (`apiVersion: 1`) → daemon starts cleanly without crashing and surfaces a clear incompatible/invalid status for that folder alone.

---

### Task 1: Remove Compatibility Layer & Update Native Package Boundaries

**Files:**
- Delete the retired compatibility plugin, dedicated documentation, E2E suites and fixtures.
- Modify: `scripts/check-dep-boundaries.mjs`
- Modify: `scripts/check-dep-boundaries.d.mts`
- Modify: `tests/boundaries.test.ts`
- Modify: `tests/fixtures/boundaries/**` (replace old boundary fixture with `@heph/plugin-sdk` boundary fixture)
- Modify: `tests/e2e/plugin-install-proof.e2e.test.ts` (remove obsolete install proof; keep native tests)
- Modify: `AGENTS.md`, `README.md`, `README-zh.md`

**Interfaces:**
- Produces: Clean workspace with updated `check-dep-boundaries.mjs` enforcing:
  1. `packages/plugin-sdk` never depends on `@heph/store`, `@heph/daemon`, `@core/*`, or `apps/*`;
  2. `packages/*` never depends on `plugins/*` or `apps/*`;
  3. Block retired packages in all workspace manifests and source imports.

- [x] **Step 1: Delete the obsolete compatibility plugin and dedicated E2E suites, fixtures and docs**
- [x] **Step 2: Update `scripts/check-dep-boundaries.mjs`, `scripts/check-dep-boundaries.d.mts`, and `tests/boundaries.test.ts`**
  Enforce the ban on retired dependencies across the entire repo (no exemptions), plus enforce `packages/plugin-sdk` zero dependency on `@heph/store` / `@heph/daemon` / `@core/*` / `apps/*` and `packages/*` zero dependency on `plugins/*` / `apps/*`. Update `tests/fixtures/boundaries/` and `tests/boundaries.test.ts` to cover all three boundary rules.
- [x] **Step 3: Clean obsolete block out of `tests/e2e/plugin-install-proof.e2e.test.ts` and update docs**
  Keep native tests and preserve the generic plugin improvements. Task 6 adds native theme and code plugin proofs. Document the SDK and official catalog in both READMEs and `AGENTS.md`.
- [x] **Step 4: Verify clean deletion & boundaries**
  Run: `pnpm install --frozen-lockfile=false && pnpm check:boundaries && pnpm --filter @heph/kernel test && pnpm --filter @heph/daemon test && pnpm --filter @core/workbench-ui test && pnpm typecheck`
  Expected: `0 violations` in `check:boundaries`, all remaining tests and typecheck pass.

---

### Task 2: Create `@heph/plugin-sdk` (`packages/plugin-sdk/`) & JSON Schema

**Files:**
- Create: `packages/plugin-sdk/package.json`
- Create: `packages/plugin-sdk/tsconfig.json`
- Create: `packages/plugin-sdk/tsconfig.build.json`
- Create: `packages/plugin-sdk/schemas/heph-plugin.v1.schema.json`
- Create: `packages/plugin-sdk/src/schema.ts`
- Create: `packages/plugin-sdk/src/host.ts`
- Create: `packages/plugin-sdk/src/client.ts`
- Create: `packages/plugin-sdk/src/index.ts`
- Create: `packages/plugin-sdk/src/plugin-sdk.test.ts`

**Interfaces:**
- Consumes: `@heph/protocol` types, `zod`
- Produces:
  - `@heph/plugin-sdk` (re-exports schema, host, client)
  - `@heph/plugin-sdk/schema`: `ALLOWED_THEME_CSS_TOKENS`, `ALLOWED_TERMINAL_THEME_KEYS`, `isSafeCssTokenValue(value: string): boolean`, `HephPluginManifestSchema`, `HephThemeFileSchema`, `HephCatalogSchema`, `HephCatalogEntrySchema`, `ResolvedPluginTheme`
  - `@heph/plugin-sdk/host`: `PluginStorage`, `HephHostContext`, `HephHostPlugin`, `defineHostPlugin(plugin)`
  - `@heph/plugin-sdk/client`: `ReadonlyWorkbenchSnapshot`, `ReadonlyWorkbenchReader`, `HephClientContext`, `HephClientPlugin`, `defineClientPlugin(plugin)`

- [ ] **Step 1: Scaffold `packages/plugin-sdk/` config files**
  Create `package.json` (`name: "@heph/plugin-sdk"`, exports `.`, `./schema`, `./host`, `./client`, `./schemas/heph-plugin.v1.schema.json`, dependencies: `@heph/protocol`, `zod`), `tsconfig.json`, and `tsconfig.build.json` matching `packages/protocol/`.
- [ ] **Step 2: Write failing unit tests in `packages/plugin-sdk/src/plugin-sdk.test.ts`**
  Test:
  1. Valid `heph-plugin.json` (`kind: "theme"`, `"ui"`, `"host"`, `"mcp"`, `"hybrid"`) passes `HephPluginManifestSchema.parse()`.
  2. Unsupported `apiVersion: 2`, path traversal in `themes[].path` (`../../etc/passwd`) or `host` (`../x.js`), invalid `id` (`Bad/Id`), and `kind: "theme"` without `themes[]` are rejected.
  3. `HephThemeFileSchema` accepts valid hex/rgb/rgba/hsl/oklch/`light-dark(...)` colors for allowlisted `@heph/ui` tokens (`--bg-canvas`, `--bg-surface`, `--ink-primary`, `--accent-bg`, etc.) and xterm.js ANSI 16 colors, and rejects unknown CSS properties and CSS injection strings (`url(x)`, `@import`, `}; body{`, `;`, `expression(1)`, `var(--x)`).
  4. `HephCatalogSchema` validates v1 `heph-catalog.json` entries with `repo`, `ref`, `path`, `previewColors`.
- [ ] **Step 3: Implement `schema.ts`, `host.ts`, `client.ts`, `index.ts`, and `schemas/heph-plugin.v1.schema.json`**
  Implement exact allowlists matching `packages/ui/src/tokens.css` and `xterm.js` `ITheme`, strict `isSafeCssTokenValue()`, Zod schemas, host/client SDK types, and commit the matching JSON Schema file at `packages/plugin-sdk/schemas/heph-plugin.v1.schema.json`.
- [ ] **Step 4: Run SDK tests, typecheck, and boundary check**
  Run: `pnpm --filter @heph/plugin-sdk build && pnpm --filter @heph/plugin-sdk test && pnpm check:boundaries`
  Expected: All SDK tests PASS, `0 violations`.

---

### Task 3: Host Runtime — `ctx.storage`, Native Manifest Loader, Hot-Applied Themes, Subdirectory Installer & Node SDK Hook

**Files:**
- Create: `packages/kernel/src/storage.ts`
- Modify: `packages/kernel/src/seams.ts`
- Modify: `packages/kernel/src/context.ts`
- Modify: `packages/kernel/src/plugin-manager.ts`
- Modify: `packages/kernel/src/kernel.test.ts`
- Create: `packages/daemon/src/sdk-loader-hook.ts`
- Create: `packages/daemon/src/theme-loader.ts`
- Modify: `packages/daemon/src/plugin-resolver.ts`
- Modify: `packages/daemon/src/discover.ts`
- Modify: `packages/daemon/src/server.ts`
- Modify: `packages/daemon/src/ws-hub.ts`
- Modify: `packages/daemon/src/daemon.test.ts`

**Interfaces:**
- Consumes: `@heph/plugin-sdk/schema`, `@heph/plugin-sdk/host`
- Produces:
  - `createPluginStorage(homeDir: string, pluginId: string): PluginStorage` (scoped to `<homeDir>/plugin-data/<pluginId>/`, traversal-guarded, atomic `0o600` JSON read/write/delete)
  - `PluginManager` returning `{ ..., requiresRestart: boolean }` (`false` for pure-data `kind: "theme"` plugins)
  - Daemon RPC `theme.list` -> `{ themes: ResolvedPluginTheme[] }`
  - Daemon WS notification `{ type: "plugins.themesChanged" }` on hot theme install/enable/disable/remove
  - Native plugin installer supporting local path, `npm:<pkg>`, GitHub repo root, and GitHub subdirectory (`github:<owner>/<repo>/<subdir>@<ref>` or catalog `{ repo, ref, path }`)
  - Default Discover catalog source `https://raw.githubusercontent.com/heph-ie/heph-plugins/main/heph-catalog.json`
  - Node `registerHooks` resolver for `@heph/plugin-sdk` and `@heph/plugin-sdk/*`

- [ ] **Step 1: Write failing tests for `ctx.storage` & pure-data theme hot-apply in `packages/kernel/src/kernel.test.ts`**
  Assert: `storage.writeJson("cfg", { a: 1 })` persists atomically under `<homeDir>/plugin-data/<pluginId>/cfg.json`, `resolvePath("../escape")` throws, and pure-data `kind: "theme"` plugin add/enable/disable/remove returns `requiresRestart: false`.
- [ ] **Step 2: Implement `packages/kernel/src/storage.ts` and wire `storageFor(pluginId)` + `requiresRestart` in `packages/kernel/src/{context,plugin-manager,seams}.ts`**
  Bind per-plugin `ctx.storage` when mounting each native host plugin fiber; allow `PluginChangeResult.requiresRestart` to be `false` for pure-data `kind: "theme"` plugins.
- [ ] **Step 3: Write failing tests in `packages/daemon/src/daemon.test.ts`**
  Test:
  1. Native `heph-plugin.json` (and `package.json#heph` `apiVersion: 1`) resolution; invalid/legacy folder in `~/.heph/plugins/` does not crash daemon and reports clear error status.
  2. `theme.list` RPC returns validated themes from enabled pure-data theme plugins immediately after `plugin.install` (with `requiresRestart: false`, `pendingRestart: false`, and WS `plugins.themesChanged` event), and removes them immediately on `plugin.remove` without restart.
  3. Malicious theme JSON with CSS injection fails validation and is omitted from `theme.list` with plugin health error.
  4. GitHub subdirectory install (`github:owner/repo/plugins/foo@main` and catalog `{ repo, ref, path }`) installs cleanly and rejects `..` path traversal.
  5. External host plugin outside monorepo importing `@heph/plugin-sdk/host` resolves via `sdk-loader-hook.ts`.
  6. `heph-catalog.json` v1 parsing and Discover default source `heph-official`.
- [ ] **Step 4: Implement `theme-loader.ts`, `sdk-loader-hook.ts`, and update `plugin-resolver.ts`, `discover.ts`, `server.ts`, `ws-hub.ts`**
  Simplify `plugin-resolver.ts` and `discover.ts` to native `heph-plugin.json` / `heph-catalog.json` v1 (removing dead third-party adapter hooks); skip `npm install` for zero-dependency / pure-data `kind: "theme"` plugins; wire `theme.list` RPC, `plugins.themesChanged` WS broadcast, and `sdk-loader-hook.ts`.
- [ ] **Step 5: Verify kernel & daemon tests**
  Run: `pnpm --filter @heph/kernel test && pnpm --filter @heph/daemon test && pnpm typecheck && pnpm check:boundaries`
  Expected: All tests PASS, `0 violations`.

---

### Task 4: Workbench UI — Browser Import Map Runtime, Readonly `workbench` Context, Color Theme Engine & Appearance Picker

**Files:**
- Create: `plugins/workbench-ui/public/runtime/react.js`
- Create: `plugins/workbench-ui/public/runtime/react-jsx-runtime.js`
- Create: `plugins/workbench-ui/public/runtime/react-dom.js`
- Create: `plugins/workbench-ui/public/runtime/react-dom-client.js`
- Create: `plugins/workbench-ui/public/runtime/heph-ui.js`
- Create: `plugins/workbench-ui/public/runtime/lucide-react.js`
- Create: `plugins/workbench-ui/public/runtime/heph-plugin-sdk-client.js`
- Modify: `plugins/workbench-ui/index.html` (add `<script type="importmap">`)
- Create: `plugins/workbench-ui/src/lib/color-themes.ts`
- Create: `plugins/workbench-ui/src/lib/color-themes.test.ts`
- Modify: `plugins/workbench-ui/src/lib/preferences.ts` (add `colorTheme: string`, default `"default"`)
- Modify: `plugins/workbench-ui/src/client-kernel.ts` (expose `ctx.workbench: ReadonlyWorkbenchReader`)
- Modify: `plugins/workbench-ui/src/main.tsx` (populate `window.__HEPH_RUNTIME__` with full `lucide-react` + `@heph/ui` + React + SDK helpers; wire `ctx.workbench` + `color-themes.ts` + `plugins.themesChanged` WS refresh)
- Modify: `plugins/workbench-ui/src/rpc-client.ts` (add `theme.list` helper + `requiresRestart` typing)
- Modify: `plugins/workbench-ui/src/app-context.tsx` (expose `availableColorThemes`, `colorTheme`, `setColorTheme`, `activeTerminalTheme`)
- Modify: `plugins/workbench-ui/src/components/TerminalDrawer.tsx` (merge `activeTerminalTheme` with `resolveTerminalTheme`)
- Modify: `plugins/workbench-ui/src/views/SettingsPreferencesView.tsx` (add **Color Theme / 配色主题** `@heph/ui` `<Select>` with color preview dots)
- Modify: `plugins/workbench-ui/src/views/SettingsDiscoverTab.tsx` & `SettingsPluginsView.tsx` (native `kind` pill, `previewColors` swatches, suppress Restart banner when `requiresRestart === false`)
- Modify: `plugins/workbench-ui/src/i18n/en.ts` & `zh-CN.ts`
- Modify: `plugins/workbench-ui/src/workbench-ui.test.tsx`, `views/discover-and-commands.test.tsx`, `views/plugins-manager.test.tsx`

**Interfaces:**
- Consumes: `theme.list` RPC, WS `plugins.themesChanged`, `@heph/plugin-sdk/client`, `@heph/plugin-sdk/schema`
- Produces:
  - Browser import map for `@heph/plugin-sdk/client`, `react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`, `@heph/ui`, `lucide-react`
  - `ctx.workbench: ReadonlyWorkbenchReader` on client Cordis context
  - `applyColorTheme(selection: string, appearance: "light" | "dark", themes: readonly ResolvedPluginTheme[]): AppliedColorTheme` managing `<style id="heph-plugin-theme">` and returning `terminalTheme`
  - **Color Theme / 配色主题** selector in `SettingsPreferencesView.tsx`

- [ ] **Step 1: Write failing unit tests in `plugins/workbench-ui/src/lib/color-themes.test.ts`**
  Test:
  1. Selecting `pair:heph.github-vscode-theme:github-default` injects light tokens in `"light"` mode and dark tokens in `"dark"` mode into `<style id="heph-plugin-theme">`.
  2. Selecting single-variant `theme:heph.github-vscode-theme:github-dark-dimmed` aligns appearance to `"dark"`; switching Appearance control to `"light"` resets `colorTheme` to `"default"` and removes `<style id="heph-plugin-theme">`.
  3. Removing the active theme from `availableColorThemes` immediately removes `<style id="heph-plugin-theme">` and reverts `terminalTheme` to `undefined` (built-in default).
  4. Unsanitized CSS tokens never make it into `<style id="heph-plugin-theme">`.
- [ ] **Step 2: Implement `color-themes.ts`, `preferences.ts` (`colorTheme`), and `TerminalDrawer.tsx` terminal theme sync**
  Persist `colorTheme` in `DevicePreferences`, apply validated CSS custom properties via `<style id="heph-plugin-theme">`, and reactively update `TerminalDrawer` `xterm.js` `options.theme` whenever `activeTerminalTheme` or `theme.mode` changes.
- [ ] **Step 3: Add browser `/runtime/*.js` import-map shims + `window.__HEPH_RUNTIME__` + `ctx.workbench`**
  Expose full `lucide-react`, `@heph/ui`, React 19, and `@heph/plugin-sdk/client` on `window.__HEPH_RUNTIME__` in `main.tsx`, wire `<script type="importmap">` in `index.html`, and provide `ctx.workbench` (`ReadonlyWorkbenchReader`) on `client-kernel.ts`.
- [ ] **Step 4: Add Color Theme picker in `SettingsPreferencesView.tsx` & update Discover/Plugins views + bilingual copy**
  Use `@heph/ui` `<Select>` (`rawSelect: 0`) for Color Theme with preview color dots; update `SettingsDiscoverTab.tsx` to show `kind` badges and `previewColors` swatches; suppress Restart daemon banner when `requiresRestart === false`.
- [ ] **Step 5: Run Workbench UI tests & UI drift check**
  Run: `pnpm --filter @core/workbench-ui test && pnpm check:ui && pnpm typecheck`
  Expected: All tests PASS, `rawSelect: 0`, `modalBackdrop: 0`.

---

### Task 5: First Official Theme Plugin (`github-vscode-theme`) & VS Code Theme Converter

**Files:**
- Create: `catalog/heph-catalog.json`
- Create: `catalog/plugins/github-vscode-theme/heph-plugin.json`
- Create: `catalog/plugins/github-vscode-theme/LICENSE`
- Create: `catalog/plugins/github-vscode-theme/themes/github-light-default.json`
- Create: `catalog/plugins/github-vscode-theme/themes/github-dark-default.json`
- Create: `catalog/plugins/github-vscode-theme/themes/github-dark-dimmed.json`
- Create: `scripts/import-vscode-theme.mjs`
- Create: `tests/import-vscode-theme.test.ts`

**Interfaces:**
- Consumes: `HephPluginManifestSchema`, `HephThemeFileSchema`, `HephCatalogSchema` from `@heph/plugin-sdk/schema`
- Produces:
  - Ready-to-publish official catalog seed (`catalog/heph-catalog.json` + `catalog/plugins/github-vscode-theme/`)
  - Reusable CLI `node scripts/import-vscode-theme.mjs <vscode-theme.json> <out-dir>`

- [ ] **Step 1: Create `catalog/plugins/github-vscode-theme/` with Primer Light Default, Dark Default, and Dark Dimmed themes + `catalog/heph-catalog.json`**
  Populate complete, WCAG-calibrated GitHub Primer token sets (all `@heph/ui` `--bg-*`, `--ink-*`, `--border-*`, `--btn-ink-*`, `--accent-*`, `--focus-ring`, `--status-*`, `--diff-*` tokens + Primer `xterm.js` 16-color ANSI terminal palettes), MIT `LICENSE` attributing `primer/github-vscode-theme`, and paired `github-default` auto light/dark switching.
- [ ] **Step 2: Write `scripts/import-vscode-theme.mjs` and `tests/import-vscode-theme.test.ts`**
  Map standard VS Code theme JSON `colors` (`editor.background`, `sideBar.background`, `editor.foreground`, `panel.border`, `button.background`, `textLink.foreground`, `terminal.ansi*`, `diffEditor.*`) into validated `HephThemeFile` JSON. Test that:
  1. `catalog/heph-catalog.json` and every file in `catalog/plugins/github-vscode-theme/` pass `HephCatalogSchema`, `HephPluginManifestSchema`, and `HephThemeFileSchema` with zero errors;
  2. `scripts/import-vscode-theme.mjs` converts sample Light & Dark VS Code theme JSONs into valid `HephThemeFile` outputs;
  3. Zero references to third-party competitor workbenches exist anywhere in `catalog/` or `scripts/`.
- [ ] **Step 3: Run catalog & importer tests**
  Run: `pnpm vitest run tests/import-vscode-theme.test.ts`
  Expected: PASS.

---

### Task 6: Native Plugin & Theme E2E Proofs, Full Workspace Verification & macOS Packaging

**Files:**
- Modify: `tests/e2e/plugin-install-proof.e2e.test.ts`
- Create: `tests/e2e/fixtures/sample-native-plugin/heph-plugin.json`
- Create: `tests/e2e/fixtures/sample-native-plugin/host.js`
- Create: `tests/e2e/fixtures/sample-native-plugin/client.js`

**Interfaces:**
- Consumes: `catalog/plugins/github-vscode-theme/`, `@heph/plugin-sdk`, browser import map, `theme.list`, `SettingsPreferencesView`
- Produces: Complete end-to-end Playwright proof replacing all retired E2E suites.

- [ ] **Step 1: Add native code plugin fixture (`tests/e2e/fixtures/sample-native-plugin/`)**
  A tiny external plugin using `heph-plugin.json` (`apiVersion: 1`, `kind: "hybrid"`), importing `@heph/plugin-sdk/host` (`ctx.storage`, `ctx.commands`, `ctx.rpc`) and `@heph/plugin-sdk/client` + `react` + `@heph/ui` (registering a `sidebarItem` + `mainView` reading `ctx.workbench`).
- [ ] **Step 2: Update `tests/e2e/plugin-install-proof.e2e.test.ts` with 2 golden native E2E tests**
  1. **`github-vscode-theme` hot-apply E2E**: serve `catalog/heph-catalog.json` in Discover → install `heph.github-vscode-theme` → assert NO Restart daemon banner appears → navigate to **Settings → Appearance** → select **GitHub Dark Default** → assert computed `--bg-canvas` is `#010409` and `--bg-surface` is `#0d1117` → switch to **GitHub Default** paired mode & toggle Light/Dark → assert live switch between `#f6f8fa`/`#ffffff` and `#010409`/`#0d1117` → select **GitHub Dark Dimmed**, then click `Light` → assert reset to `Heph Default` → uninstall plugin → assert immediate live revert without daemon restart!
  2. **Native hybrid code plugin E2E**: install `sample-native-plugin` → click **Restart daemon** → verify `sidebarItem` / `mainView` / `ctx.storage` / `ctx.commands` work end-to-end → remove cleanly!
- [ ] **Step 3: Run full verification suite & macOS packaging**
  Run: `pnpm lint && pnpm typecheck && pnpm check:boundaries && pnpm check:ui && pnpm test && pnpm build && pnpm test:e2e && pnpm package:mac`
  Expected: Every command exits 0 with 0 failures and 0 boundary/UI violations.
