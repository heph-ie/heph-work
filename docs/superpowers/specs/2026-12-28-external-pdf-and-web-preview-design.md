# External PDF & Web Preview Plugins Architecture Design

**Date:** 2026-12-28  
**Status:** Approved for parallel implementation  
**Repositories:**
- Core platform: `heph-ie/heph-work` (`/Users/terenceliu/Downloads/development/codeg`)
- External plugin catalog: `heph-ie/heph-plugins` (`/Users/terenceliu/Downloads/development/heph-plugins`)

---

## 1. Goal & Non-Negotiable Boundary

Ship **`heph.pdf-preview`** and **`heph.web-preview`** as **100% external UI plugins (`kind: "ui"`)** maintained and distributed via `heph-ie/heph-plugins` and installable from **Settings → Plugins & MCP → Discover**.

**Hard boundary:**
- `heph-work` MUST NOT bundle `pdfjs-dist`, browser toolbars, profile selectors, preview UI state, or preview plugin IDs.
- `heph-work` exposes ONLY two generic, plugin-agnostic core seams:
  1. **`composer.attachContext`** (generic structured context + file attachment action on `ChatComposer`, reusable by PDF excerpts, DOM selections, terminal output, charts, and research citations).
  2. **`ctx.desktop?.browser`** (optional Electron `WebContentsView` capability with logical persistent partitions, Chromium UA mode, trusted isolated element picking + cropped PNG capture, and user-mediated native browser cookie migration).

---

## 2. Core Seams in `heph-work` (Track 1)

### 2.1 SDK Contract (`packages/plugin-sdk/src/schema.ts`, `client.ts`)

Add permissions to `HephPluginPermissionSchema` (and `schemas/heph-plugin.v1.schema.json`):
- `"desktop.browser"` — mount and navigate isolated desktop browser views & persistent profiles.
- `"desktop.browser.inspect"` — invoke user-initiated `pickElement()` with cropped screenshot capture.

Extend `HephClientContext` (`packages/plugin-sdk/src/client.ts`):
```ts
export interface ComposerContextInput {
  target?: { workspaceId: string; threadId?: string }
  title: string
  text: string
  files?: File[]
}

export interface BrowserState {
  url: string
  title: string
  canGoBack: boolean
  canGoForward: boolean
  loading: boolean
}

export interface ElementSelection {
  pageUrl: string
  pageTitle?: string
  tagName: string
  selector: string
  componentName?: string
  source?: { file: string; line?: number; column?: number }
  htmlPreview?: string
  styles?: Record<string, string>
  screenshot?: Blob
}

export interface ProfileMigrationResult {
  status: "completed" | "cancelled" | "unsupported"
  browser?: string
  importedCount?: number
}

export interface DesktopBrowserView {
  navigate(url: string): Promise<void>
  back(): Promise<void>
  forward(): Promise<void>
  reload(): Promise<void>
  stop(): Promise<void>
  setVisible(visible: boolean): void
  subscribe(listener: (state: BrowserState) => void): () => void
  pickElement(): Promise<ElementSelection | null>
  dispose(): void
}

export interface DesktopBrowserService {
  mount(
    container: HTMLElement,
    options?: {
      profileId?: string
      persistent?: boolean
      userAgentMode?: "default" | "chromium"
    },
  ): Promise<DesktopBrowserView>
  requestProfileMigration(
    profileId: string,
    options?: { siteHost?: string },
  ): Promise<ProfileMigrationResult>
  clearProfile(profileId: string): Promise<void>
}
```
Exposed as optional `ctx.desktop?.browser?: DesktopBrowserService` (undefined in pure Web mode so external plugins cleanly degrade to sandboxed `<iframe>`).

### 2.2 Generic Composer Context Attachment (`plugins/workbench-ui`)

- Register `"composer.attachContext"` in `ChatComposer.tsx` (alongside existing `"composer.insertText"`).
- Reserve core `"composer.*"` and `"workbench.*"` actions in `resource-registry.ts` so third-party plugins cannot hijack or overwrite them.
- On `composer.attachContext`:
  - Validates target thread (when specified) matches active thread and composer is writable.
  - Uploads any attached `files` through the existing `uploadFile` attachment endpoint (never inlining large base64 into RPC JSON).
  - Adds a removable **Context Chip** (`title` + preview tooltip) to the draft composer state and includes the quoted reference text on send (NEVER auto-submits; user can inspect or delete before sending).

### 2.3 Electron Thin Browser Service (`apps/desktop/src/`)

- **`apps/desktop/src/browser-service.ts`**:
  - Creates Electron `WebContentsView` children on `mainWindow.contentView` with bounds sync (`ResizeObserver` + layout sync from renderer adapter) and automatic cleanup on view dispose, window reload, or daemon switch.
  - Logical `profileId` maps strictly inside Electron to `persist:heph-browser-<sha256-prefix>` (or ephemeral non-persistent partition when `persistent: false`), completely separate from the workbench's daemon cookie session (RFC 6265 port-sharing protection).
  - Guest `webPreferences`: `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true`, preload pointing to `browser-guest.cjs`.
  - Navigation policy: allow `http:` and `https:` only; block navigation to the workbench/daemon origin; deny unexpected popups (route external links safely or block), downloads, and ambient permissions by default.
  - Chromium UA mode: derives reduced Chrome UA string from `process.versions.chrome` (stripping `Electron/` and app name).
- **`apps/desktop/src/browser-guest.cts`** (Trusted isolated guest preload):
  - Idle until main process starts a single short-lived `pickElement()` session.
  - Renders Shadow DOM highlight box (`pointer-events: none` highlight + capture-phase click/Escape listeners).
  - Hit-testing: recursive Shadow DOM `pickElementAtPoint(scope, x, y, isExcluded)`.
  - Extraction:
    - Sanitized `pageUrl` (strip userinfo and sensitive query keys like `token`/`key`/`auth`/`code`).
    - Unique CSS `selector` (skipping hashy classes, verified with `querySelectorAll(sel).length === 1`).
    - Sanitized `htmlPreview` (strip `<script>`, inline event handlers, password/secret inputs, ≤ 4000 chars).
    - Curated non-default computed `styles`.
    - Lightweight main-world React Fiber metadata (`contextBridge.executeInMainWorld` reading `__reactFiber$` / `__reactInternalInstance$` up to 35 frames, filtering wrapper components, reading `_debugSource` `fileName:line:col` with bundler prefixes stripped; gracefully returns `undefined` on non-React pages).
  - Clean cropped screenshot: hide overlay → wait one paint frame → `webContents.capturePage()` → HiDPI `image.crop(rect).toPNG()` → restore overlay.
- **Native Profile Migration (`apps/desktop/src/browser-cookie-migration.ts`)**:
  - Main-process ONLY; NEVER returns raw cookies to plugins, renderer, or daemon RPC.
  - Detects installed Chromium browsers (Chrome, Arc, Brave, Edge) and their profiles.
  - Prompts user with native Electron `dialog.showMessageBox` confirming source browser + destination Heph profile (+ optional `siteHost` filter).
  - Atomically copies `Cookies` + `-wal` + `-shm` to a temp snapshot (works even while Chrome is running!), reads via `node:sqlite` (`DatabaseSync` read-only), decrypts macOS `v10` via `security find-generic-password` + `PBKDF2-SHA1` + AES-128-CBC (stripping Chromium 127+ 32-byte `SHA256(host_key)` prefix when schema ≥ 24), skips Google device-bound cookies, writes directly into `session.fromPartition(partition).cookies.set(...)` + `flushStore()`, cleans up snapshot in `finally`, and returns only `{ status, browser?, importedCount? }`.

---

## 3. External Plugin 1: `heph.pdf-preview` (`heph-plugins`, Track 2)

- **Location:** `heph-ie/heph-plugins/plugins/pdf-preview/`
- **Manifest:** `id: "heph.pdf-preview"`, `kind: "ui"`, `apiVersion: 1`, `version: "1.0.0"`, `client: "dist/client.js"`, `styles: ["dist/client.css"]`, `permissions: ["ui"]`.
- **Slot:** `filePreviewer` (`patterns: ["*.pdf"]`, `priority: "extension"`).
- **Implementation:**
  - Bundles pinned `pdfjs-dist` into `dist/client.js` and copies matching `pdf.worker.min.mjs`, `cmaps/`, `standard_fonts/`, and `wasm/` into `dist/` (resolved via `new URL("./...", import.meta.url).href`, zero CDN, zero runtime `dependencies`).
  - Loads document via `ctx.resourceUrl(target.file.previewUrl!)` (automatically leverages daemon `206 Partial Content` Range streaming).
  - Features:
    - Virtualized page rendering with offscreen buffer canvas (no flicker on resize, HiDPI capped at 8MP).
    - Selectable `TextLayer` for copying text.
    - Clean monochrome toolbar: page indicator & jump, zoom (`-` / `%` / `+` / Fit width), find-in-PDF bar with match counter & CJK IME guard, and **"Send excerpt to chat"** button calling `composer.attachContext` (fallback `composer.insertText`).
    - Bilingual `zh-CN` / `en` UI matching Heph Work design tokens (`--bg-*`, `--ink-*`, `--border-hairline`).

---

## 4. External Plugin 2: `heph.web-preview` (`heph-plugins`, Track 3)

- **Location:** `heph-ie/heph-plugins/plugins/web-preview/`
- **Manifest:** `id: "heph.web-preview"`, `kind: "ui"`, `apiVersion: 1`, `version: "1.0.0"`, `client: "dist/client.js"`, `styles: ["dist/client.css"]`, `permissions: ["ui", "desktop.browser", "desktop.browser.inspect"]`.
- **Slots:**
  - `filePreviewer` (`id: "heph.web-preview.html"`, `patterns: ["*.html", "*.htm"]`, `priority: "extension"`): renders standalone workspace HTML inside an opaque-origin sandboxed `srcdoc` `<iframe>` (scripts OFF by default; optional user toggle enables `allow-scripts` ONLY, never `allow-same-origin`).
  - `inspectorTab` (`id: "heph.web-preview.browser"`, `kind: "browser"`, `patterns: ["heph://url/**"]`, `keepAlive: true`, `customHeader: true`, `order: 60`) + `command` (`Open Web Preview…`).
- **Dual-Mode Browser Panel:**
  - **Desktop (`ctx.desktop?.browser` available):** mounts `WebContentsView` with toolbar (Back, Forward, Reload, CJK-IME-safe URL bar, Profile selector with Default / Work / Ephemeral + `"Import cookies…"` button, `"Pick element"` crosshair button, `"Open externally"`).
  - **Web fallback (`ctx.desktop?.browser` unavailable):** sandboxed `<iframe>` + `"Open externally"` notice for framed-restricted sites.
- **DOM Selection → Chat Flow:**
  - Receives `ElementSelection` from `view.pickElement()`.
  - Shows a clean review bar/card with cropped thumbnail, component/source badge (`<Component>` + `file:line`), selector, optional user comment input (CJK IME-safe), and **"Attach to chat"** button calling `ctx.actions.invoke("composer.attachContext", { target, title, text, files })` (graceful fallback to `composer.insertText`).

---

## 5. Parallel Worktree Execution & Verification Plan

1. **Track 1 (`heph-work` main):** Implement SDK schemas/types, `composer.attachContext`, protected core actions, Electron `WebContentsView` browser service, isolated guest DOM/React picker + clean cropped screenshot, and native Chrome/Arc/Brave/Edge cookie migration + unit/integration tests.
2. **Track 2 (`heph-plugins-wt-pdf` worktree on `feat/pdf-preview`):** Set up `heph-plugins` Vite build tooling + implement & test `plugins/pdf-preview/` with committed reproducible `dist/`.
3. **Track 3 (`heph-plugins-wt-web` worktree on `feat/web-preview`):** Implement & test `plugins/web-preview/` (HTML previewer + desktop/web browser inspector + DOM selection card + profile selector) with committed reproducible `dist/`.
4. **Integration & Verification:**
   - Merge `feat/pdf-preview` and `feat/web-preview` into `heph-plugins/main`, update `heph-catalog.json` & `README.md`.
   - Run full 8-command verification + `pnpm package:mac` in `heph-work`, independent read-only `@Codex CLI` review across both repos, reinstall `/Applications/Heph Work.app`, and verify real Discover installation & live rendering of both external plugins.
