# Wave 3: Extract `heph.files` + `heph.open-in` & Add `filePreviewer` Seam Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Extract Workspace Files (`workspace.{listDir,listFiles,readFile}`, `GET /api/workspace-file`, and the Affect-UI multi-tab `FilesDrawer`) into `plugins/files` (`heph.files`) with a first-class `filePreviewer` extension slot for future PDF / HTML / Live Web / Notebook previewers, and extract External App Launchers (`workspace.{listExternalApps,openIn}`, `OpenInMenu`) into desktop-only `plugins/open-in` (`heph.open-in`).

**Architecture:** Expose `ctx.ui.list(kind)` / `ctx.ui.subscribe` and two new client slots (`fileAction`, `filePreviewer`) in `@heph/plugin-sdk/client` so plugins compose cleanly with each other without direct imports. `heph.files` mounts as a `keepAlive: true`, `customHeader: true`, `kind: "files"`, `priority: "builtin"`, `order: 50`, `patterns: ["heph://file/**"]` inspector tab in `ResizableInspector`, rendering `fileAction` slots in its toolbars and dispatching file previews through `filePreviewer` (`extension > builtin > fallback`) before built-in text/markdown/image/binary views. `heph.open-in` contributes `projectMenuItem` (for `Sidebar`) and `fileAction` (for `heph.files`) and is enabled only in `profiles/desktop.cordis.patch.yml`.

**Tech Stack:** TypeScript (strict, ESM `NodeNext`), pnpm workspace, Cordis, Zod, React 19, Vite, Vitest, Playwright, Biome.

**Spec:** `docs/superpowers/specs/2026-12-28-heph-plugin-architecture-v2-design.md`

## Global Constraints

- `pnpm check:boundaries`: 0 violations.
- `pnpm check:ui`: `rawSelect: 0`, `modalBackdrop: 0`.
- `pnpm lint` & `pnpm typecheck`: 0 errors.
- CJK IME guard on file filter searchbox (`isComposing || keyCode === 229 || key === "Process"`).
- Symlink/path-traversal containment preserved across `workspace.listDir`, `workspace.listFiles`, `workspace.readFile`, `GET /api/workspace-file`, and `workspace.openIn`.
- No competitor brand mentions in code, comments, or tests.

## Review Focus

1. **`keepAlive: true` tab state preservation across `openResource` updates:** Opening `README.md`, then clicking a second file link `src/a.ts` via `openResource("heph://file/src/a.ts", { path: "src/a.ts", line: 2 })` MUST NOT unmount `heph.files`; both tabs remain open and the expanded directory tree is preserved. -> Covered by Task 1 & Task 2 tests.
2. **Streaming `206 Range` and symlink containment on `GET /api/workspace-file`:** `heph.files` serves `/api/workspace-file` via `HttpRouteResponse.filePath`, rejects path traversal and symlink escapes with 403/404, and supports `Range` requests (`206 Partial Content`) ready for future `pdfjs-dist` previewers. -> Covered by Task 2 tests.
3. **`filePreviewer` takeover & fallback inside `heph.files`:** Registering an `extension` `filePreviewer` with `patterns: ["*.pdf"]` renders inside `heph.files`'s floating tab when opening a `.pdf` file, and disposing that plugin falls back cleanly to the built-in binary card. -> Covered by Task 2 tests.
4. **3-Profile isolation (`desktop` vs `web` vs `headless`):** `desktop` mounts `heph.files` + `heph.open-in`; `web` mounts `heph.files` WITHOUT `heph.open-in` (`workspace.openIn` unregistered, zero broken external-app buttons in Sidebar or Files); `headless` mounts neither. -> Covered by Task 5 tests.
5. **Packaged macOS `.app` parity & visual check:** `apps/desktop/release/Heph Work.app/Contents/Resources/runtime/plugins/{files,open-in}/heph-plugin.json` and `dist/` are staged cleanly, and the Affect-UI 46px floating pill Files header + right-edge `[>_] [◫] [⚙]` clearance remain pixel-identical in light and dark mode. -> Covered by Task 5 & Task 6 verification.

---

### Task 1: Add `fileAction` / `filePreviewer` Slots, `ctx.ui.list/subscribe`, and `keepAlive` Param Stability

**Files:**
- Modify: `packages/plugin-sdk/src/client.ts`, `packages/plugin-sdk/src/plugin-sdk.test.ts`
- Modify: `plugins/workbench-ui/src/main.tsx` (expose `ui.list` & `ui.subscribe` on `HephClientContext`)
- Modify: `plugins/workbench-ui/src/components/ResizableInspector.tsx` (`PluginInspectorPane` keeps `keepAlive: true` plugins mounted across `params` updates and uses `flex min-h-0 flex-1 flex-col overflow-hidden`)
- Test: `plugins/workbench-ui/src/views/discover-and-commands.test.tsx`

### Task 2: Create `plugins/files` (`heph.files`) Hybrid Plugin

**Files:**
- Create: `plugins/files/{package.json,tsconfig.json,tsconfig.build.json,vite.config.ts,heph-plugin.json}` (`id: "heph.files"`, `kind: "hybrid"`, `host: "dist/host.js"`, `client: "dist/client.js"`, `styles: ["dist/client.css"]`, `permissions: ["rpc", "http", "ui"]`)
- Create: `plugins/files/src/{path-safety.ts,fs-walk.ts,host.ts,host.test.ts}` (registers `workspace.listDir`, `workspace.listFiles`, `workspace.readFile`, `GET /api/workspace-file` returning `{ status: 200, headers, filePath }`, resolving roots via `ctx.rpc.dispatch("workspace.resolveRoot", ...)`)
- Create: `plugins/files/src/{client.tsx,FilesDrawer.tsx,markdown.tsx,files.css,FilesDrawer.test.tsx}` (registers `inspectorTab` `kind: "files"`, `priority: "builtin"`, `order: 50`, `keepAlive: true`, `customHeader: true`, `patterns: ["heph://file/**"]`, renders `fileAction` slots in tree/preview toolbars, resolves `filePreviewer` slots before built-in text/markdown/image/binary renderers, subscribes to `ctx.inspector` for `openResource` updates without unmounting)

### Task 3: Create `plugins/open-in` (`heph.open-in`) Desktop Hybrid Plugin

**Files:**
- Create: `plugins/open-in/{package.json,tsconfig.json,tsconfig.build.json,vite.config.ts,heph-plugin.json}` (`id: "heph.open-in"`, `kind: "hybrid"`, `host: "dist/host.js"`, `client: "dist/client.js"`, `styles: ["dist/client.css"]`, `permissions: ["rpc", "ui"]`)
- Create: `plugins/open-in/src/{external-apps.ts,host.ts,host.test.ts,client.tsx,OpenInMenu.tsx,open-in.css,client.test.tsx}` (Host registers `workspace.listExternalApps` and `workspace.openIn` resolving root via `workspace.resolveRoot` + symlink containment; Client registers `projectMenuItem` for `Sidebar` and `fileAction` for `heph.files`)

### Task 4: Remove Hardcoded Files & Open-In Implementations from `@heph/daemon` & `@core/workbench-ui`

**Files:**
- Modify: `packages/daemon/src/{server.ts,workspace-files.ts,fs-browse.ts,daemon.test.ts}` (keep only `containedPath`/`openRegularFile`/`resolveWorkspaceRoot` for `workspace.resolveRoot` & `session-import.ts`, and `listDirectories` for `fs.listDirs`; delete `packages/daemon/src/external-apps.ts` and remove hardcoded `workspace.{listDir,listFiles,readFile,listExternalApps,openIn}` and `/api/workspace-file`)
- Delete: `plugins/workbench-ui/src/components/{FilesDrawer.tsx,FilesDrawer.test.tsx,OpenInMenu.tsx}`
- Modify: `plugins/workbench-ui/src/{components/ResizableInspector.tsx,components/RightEdgeChrome.tsx,components/Sidebar.tsx,components/Sidebar.test.tsx,views/WorkbenchShell.tsx,routes.ts,app-context.tsx,workbench-ui.test.tsx}` (route `workspace.openFile` and `[◫]` through `ui.inspector.openResource("heph://file/...", ...)` / `ui.inspector.openTab("files", ...)`; remove hardcoded `files` branch & `useOpenInItems` import)

### Task 5: Wire 3-Profile Matrix (`desktop` / `web` / `headless`) & Full Verification

**Files:**
- Modify: `profiles/desktop.cordis.patch.yml` (add `heph.files` + `heph.open-in`), `profiles/web.cordis.patch.yml` (add `heph.files` ONLY, no `heph.open-in`)
- Modify: `packages/daemon/src/daemon.test.ts` (3-profile isolation matrix test) & `tests/e2e/{fixtures/daemon-harness.ts,daily-driver.e2e.test.ts}`
- Verify all 8 commands (`lint`, `typecheck`, `check:boundaries`, `check:ui`, `test`, `build`, `test:e2e`, `package:mac`).

### Task 6: Independent Review, Visual Verification & Desktop Reinstall

- Independent read-only `@Codex CLI` audit covering Review Focus #1–#5.
- Live light + dark Playwright screenshot verification of Affect-UI floating pill `Files` header, `Open in...` menu, `Diff`, and `Terminal` with zero console errors.
- Install freshly packaged `/Applications/Heph Work.app` cleanly with `env -u TMPDIR` (never touching `Heph Work Legacy.app`).
