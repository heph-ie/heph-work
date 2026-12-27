# Heph Work Native Plugin SDK v1 & First-Party Theme Plugin Design

> **Date**: 2026-12-27  
> **Status**: Draft (awaiting user approval)  
> **Scope**: Remove the obsolete compatibility layer, solidify Heph Work's native plugin interface (`@heph/plugin-sdk` + `heph-plugin.json` v1 + official catalog protocol), add declarative theme plugin support, and ship `github-vscode-theme` as the first official plugin.

---

## 1. Intent & Why

Heph Work is a local-first, ACP-First multi-agent workbench built around a small Cordis microkernel (`packages/kernel` + `plugins/workbench-ui`). Earlier iterations added an isolated third-party compatibility layer to run external ecosystem plugins. Real-world testing showed that chasing an evolving external runtime is a high-maintenance, low-predictability tax: third-party plugins assume private host internals (`credentials`, `workingDirectory`, arbitrary HTML mutation, private RPC gateways) and clutter Discover with thousands of unverified entries.

Meanwhile, our own native extension seams (`packages/kernel/src/seams.ts`: 496 LOC; `plugins/workbench-ui/src/client-kernel.ts`: 342 LOC) plus generic plugin health reporting, discovery, and one-click daemon restart are already cleanly isolated and ready to serve a curated first-party plugin ecosystem (`heph-ie/heph-plugins`).

This design makes a clean break:
1. **Delete the obsolete compatibility plugin** and all third-party compatibility shims/fixtures in one clean sweep (keeping every generic improvement in `packages/*`, `apps/desktop/*`, and `plugins/workbench-ui/*`).
2. **Publish a minimal, stable native plugin contract (`@heph/plugin-sdk` + `heph-plugin.json` v1)** so first-party and user-authored plugins (themes, compute integrations, literature tools, custom panels, MCP bundles) can be built cleanly outside the core monorepo.
3. **Ship declarative Theme Plugins as the first native plugin archetype**, validated end-to-end with **`github-vscode-theme`** (GitHub Primer Light Default, Dark Default, and Dark Dimmed palettes).

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Remove the obsolete compatibility plugin, dedicated tests, fixtures and docs.
- Expose a clean, versioned `@heph/plugin-sdk` package and `heph-plugin.json` v1 JSON Schema.
- Add the two missing core native runtime capabilities needed by real plugins:
  1. Per-plugin isolated storage (`ctx.storage`),
  2. Readonly client `workbench` state subscription (`workspace`, `channel`, `thread`, `turns`, `locale`, `theme`).
- Support declarative, zero-JS **Theme Plugins** (`kind: "theme"` or `themes[]` in `heph-plugin.json`) that safely override `@heph/ui` CSS tokens and `xterm.js` terminal palettes, selectable in **Settings → Appearance** (`SettingsPreferencesView.tsx`).
- Support an official curated plugin catalog (`heph-catalog.json` hosted in `heph-ie/heph-plugins`) including **subdirectory installation from GitHub repos**, and ship `github-vscode-theme` as the first official plugin + a VS Code theme converter CLI (`scripts/import-vscode-theme.mjs`).

### Non-Goals
- No iframe sandboxing or multi-process worker isolation for untrusted third-party code in v1 (see Approaches below).
- No migration script for previously installed third-party compatibility plugins in `~/.heph/plugins/` (users simply remove or ignore old incompatible folders; daemon reports them cleanly as invalid/unadopted if still present).
- No bundled research plugins (Next-Hephaestus Compute, Zotero, Experiment Tracker) inside this PR — they will be authored against this SDK afterward.

### Anti-Goals
- **No raw CSS injection**: Theme plugins may NEVER inject arbitrary `<style>` text, `url(...)`, `@import`, or selectors. Only strict allowlisted CSS custom property values are accepted.
- **No internal leakage**: External plugins must import only `@heph/plugin-sdk` (and shared runtime packages), never private `@heph/store` or `@core/workbench-ui` internals.
- **No bloated SDK**: Keep `@heph/plugin-sdk` razor-thin (types + manifest Zod schema + tiny helper wrappers), zero runtime framework lock-in beyond React 19 / `@heph/ui` / Cordis already provided by the host.

---

## 3. Approaches Considered

### Approach A (Selected): Minimal Native Cordis SDK (`@heph/plugin-sdk` + `heph-plugin.json` v1 + `heph-ie/heph-plugins`)
- **How it works**: Host plugins run as Cordis ESM modules on `HostContext`; UI plugins run as Browser ESM modules sharing the host's React 19 + `@heph/ui` + Lucide singleton across 12 typed UI slots; pure-data Theme plugins require zero JS execution and apply validated JSON token maps directly onto `@heph/ui` CSS variables and `xterm.js`.
- **Trade-offs**: Fastest authoring ergonomics, 100% visual consistency with Heph Work's neutral + Morandi UI system, zero IPC serialization overhead. Assumes official/trusted local plugins (manifest declares permissions/contributions up front before installation).

### Approach B (Rejected): Multi-Tier Sandboxed Isolation (`iframe` UI + Separate Node Worker Processes)
- **How it works**: Every UI plugin mounts inside a sandboxed `iframe` talking over `postMessage`, and host plugins run in separate Node child processes.
- **Why rejected**: Prevents sharing `@heph/ui` primitives and Tailwind tokens (every plugin must bundle its own UI framework), adds heavy IPC marshaling complexity, and solves an untrusted multi-tenant marketplace threat model that contradicts our single-user local-first, first-party plugin focus. (Note: the existing `overlay` UI slot still allows an individual plugin to embed an `iframe` voluntarily when needed.)

---

## 4. Detailed Architecture

### 4.1 Native package boundaries
- Delete the obsolete compatibility plugin and its dedicated tests and fixtures.
- Replace the third-party install proof in `tests/e2e/plugin-install-proof.e2e.test.ts` with a **native Heph plugin + native theme plugin** E2E proof.
- Update `scripts/check-dep-boundaries.mjs` & `tests/boundaries.test.ts`:
  - Reject retired packages everywhere without exemptions.
  - Enforce clean native boundaries:
    - `packages/plugin-sdk` MUST NOT depend on `@heph/store`, `@heph/daemon`, `@core/*`, or `apps/*`;
    - `packages/*` MUST NOT depend on `plugins/*` or `apps/*`.
- Update `AGENTS.md`, `README.md`, and `README-zh.md` to document `@heph/plugin-sdk`, `heph-plugin.json`, and `heph-ie/heph-plugins`.
- **Keep all generic infrastructure** already built in `packages/protocol`, `packages/kernel`, `packages/daemon`, `apps/desktop`, and `plugins/workbench-ui` (`PluginRuntimeHealth`, desktop `Restart daemon`, `UX-01` restart context persistence, 12 UI slots, Discover filters/sorting).
- Remove the `PluginAdapter` abstraction from `packages/daemon/src/plugin-resolver.ts` and `discover.ts`? **Decision (Builder Call)**: Simplify `discover.ts` / `plugin-resolver.ts` to validate native `heph-plugin.json` (and `package.json#heph`) directly without unused third-party adapter hooks, keeping the code minimal and easy to follow.

---

### 4.2 Native Plugin Manifest (`heph-plugin.json` v1)

Every native Heph plugin contains a root `heph-plugin.json` (validated against `packages/plugin-sdk/schemas/heph-plugin.v1.schema.json`). For convenience in npm packages, `package.json` may remain standard npm metadata while `heph-plugin.json` is the single authoritative Heph manifest (if `heph-plugin.json` is absent, `package.json#heph` with `apiVersion: 1` is accepted as a shorthand for simple packages).

```json
{
  "$schema": "https://raw.githubusercontent.com/heph-ie/heph-work/main/packages/plugin-sdk/schemas/heph-plugin.v1.schema.json",
  "apiVersion": 1,
  "id": "heph.github-vscode-theme",
  "name": "GitHub Themes",
  "nameZh": "GitHub 主题包",
  "version": "1.0.0",
  "description": "Official GitHub Primer Light, Dark, and Dark Dimmed color themes for Heph Work.",
  "descriptionZh": "基于 GitHub Primer 色板的官方浅色、深色与柔暗主题包。",
  "kind": "theme",
  "author": "Heph",
  "license": "MIT",
  "homepage": "https://github.com/heph-ie/heph-plugins",
  "themes": [
    {
      "id": "github-light-default",
      "label": "GitHub Light Default",
      "labelZh": "GitHub 浅色默认",
      "appearance": "light",
      "pairId": "github-default",
      "pairLabel": "GitHub Default",
      "pairLabelZh": "GitHub 默认",
      "path": "./themes/github-light-default.json"
    },
    {
      "id": "github-dark-default",
      "label": "GitHub Dark Default",
      "labelZh": "GitHub 深色默认",
      "appearance": "dark",
      "pairId": "github-default",
      "pairLabel": "GitHub Default",
      "pairLabelZh": "GitHub 默认",
      "path": "./themes/github-dark-default.json"
    },
    {
      "id": "github-dark-dimmed",
      "label": "GitHub Dark Dimmed",
      "labelZh": "GitHub 柔暗",
      "appearance": "dark",
      "path": "./themes/github-dark-dimmed.json"
    }
  ]
}
```

#### Manifest Schema Rules
- `apiVersion`: literal `1` (unknown major version fails closed with clear bilingual error `"需要更新 Heph Work 版本 / Unsupported plugin apiVersion"`).
- `id`: lowercase slug with optional publisher prefix (`^[a-z0-9][a-z0-9._-]{1,63}$`, no path separators or `..`).
- `kind`: `"theme" | "ui" | "host" | "mcp" | "hybrid"`.
  - `kind: "theme"` requires `themes[]` and forbids JS entries if declared pure-data; `kind: "mcp"` is a classification label in v1 requiring a `host` entry that registers servers via `ctx.mcpRegistry.register(...)` (declarative zero-JS `mcpServers[]` is intentionally deferred from v1 to avoid premature secret/env handling).
- `host`: optional relative ESM entry (`./dist/host.js`), validated strictly inside plugin directory.
- `client`: optional relative Browser ESM entry (`./dist/client.js`), served via authenticated `/api/client-plugins/<pluginId>/...`.
- `themes`: optional array of theme declarations (`id`, `label`, `labelZh?`, `appearance: "light" | "dark"`, optional `pairId`/`pairLabel`/`pairLabelZh`, `path` to JSON file strictly inside plugin directory, max 128 KB).
- `permissions`: optional declarative display-only metadata shown on Discover Details & Installed view (`"http"`, `"rpc"`, `"commands"`, `"mcp"`, `"storage"`, `"artifacts"`, `"gates"`, `"ui"`). In v1 (Approach A: trusted first-party & local plugins), `permissions` is validated by schema and displayed transparently before install, without runtime proxy enforcement.
- **Zero-JS Theme Plugins (Hot-Applied)**: When `kind === "theme"` and neither `host` nor `client` is set, the daemon loads and validates `themes[]` directly — no JS module is executed at all (`health = { host: "active", client: "absent", hostOnly: true, contributions: ["theme:github-light-default", ...] }`), and installing/enabling/disabling/removing it **hot-applies immediately with `requiresRestart: false`** (never interrupting active ACP runs; JS `host`/`client` plugins keep the existing daemon-restart lifecycle per Red Line #7).

---

### 4.3 Public SDK Package (`packages/plugin-sdk` → `@heph/plugin-sdk`)

A lightweight workspace package (`packages/plugin-sdk`) with minimal dependencies (`zod` + `@heph/protocol` types only):

1. **Manifest & Theme Schemas** (`@heph/plugin-sdk/schema`):
   - `HephPluginManifestSchema`, `HephThemeFileSchema`, `HephCatalogSchema`
   - `ALLOWED_THEME_CSS_TOKENS` (exact allowlist matching `packages/ui/src/tokens.css`)
   - `ALLOWED_TERMINAL_THEME_KEYS` (exact allowlist matching `xterm.js` `ITheme` keys)
   - Static JSON Schema artifact generated/committed at `packages/plugin-sdk/schemas/heph-plugin.v1.schema.json`.
2. **Host Plugin Contract** (`@heph/plugin-sdk/host`):
   - `defineHostPlugin(plugin: HephHostPlugin)`
   - `HephHostContext` typed interface covering:
     - `http`, `rpc`, `commands`, `mcpRegistry`, `artifacts`, `gates`, `clientPlugins` (existing 7 seams in `packages/kernel/src/seams.ts`)
     - **`storage: PluginStorage`** (NEW):
       - `dataDir: string` — safe per-plugin directory `<homeDir>/plugin-data/<pluginId>/` (created lazily, traversal-guarded `resolvePath(...segments)`).
       - `readJson<T>(key: string): T | undefined` / `writeJson(key: string, value: unknown): void` / `delete(key: string): void` — atomic `0o600` JSON file persistence scoped strictly inside `dataDir`.
     - `logger`, `reportHealth(update)`.
3. **Client Plugin Contract** (`@heph/plugin-sdk/client`):
   - `defineClientPlugin(plugin: HephClientPlugin)`
   - `HephClientContext` typed interface covering:
     - `ui.register(kind, spec)` for all 12 standard Workbench UI slots (`sidebarItem`, `mainView`, `inspectorTab`, `overlay`, `topbarPill`, `composerAction`, `messageRenderer`, `turnTail`, `settingsPanel`, `pluginManagerTab`, `pluginManagerDetailSection`, `pluginManagerAction`).
     - **`workbench: ReadonlyWorkbenchReader`** (NEW):
       - Stable readonly store subscriptions (`getSnapshot()` + `subscribe(fn)`) for:
         - `locale` (`"en" | "zh-CN"`),
         - `appearance` (`"light" | "dark"`),
         - `colorThemeId` (`string`),
         - `activeWorkspaceId` / `activeChannelId` / `activeThreadId`,
         - `workspaces`, `channels`, `activeTurns` (readonly snapshots).
     - `rpc.call(method, params)` (authenticated daemon RPC),
     - `runtime`: shared React 19, `@heph/ui` primitives, and `lucide-react` icons exposed via the workbench frontend runtime so client plugins never bundle a duplicate React copy.

#### External Plugin Module Resolution (Browser ESM & Node)
- **Browser client plugins**: `plugins/workbench-ui` exposes tiny static ESM bridge shims under `/runtime/` (wired via a `<script type="importmap">` in `index.html`) mapping `@heph/plugin-sdk/client`, `react`, `react/jsx-runtime`, `react-dom`, `react-dom/client`, `@heph/ui`, and `lucide-react` to the host's live singleton (`window.__HEPH_RUNTIME__`, exposing full `lucide-react` namespace + `@heph/ui` primitives). External plugins can therefore be built as standard React/TSX ESM with those packages marked `external`.
- **Node host plugins**: `packages/daemon` registers a minimal `node:module` `registerHooks` resolver mapping ONLY `@heph/plugin-sdk` and `@heph/plugin-sdk/*` to the daemon's bundled SDK copy (while plugins that inline/bundle the tiny SDK helpers continue to work identically).

---

### 4.4 Declarative Theme Plugin Engine & Appearance UI

#### Token Allowlist & Validation
A theme JSON file (`themes/<name>.json`) has the shape:
```json
{
  "schemaVersion": 1,
  "id": "github-dark-default",
  "appearance": "dark",
  "tokens": {
    "--bg-canvas": "#010409",
    "--bg-surface": "#0d1117",
    "--bg-tray": "#161b22",
    "--bg-subtle": "rgba(177, 186, 196, 0.06)",
    "--bg-bubble": "#161b22",
    "--bg-hover": "rgba(177, 186, 196, 0.1)",
    "--bg-active": "rgba(177, 186, 196, 0.16)",
    "--ink-primary": "#e6edf3",
    "--ink-secondary": "#8d96a0",
    "--ink-muted": "#7d8590",
    "--ink-placeholder": "#6e7681",
    "--border-hairline": "#30363d",
    "--border-strong": "#484f58",
    "--btn-ink-bg": "#f0f6fc",
    "--btn-ink-hover": "#d0d7de",
    "--btn-ink-fg": "#0d1117",
    "--accent-bg": "#2f81f7",
    "--accent-hover": "#58a6ff",
    "--accent-fg": "#ffffff",
    "--accent-soft": "rgba(56, 139, 253, 0.15)",
    "--accent-text": "#58a6ff",
    "--focus-ring": "rgba(47, 129, 247, 0.45)",
    "--status-run-bg": "rgba(56, 139, 253, 0.15)",
    "--status-run-fg": "#58a6ff",
    "--status-run-dot": "#2f81f7",
    "--status-warn-bg": "rgba(187, 128, 9, 0.18)",
    "--status-warn-fg": "#d29922",
    "--status-warn-dot": "#d29922",
    "--status-done-bg": "rgba(46, 160, 67, 0.18)",
    "--status-done-fg": "#3fb950",
    "--status-done-dot": "#238636",
    "--status-fail-bg": "rgba(248, 81, 73, 0.18)",
    "--status-fail-fg": "#f85149",
    "--status-fail-dot": "#f85149",
    "--status-idle-bg": "rgba(110, 118, 129, 0.18)",
    "--status-idle-fg": "#8d96a0",
    "--status-idle-dot": "#6e7681",
    "--diff-add-bg": "rgba(46, 160, 67, 0.18)",
    "--diff-add-fg": "#3fb950",
    "--diff-del-bg": "rgba(248, 81, 73, 0.18)",
    "--diff-del-fg": "#f85149"
  },
  "terminal": {
    "background": "#0d1117",
    "foreground": "#e6edf3",
    "cursor": "#2f81f7",
    "selectionBackground": "rgba(56, 139, 253, 0.3)",
    "black": "#484f58",
    "red": "#ff7b72",
    "green": "#3fb950",
    "yellow": "#d29922",
    "blue": "#58a6ff",
    "magenta": "#bc8cff",
    "cyan": "#39c5cf",
    "white": "#b1bac4",
    "brightBlack": "#6e7681",
    "brightRed": "#ffa198",
    "brightGreen": "#56d364",
    "brightYellow": "#e3b341",
    "brightBlue": "#79c0ff",
    "brightMagenta": "#d2a8ff",
    "brightCyan": "#56d4dd",
    "brightWhite": "#f0f6fc"
  }
}
```
- **CSS Value Sanitization**: Every token key MUST be in `ALLOWED_THEME_CSS_TOKENS`, and every value MUST match a strict safe color/shadow regex (hex `#rgb/#rrggbb/#rrggbbaa`, `rgb(...)`, `rgba(...)`, `hsl(...)`, `hsla(...)`, `oklch(...)`, or `light-dark(...)` composed of those — NO `{`, `}`, `;`, `url(`, `@`, `expression(`, or `var(` injection). Invalid themes are rejected with a structured plugin health error.

#### Daemon & Client Application Flow
1. **Daemon (`theme.list` RPC & Hot Reload)**:
   - Reads validated themes dynamically from every enabled plugin's `themes[]`.
   - Pure-data `kind: "theme"` plugins return `requiresRestart: false` on install/enable/disable/remove, appear immediately as `status: "active", pendingRestart: false` in `plugin.list` (suppressing the Restart daemon banner), and broadcast a lightweight WS notification (`plugins.themesChanged`) so open Workbench windows refresh `theme.list` immediately.
   - Returns `{ themes: ResolvedPluginTheme[] }` with `pluginId`, `id`, `label`, `labelZh`, `appearance`, `pairId`, `pairLabel`, `pairLabelZh`, `tokens`, `terminal`.
2. **Workbench Theme Engine (`plugins/workbench-ui/src/lib/color-themes.ts`)**:
   - Persists `colorTheme: string` in `DevicePreferences` (`"default"` by default, or `"pair:<pluginId>:<pairId>"` for paired Light/Dark switching, or `"theme:<pluginId>:<themeId>"` for a fixed variant).
   - Resolves the active theme based on `colorTheme` + current resolved appearance (`"light" | "dark"`):
     - If `colorTheme === "default"` or the selected plugin is no longer installed → removes `<style id="heph-plugin-theme">` and resets terminal theme to built-in `resolveTerminalTheme(appearance)`.
     - If `colorTheme` points to a paired pack (`pair:heph.github-vscode-theme:github-default`) → picks the matching `appearance` variant (`github-light-default` in light mode, `github-dark-default` in dark mode) and automatically switches when `System / Light / Dark` changes.
     - If `colorTheme` points to a single-variant theme (e.g. `theme:heph.github-vscode-theme:github-dark-dimmed`, `appearance: "dark"`):
       - Selecting it synchronizes `theme.mode` (`heph.theme`) to `"dark"` (so `data-theme`, `stores.themeStore`, and `workbench.appearance` stay 100% consistent with zero hidden override).
       - If the user later explicitly clicks **`Light`** (or switches to an incompatible mode) in the Appearance control while a single-variant dark theme is active, `colorTheme` gracefully resets to `"default"` (never ignoring the user's click).
   - Writes validated `--token: value;` declarations onto a dedicated `<style id="heph-plugin-theme">:root { ... }</style>` tag and exposes `activeTerminalTheme` so `TerminalDrawer.tsx` updates `xterm.js` colors live!
3. **Settings → 外观与排版 UI (`SettingsPreferencesView.tsx`)**:
   - Adds a clean **Color Theme / 配色主题** row using `@heph/ui` `<Select>` right beneath the existing Light/Dark/System selector, showing color preview dots + `"Heph Default"` + installed plugin themes (with a subtle link to Discover if no theme plugins are installed).

---

### 4.5 Official Catalog (`heph-ie/heph-plugins`) & Subdirectory Installer

1. **Catalog Format (`heph-catalog.json` v1)**:
   ```json
   {
     "version": 1,
     "updatedAt": "2026-12-27T00:00:00Z",
     "plugins": [
       {
         "id": "heph.github-vscode-theme",
         "name": "GitHub Themes",
         "nameZh": "GitHub 主题包",
         "description": "GitHub Primer Light Default, Dark Default, and Dark Dimmed themes.",
         "descriptionZh": "GitHub Primer 浅色默认、深色默认与柔暗主题包。",
         "version": "1.0.0",
         "kind": "theme",
         "repo": "https://github.com/heph-ie/heph-plugins",
         "ref": "main",
         "path": "plugins/github-vscode-theme",
         "license": "MIT",
         "author": "Heph",
         "tags": ["theme", "github", "primer"],
         "previewColors": ["#ffffff", "#0969da", "#0d1117", "#2f81f7"]
       }
     ]
   }
   ```
2. **Default Discover Source (`packages/daemon/src/discover.ts`)**:
   - Default bundled source: `{ id: "heph-official", name: "Heph Official Plugins", url: "https://raw.githubusercontent.com/heph-ie/heph-plugins/main/heph-catalog.json" }`.
   - Offline/dev fallback: if the remote catalog URL is unreachable (or before `heph-ie/heph-plugins` is published), users can add any custom catalog URL or install local plugin directories directly.
   - Discover UI badges become clean and native: `Supported / 兼容` (valid `apiVersion: 1`), `Incompatible / 不兼容` (unsupported `apiVersion` or invalid manifest), plus `kind` pill (`Theme / 主题`, `UI`, `Host`, `MCP`) and `previewColors` swatches for theme cards!
3. **Installer Subdirectory Support (`packages/daemon/src/plugin-installer.ts` / `server.ts`)**:
   - Support installing from:
     - Local directory path (`/path/to/plugin` or `file:...`),
     - npm spec (`npm:<pkg>@<ver>`),
     - GitHub repository root (`https://github.com/owner/repo`),
     - **GitHub repository subdirectory** (`github:owner/repo/plugins/foo@ref` or catalog `{ repo, ref, path }`): shallow-clones or fetches archive cleanly into a temp dir, validates `path` stays strictly inside repo root (no traversal), copies the validated subdirectory containing `heph-plugin.json` into `~/.heph/plugins/<id>/`, runs `npm install --ignore-scripts` ONLY if `package.json` has `dependencies`.
   - **Pure-data Theme Plugins**: Because `kind: "theme"` plugins have zero npm dependencies and zero host/client JS, installation is instant and does not even require running `npm install`!

---

### 4.6 First Official Plugin: `github-vscode-theme` + VS Code Theme Importer

1. **In-Repo Starter & Official Plugin Source (`catalog/plugins/github-vscode-theme/`)**:
   - Lives in `catalog/plugins/github-vscode-theme/` alongside `catalog/heph-catalog.json` (ready to mirror/publish directly to `heph-ie/heph-plugins`!) AND serves as our golden E2E acceptance plugin.
   - Attribution: MIT License, color palettes adapted directly from upstream `primer/github-vscode-theme`.
   - Contains:
     - `heph-plugin.json`
     - `LICENSE` (MIT)
     - `themes/github-light-default.json`
     - `themes/github-dark-default.json`
     - `themes/github-dark-dimmed.json`
2. **VS Code Theme Importer (`scripts/import-vscode-theme.mjs`)**:
   - Standalone zero-dependency Node script: takes a standard VS Code theme JSON (e.g. from `primer/github-vscode-theme`) and maps standard VS Code `colors` keys (`editor.background`, `sideBar.background`, `editor.foreground`, `panel.border`, `button.background`, `textLink.foreground`, `terminal.ansi*`, `diffEditor.*`) into a validated `HephThemeFile` JSON + `heph-plugin.json` scaffold!

---

## 5. Verification Plan

1. **Static & Boundary Checks**:
   - `pnpm lint`, `pnpm typecheck`, `pnpm check:boundaries` (verifying no retired dependencies anywhere AND `@heph/plugin-sdk` zero internal leakage), `pnpm check:ui` (`rawSelect: 0`, `modalBackdrop: 0`).
2. **Unit & Integration Tests**:
   - `@heph/plugin-sdk`: manifest schema validation, `apiVersion` rejection, CSS token allowlist & injection rejection (`url(...)`, `;`, `}`, `@import`).
   - `@heph/kernel` & `@heph/daemon`: `ctx.storage` isolation + traversal rejection, `theme.list` RPC, GitHub subdirectory installer, `heph-catalog.json` parsing & Discover rendering.
   - `@core/workbench-ui`: `color-themes.ts` paired light/dark switching, fallback on uninstall, `SettingsPreferencesView` Color Theme selector, `TerminalDrawer` xterm theme sync, readonly `workbench` client context.
3. **Playwright E2E (`tests/e2e/plugin-install-proof.e2e.test.ts`)**:
   - Install `catalog/plugins/github-vscode-theme` via Discover/install flow → select **GitHub Dark Default** in **Settings → Appearance** → assert computed `--bg-canvas` (`#010409`) and `--bg-surface` (`#0d1117`) apply live → switch to **GitHub Default (Auto)** and toggle light/dark → verify auto-switching between Light (`#f6f8fa` / `#ffffff`) and Dark (`#010409` / `#0d1117`) → uninstall plugin → verify clean revert to Heph Default.
   - Also keep a minimal native host+client code plugin fixture testing `ctx.storage`, `ctx.commands`, `ctx.rpc`, and `workbench` readonly subscription end-to-end.

---

## 6. Explicit Architectural Calls (Reviewable Before Implementation)

- **Zero-JS themes hot-apply**: Pure-data `kind: "theme"` plugins install, apply, and uninstall immediately (`requiresRestart: false`, live WS `plugins.themesChanged` refresh) so switching themes never interrupts active ACP agent sessions; JS `host`/`client` plugins retain the restart-required lifecycle.
- **Standard ESM authoring via browser import map + minimal Node SDK hook**: External client plugins import `react`, `@heph/ui`, `lucide-react`, and `@heph/plugin-sdk/client` normally via `/runtime/*` import-map bridges backed by the host singleton; external host plugins resolve `@heph/plugin-sdk/*` via a minimal `node:module` `registerHooks` bridge.
- **`permissions` is display-only metadata in v1**: Validated by schema and surfaced clearly before installation, with no heavy runtime capability-gating proxies in v1.
- **Single-variant theme + Light/Dark control sync**: Selecting a single-variant theme (e.g., `GitHub Dark Dimmed`) syncs `theme.mode` to that variant's appearance (`dark`); clicking the opposite appearance mode (`Light`) resets `colorTheme` back to `Heph Default` cleanly rather than ignoring the click.
- **`kind: "mcp"` is a classification label in v1**: MCP plugins register servers via a `host` entry calling `ctx.mcpRegistry.register(...)`; declarative zero-JS `mcpServers[]` is deferred.
- **Official catalog seed in-repo**: `catalog/plugins/github-vscode-theme/` + `catalog/heph-catalog.json` live in `heph-ie/heph-work` as the golden E2E acceptance plugin and ready-to-publish seed for `heph-ie/heph-plugins`.
