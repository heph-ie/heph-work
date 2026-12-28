# Heph Work Phase 1 ADE Parity Implementation Plan

**Spec**: `docs/superpowers/specs/2026-12-29-phase1-ade-parity-design.md`  
**Execution Model**: 3 Waves executed via `@Codex CLI` (`delegate_to_agent(agent_type: "codex")`) with file-disjoint parallel delegation inside each wave + Chief Architect code/test/UI QA gate between every wave.

---

## Wave 1: Core UX & Review Loop (Parallel Disjoint Tracks)

### Track 1A — Batched AI Diff Inline Annotations (`plugins/git-diff`)
- **Owned files**: `plugins/git-diff/src/*`
- **Reference**: `/Users/terenceliu/Downloads/development/ADE/orca/docs/site/content/docs/review/annotate-ai-diff.mdx`, `/Users/terenceliu/Downloads/development/ADE/t3code/docs/user/diffs.md`
- **Deliverables**:
  1. `annotations-store.ts`: reactive per-`worktreePath` annotation store backed by `sessionStorage` (`open | sent | resolved`, multi-line `startLine..endLine`, batch markdown formatter).
  2. `RichDiff.tsx`: multi-line Shift+Click range selection, multiple pinned inline comment cards (Edit / Delete / Resolve / Reopen), CJK IME guard.
  3. `DiffDrawer.tsx` & `diff.css`: per-file unresolved count pill, toolbar batch **`Send N`** (`composer.attachContext` with `submit: true`) + **`Insert`** (`submit: false`) + clear-resolved controls; bilingual `zh-CN` & `en`.
  4. Unit/integration tests in `plugins/git-diff/src/DiffDrawer.test.tsx` and `annotations-store.test.ts`.

### Track 1B — Project Worktree Config (`heph.json` & `.worktreeinclude`)
- **Owned files**: `packages/protocol/src/project-config.ts`, `packages/protocol/src/index.ts`, `plugins/worktree/src/project-config.ts`, `plugins/worktree/src/worktree-include.ts`, `plugins/worktree/src/worktree-manager.ts`, `plugins/worktree/src/index.ts`, `packages/daemon/src/settings-store.ts` (setup policy toggle), `packages/daemon/src/server.ts` (`workspace.projectConfig` RPC), `plugins/workbench-ui/src/views/SettingsWorkspacesView.tsx`
- **Reference**: `/Users/terenceliu/Downloads/development/ADE/orca/docs/site/content/docs/model/orca-yaml.mdx`, `/Users/terenceliu/Downloads/development/ADE/t3code/docs/user/t3-json.md`
- **Deliverables**:
  1. `ProjectConfigSchema` in `@heph/protocol`.
  2. `.worktreeinclude` parser + safe gitignored copier (APFS `COPYFILE_FICLONE` + budget caps + traversal/symlink/.git guards).
  3. `heph.json` loader + `sharedDirectories` linker + `setup`/`settle` shell hooks strictly outside SQLite tx with `HEPH_ROOT_PATH`, `HEPH_WORKTREE_PATH`, `HEPH_WORKSPACE_NAME`.
  4. `workspace.projectConfig` RPC + compact config indicator & setup policy toggle (`auto`/`skip`) in `SettingsWorkspacesView`.
  5. Comprehensive tests in `plugins/worktree/src/project-config.test.ts` & `worktree.test.ts`.

### Track 1C — Unified `⌘K` Command Palette, `⌘P` Quick Open, Desktop Notifications & Drag-to-Composer
- **Owned files**: `apps/desktop/src/main.ts`, `apps/desktop/src/preload.cts`, `packages/daemon/src/workspace-files.ts` (`workspace.searchFiles` RPC), `plugins/files/src/FilesDrawer.tsx`, `plugins/workbench-ui/src/components/GlobalSearchModal.tsx`, `plugins/workbench-ui/src/components/ChatComposer.tsx`, `plugins/workbench-ui/src/lib/notifications.ts`, `plugins/workbench-ui/src/lib/desktop.ts`, `plugins/workbench-ui/src/lib/preferences.ts`, `plugins/workbench-ui/src/views/WorkbenchShell.tsx`, `plugins/workbench-ui/src/views/SettingsPreferencesView.tsx`, `plugins/workbench-ui/src/i18n/*`
- **Reference**: `/Users/terenceliu/Downloads/development/ADE/orca/docs/site/content/docs/model/quick-open.mdx`, `/Users/terenceliu/Downloads/development/ADE/codeg-origin` notifications
- **Deliverables**:
  1. `workspace.searchFiles` RPC in daemon.
  2. Upgraded `GlobalSearchModal.tsx` (`⌘K` unified palette + `⌘P` file mode, Needs-you + Recent/Active threads with `⌘1`-`⌘6`, prefix modes `>`/`@`/`#`, live file search opening in `heph.files`).
  3. Electron native `Notification` + click-to-navigate + macOS Dock badge & bounce + Web Notification & Web Audio chime fallback + Preferences toggles.
  4. `FilesDrawer` draggable tree rows + `preload.cts` `getPathForFile` + `ChatComposer` full drag-and-drop overlay handling workspace files, OS images, and OS files.
  5. Unit/integration tests for palette, notifications, and drag-to-composer.

### Wave 1 QA Gate
- Run `pnpm lint && pnpm typecheck && pnpm check:boundaries && pnpm check:ui && pnpm test && pnpm build && pnpm test:e2e`.
- Review diff line-by-line; send fixes back to Codex if any defect/i18n/style issue exists; commit & push Wave 1.

---

## Wave 2: Automations, Unattended To-dos & Token Usage Analytics

### Track 2A — Protocol & SQLite Schema Foundation (`packages/protocol`, `packages/store`)
- Migration v7 (`automations`, `automation_runs`, `work_todos`).
- Protocol Zod schemas (`AutomationSchema`, `AutomationRunSchema`, `WorkTodoSchema`, `UsageSummarySchema`, optional `cacheReadTokens`/`cacheWriteTokens`/`modelId` on `Turn.tokenUsage`).
- Store repositories (`automations`, `automationRuns`, `todos`, `usage.aggregate`).
- Unit tests in `packages/protocol` and `packages/store`.

### Track 2B — Bundled Plugin `plugins/automations` (`heph.automations`)
- Add `croner` dependency to `plugins/automations/package.json`.
- Host plugin: cron scheduler, precheck runner (outside DB tx), thread/worktree runner via existing RPCs, domain-event lifecycle tracker, unattended To-dos concurrency queue, full RPC suite (`automations.*`, `todos.*`).
- Client plugin: `Tasks` (To-dos) and `Automations` `sidebarItem` + `mainView` + `command` slots, bilingual `zh-CN`/`en`, monochrome + Morandi badges, `<ConfirmDialog>` deletes, CJK IME guards.
- Register in `profiles/desktop.cordis.patch.yml`, `profiles/web.cordis.patch.yml`, `profiles/headless.cordis.patch.yml`, `packages/daemon/src/plugin-resolver.ts` (if bundled plugins list is explicit) & `scripts/package-mac.mjs`.
- Full host + client tests.

### Track 2C — Bundled Plugin `plugins/usage` (`heph.usage`)
- Host plugin: `usage.summary` RPC over `store.usage.aggregate` + editable reference API pricing estimates + cache hit rate + 12-week daily heatmap buckets.
- Client plugin: `Usage` `sidebarItem` + `mainView` + `command` slots, KPI strip, pure SVG bar chart & 12-week activity heatmap, Project / Agent / Top Threads breakdown with click-to-open thread.
- Register in profiles & packaging.
- Full host + client tests.

### Wave 2 QA Gate
- Full check suite (`lint`, `typecheck`, `check:boundaries`, `check:ui`, `test`, `build`, `test:e2e`), visual/code audit, commit & push Wave 2.

---

## Wave 3: External GitHub Plugin + Scriptable `heph` CLI & Outside-Agent MCP

### Track 3A — External Plugin `heph.github` (`/Users/terenceliu/Downloads/development/heph-plugins/plugins/github`)
- Scaffold matching `web-preview` / `pdf-preview` (`heph-plugin.json`, `package.json`, `tsconfig.json`, `vite.config.ts`, `src/host.ts`, `src/client.tsx`, `src/gh.ts`, `src/*.test.ts`).
- `gh` CLI wrapper (PR list, linked branch PR, checks, failed job logs, PR comments, create PR, issues list/detail).
- Client Inspector tab + RightEdge action + attention dot for failing checks + **"Fix failing checks"**, **"Address PR comments"**, **"Create PR"**, **"Send issue to chat"**, **"Queue as To-do"**.
- Add to `heph-plugins/heph-catalog.json`, build & verify tests in `heph-plugins`.

### Track 3B — Scriptable `heph` CLI & Outside-Agent MCP (`packages/daemon`)
- `packages/daemon/src/heph-cli.ts` + `packages/daemon/src/outside-mcp.ts` + `bin.heph` in `packages/daemon/package.json`.
- Daemon discovery (`~/.heph/daemon.json` + `daemon.token` or `--url`/`--token`/env).
- `heph status`, `heph run` (piped stdin + WS streaming + `--json`), `heph automations`, `heph todos`, `heph mcp` (stdio MCP server).
- Integration tests against live in-process `startDaemon`!

### Wave 3 & Final Release QA Gate
- Full check suite on BOTH `heph-work` and `heph-plugins`.
- Commit & push both repositories.
- Build macOS app & DMG (`pnpm package:mac`), verify `codesign --verify --deep --strict` & `hdiutil verify`, install `/Applications/Heph Work.app`, install `heph.github` plugin, launch & smoke-test live (NEVER touch Legacy!).
