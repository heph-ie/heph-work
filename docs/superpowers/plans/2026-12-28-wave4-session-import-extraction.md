# Wave 4: `heph.session-import` Project-Scoped Hybrid Plugin Extraction Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extract local CLI session scanning and import out of core `packages/daemon` and `plugins/workbench-ui` into a standalone desktop-only hybrid plugin `heph.session-import` (`plugins/session-import/`) that scans strictly per-project (including linked Git worktrees) across **Claude Code**, **Codex**, **OpenCode (v1 & v2)**, and **Antigravity**, preserves native external session IDs for ACP resumption, and exposes project-level menu & command-palette entry points.

**Architecture:** Core exposes one narrow, permission-gated `thread.importTranscript` RPC (requiring manifest permission `"import"`) and a `"workbench.hydrate"` client action so sandboxed plugins can persist imported transcripts without direct SQLite access. `heph.session-import` owns all provider-specific transcript scanners (`claude`, `codex`, `opencode`, `antigravity`), path/worktree matching, in-process concurrency locking, `ctx.storage`-backed import ledger reconciliation against live threads, and the project-scoped `overlay` modal wired via `projectMenuItem` and `command` UI slots.

**Tech Stack:** TypeScript (strict ESM `NodeNext`), Node.js `>= 22.19.0` (`node:sqlite` `DatabaseSync`, `node:zlib` zstd support, `node:fs/promises`), Cordis, `@heph/plugin-sdk`, `@heph/ui`, React 19, Vite, Vitest, Playwright, Biome.

**Spec:** `docs/superpowers/specs/2026-12-28-heph-plugin-architecture-v2-design.md` (§2 Profile Matrix, §3 Hybrid Plugin Contract, §5 Wave 4 `heph.session-import`), refined with per-project scoped scanning and support for OpenCode v1/v2 and Antigravity.

## Global Constraints

- `packages/*` MUST NEVER import from `plugins/*` or `apps/*`; `packages/plugin-sdk` MUST NEVER import from `@heph/store` or `@heph/daemon` (`pnpm check:boundaries` = 0 violations).
- Sandboxed plugins (`heph.session-import`) MUST NEVER bypass `createSandboxedHostContext` or receive raw `HephStore` access; manifest permissions are strictly `["rpc", "storage", "import", "ui"]`.
- `profiles/desktop.cordis.patch.yml` enables `heph.session-import`; `profiles/web.cordis.patch.yml` and `profiles/headless.cordis.patch.yml` MUST NOT enable it.
- All text inputs MUST guard CJK IME composition (`isComposing || keyCode === 229 || key === "Process"`).
- `pnpm check:ui` MUST stay at `rawSelect: 0`, `modalBackdrop: 0`.
- Zero mentions of forbidden package or competitor workbench names in code, comments, tests, or UI copy.
- Bilingual `zh-CN` / `en` UI copy matching workbench conventions; 90% monochrome surfaces + hairline borders.

## Review Focus

1. **Path & Worktree Scope Isolation:** Scanning project A (including its active Git worktrees) MUST NEVER return sessions from unrelated project B, sibling-prefix paths (e.g. `/repo` vs `/repo-2`), or symlink-escaped paths; relative/canonical normalization must match macOS `/var` ↔ `/private/var` symlinks cleanly.
2. **Idempotent Import, Deleted-Thread Reconciliation & Concurrency Guard:** Importing the same `(source, externalSessionId)` twice or clicking concurrently MUST NOT create duplicate channels/threads; if the user deletes an imported channel/thread in Heph Work, the next scan MUST flip that session back from `"imported"` to `"new"` so it can be re-imported cleanly.
3. **OpenCode v1 & v2 + Large/Corrupt Transcript Resilience:** The OpenCode scanner MUST read real OpenCode v2 (`session_v2` / `session_message` / `session_part`) AND v1 (`session` / `message` / `part`) read-only via `node:sqlite`, gracefully return `[]` when `opencode.db` is missing or unreadable, skip synthetic/subagent/archived rows, and handle malformed JSONL lines or multi-MB Claude/Codex transcripts via bounded streaming reads without OOM.
4. **Permission Sandbox & Core Boundary:** A plugin WITHOUT `"import"` permission MUST be rejected when calling `ctx.rpc.dispatch("thread.importTranscript", ...)`; `thread.importTranscript` MUST persist channel, thread, messages, and `member_sessions.acp_session_id` atomically in a single SQLite transaction.
5. **3-Profile Isolation & Zero Core Remnants:** `packages/daemon` and `plugins/workbench-ui` MUST have zero hardcoded `SessionImportModal` / `sessionImport.list` / `sessionImport.import` / `sidebar-import-session` code; `desktop` profile mounts `heph.session-import` in `projectMenuItem` + `command`, while `web` and `headless` expose neither RPCs nor UI entries, and `pnpm package:mac` bundles `plugins/session-import/{heph-plugin.json,dist/}`.

---

### Task 1: Core & SDK Seams (`import` permission, `thread.importTranscript`, `workbench.hydrate`)

**Files:**
- Modify: `packages/plugin-sdk/src/schema.ts`
- Modify: `packages/plugin-sdk/src/plugin-sdk.test.ts`
- Modify: `packages/kernel/src/context.ts`
- Modify: `packages/kernel/src/kernel.test.ts`
- Modify: `packages/daemon/src/server.ts`
- Modify: `packages/daemon/src/daemon.test.ts`
- Modify: `plugins/workbench-ui/src/main.tsx`
- Modify: `plugins/workbench-ui/src/views/discover-and-commands.test.tsx`

**Interfaces:**
- Produces:
  - `HephPluginPermissionSchema` includes `"import"`.
  - `createSandboxedHostContext`: allows `ctx.rpc.dispatch("thread.importTranscript", params)` if and only if `permissions.has("import")`.
  - Core RPC `thread.importTranscript`:
    ```ts
    input: {
      workspaceId: string
      providerId: "claude-code" | "codex" | "opencode" | "antigravity" | string
      title: string
      repoPath?: string
      externalSessionId?: string
      messages: Array<{ role: "user" | "assistant"; body: string }>
    }
    output: {
      workspaceId: string
      channelId: string
      threadId: string
      title: string
      importedMessages: number
    }
    ```
    Atomically validates workspace exists, finds or creates a lead agent for `providerId`, creates `channel` (`kind: "channel"`) + `thread` (storing `repoPath` when provided), appends all `messages` (`authorType: "human" | "agent"`), and when `externalSessionId` is non-empty, upserts `memberSessions` with `{ threadId, agentProfileId: lead.id, acpSessionId: externalSessionId, status: "idle", lastSeenSequence: messages.length }`.
  - Client action `"workbench.hydrate"` registered in `plugins/workbench-ui/src/main.tsx` calling `hydrateStores(client, stores)` so plugins that create core entities can refresh sidebar/thread state cleanly.

- [ ] **Step 1: Add `"import"` permission and sandbox gating tests**
  - In `packages/plugin-sdk/src/plugin-sdk.test.ts`: assert `"import"` validates in `HephPluginManifestSchema`.
  - In `packages/kernel/src/kernel.test.ts`: assert `ctx.rpc.dispatch("thread.importTranscript", ...)` throws without `"import"` permission and forwards when `"import"` is granted.
- [ ] **Step 2: Implement `"import"` permission and sandbox gating**
  - Add `"import"` to `HephPluginPermissionSchema` in `packages/plugin-sdk/src/schema.ts`.
  - In `packages/kernel/src/context.ts`, allow `"thread.importTranscript"` in `rpc.dispatch` when `permissions.has("import")`.
- [ ] **Step 3: Implement `thread.importTranscript` RPC in `packages/daemon/src/server.ts` + `"workbench.hydrate"` action in `plugins/workbench-ui/src/main.tsx`**
  - Register `thread.importTranscript` with Zod schema validation (`messages` non-empty, bounded length, non-empty bodies), wrapped in `store.db` transaction (`BEGIN` / `COMMIT` / `ROLLBACK`) so partial imports never leak.
  - Register `"workbench.hydrate"` in `plugins/workbench-ui/src/main.tsx` (disposed cleanly on unmount/reload) and add a test in `discover-and-commands.test.tsx`.
  - Add daemon integration test in `packages/daemon/src/daemon.test.ts` verifying `thread.importTranscript` persists channel, thread, messages, and `member_sessions.acp_session_id`.
- [ ] **Step 4: Run targeted checks**
  - Run `pnpm --filter @heph/plugin-sdk build && pnpm --filter @heph/plugin-sdk test && pnpm --filter @heph/kernel build && pnpm --filter @heph/kernel test && pnpm --filter @heph/daemon test && pnpm check:boundaries`.
  - Expected: PASS with 0 boundary violations.

---

### Task 2: Build Hybrid Plugin `plugins/session-import/` (`heph.session-import`)

**Files:**
- Create: `plugins/session-import/package.json` (`@heph/plugin-session-import`, workspace deps `@heph/plugin-sdk`, `zod`, `lucide-react`, `@heph/ui`)
- Create: `plugins/session-import/heph-plugin.json` (`id: "heph.session-import"`, `kind: "hybrid"`, `apiVersion: 1`, `host: "dist/host.js"`, `client: "dist/client.js"`, `styles: ["dist/client.css"]`, `permissions: ["rpc", "storage", "import", "ui"]`)
- Create: `plugins/session-import/tsconfig.json`, `tsconfig.build.json`, `vite.config.ts`
- Create: `plugins/session-import/src/types.ts` (shared `SessionSource = "claude" | "codex" | "opencode" | "antigravity"`, `ScannedSession`, `ScanProjectResult`, `ImportSelectedResult`)
- Create: `plugins/session-import/src/scope.ts` (canonical path normalization via `realpathSync` fallback, exact boundary matching, project + active worktree scope resolution)
- Create: `plugins/session-import/src/scanners/claude.ts` (direct bucket lookup + fallback scan under `~/.claude/projects`, bounded streaming JSONL parser, skips `isMeta`/`isSidechain`, extracts `sessionId`, `cwd`, `customTitle`/`aiTitle`/first user prompt, `updatedAt`, `messageCount`)
- Create: `plugins/session-import/src/scanners/codex.ts` (walks `~/.codex/sessions` & optional `archived_sessions`, supports `.jsonl` + `.jsonl.zst` via Node `zlib`, prefix `session_meta.cwd` fast-filter, reads optional `session_index.jsonl` for titles, deduplicates `response_item`/`event_msg`, strips `<environment_context>` & `# AGENTS.md instructions`)
- Create: `plugins/session-import/src/scanners/opencode.ts` (opens `~/.local/share/opencode/opencode.db` read-only via `node:sqlite`, supports BOTH v2 `session_v2`/`session_message`/`session_part` AND v1 `session`/`message`/`part`, filters `parent_id IS NULL` & `time_archived IS NULL` & scope-matched `directory`/`path`, skips `synthetic = 1`, deduplicates v1 rows already in v2)
- Create: `plugins/session-import/src/scanners/antigravity.ts` (scan `~/.gemini/antigravity-cli` and `~/.gemini/antigravity`, keeping the newest copy per conversation ID)
  - Read top-level rows from `conversation_summaries.db` in read-only mode. When absent, use `cache/conversation_metadata.json` up to 32 MiB. Require at least one matching file URI and reject conflicting workspaces.
  - Validate IDs and confine log reads to `brain/<id>/.system_generated/logs/`. Prefer `transcript.jsonl`, then `transcript_full.jsonl`, then naturally sorted chunks. Stream with byte and message limits, skipping lines above 1 MiB.
  - Extract explicit user requests and model planner responses. Skip empty transcripts and system dispatches without explicit users. Recheck scope on import for `antigravity:<id>` and persist the ID as the ACP session for provider `antigravity`.
- Create: `plugins/session-import/src/host.ts` (registers `sessionImport.scanProject` & `sessionImport.importSelected`; reconciles `ctx.storage` ledger against live `channel.list` + `thread.list` so deleted threads revert to `"new"`; enforces in-process mutex against concurrent imports; dispatches `thread.importTranscript` with `externalSessionId` and `repoPath`)
- Create: `plugins/session-import/src/SessionImportModal.tsx` (project-scoped modal with source filter pills `All`/`Claude Code`/`Codex`/`OpenCode`/`Antigravity`, source badges, CJK IME-guarded search input, `Only new` toggle, worktree tag, multi-select checkboxes + single-click import + batch `Import selected` button, `zh-CN`/`en` copy)
- Create: `plugins/session-import/src/client.tsx` (registers `projectMenuItem` `heph.session-import/project-menu`, `command` `heph.session-import/open`, and `overlay` `heph.session-import/modal`; calls `ctx.actions.invoke("workbench.hydrate")` and `ctx.nav.openThread(channelId, threadId)` on import)
- Create: `plugins/session-import/src/session-import.css`
- Test: `plugins/session-import/src/host.test.ts`, `plugins/session-import/src/client.test.tsx`

**Interfaces:**
- Consumes: Task 1's `thread.importTranscript` RPC, `"workbench.hydrate"` action, `workspace.list`, `worktree.listByWorkspace`, `channel.list`, `thread.list`, `ctx.storage`.
- Produces:
  - Host RPC `sessionImport.scanProject`:
    - Input: `{ workspaceId: string, includeWorktrees?: boolean, limit?: number, claudeDir?: string, codexDir?: string, opencodeDbPath?: string, antigravityDirs?: string[], antigravityDir?: string }`
    - Output: `{ workspaceId: string, workspaceName: string, rootPath: string, scopePaths: string[], sessions: ScannedSession[] }`
    - Each `ScannedSession`: `{ id: string, source: "claude" | "codex" | "opencode" | "antigravity", externalSessionId: string, locator: string, cwd: string, isWorktree: boolean, worktreeId?: string, title: string, updatedAt: string, messageCount: number, status: "new" | "imported", existingThreadId?: string, existingChannelId?: string }`
  - Host RPC `sessionImport.importSelected`:
    - Input: `{ workspaceId: string, items: Array<{ source: "claude" | "codex" | "opencode" | "antigravity", locator: string, externalSessionId?: string }>, includeWorktrees?: boolean, claudeDir?: string, codexDir?: string, opencodeDbPath?: string, antigravityDirs?: string[], antigravityDir?: string }`
    - Output: `{ imported: Array<{ source: SessionSource, externalSessionId: string, channelId: string, threadId: string, title: string, importedMessages: number }>, skipped: number }`
  - UI test IDs:
    - Project menu item button / entry: `"import-local-sessions"` (rendered inside `project-more-<workspaceId>`)
    - Modal root: `data-testid="session-import-modal"`
    - Single-row import action: `data-testid="session-import-action"`
    - Batch import action: `data-testid="session-import-batch"`

- [ ] **Step 1: Scaffold `plugins/session-import/` and install workspace link (`pnpm install`)**
- [ ] **Step 2: Implement `scope.ts` and the 4 scanners (`claude.ts`, `codex.ts`, `opencode.ts`, `antigravity.ts`) + unit tests in `host.test.ts`**
  - Cover:
    - Claude bucket resolution + worktree matching + sibling-prefix rejection (`/repo` must NOT match `/repo-2`)
    - Codex `.jsonl` + `.jsonl.zst` + `session_index.jsonl` title + duplicate event collapsing + boilerplate stripping
    - OpenCode v2 (`session_v2`/`session_message`/`session_part`) AND v1 (`session`/`message`/`part`), missing DB returning `[]`, skipping archived/child/synthetic rows
    - Antigravity SQLite and metadata fallback, chunk order, oversized tool output, subagent exclusion, conflicting workspaces, worktree identity, and ACP session ID persistence
    - Path containment & rejection of out-of-scope locators during `importSelected`
- [ ] **Step 3: Implement `host.ts` (ledger reconciliation, deleted-thread reset, concurrency lock, `externalSessionId` pass-through) + tests**
- [ ] **Step 4: Implement `client.tsx`, `SessionImportModal.tsx`, `session-import.css` + `client.test.tsx`**
  - Cover: `projectMenuItem` opening modal scoped to `target.workspaceId`, source filter pills and badges including Antigravity in both locales, CJK IME guard, `"Only new"` toggle, single-click and multi-select batch import calling `workbench.hydrate` and `nav.openThread`.
- [ ] **Step 5: Build & verify `@heph/plugin-session-import`**
  - Run `pnpm --filter @heph/plugin-session-import build && pnpm --filter @heph/plugin-session-import typecheck && pnpm --filter @heph/plugin-session-import test`.
  - Expected: All tests pass, `dist/{host.js,client.js,client.css}` generated and non-empty.

---

### Task 3: Remove Legacy Hardcoded Session Import from Core Daemon & Workbench UI

**Files:**
- Delete: `packages/daemon/src/session-import.ts`
- Modify: `packages/daemon/src/server.ts` (remove `sessionImport.list`, `sessionImport.import`, and `session-import.js` imports)
- Modify: `packages/daemon/src/daemon.test.ts` (migrate old hardcoded `sessionImport.*` tests to test `thread.importTranscript` directly; plugin-level tests live in Task 2 & Task 4)
- Delete: `plugins/workbench-ui/src/components/SessionImportModal.tsx`
- Modify: `plugins/workbench-ui/src/components/Sidebar.tsx` (remove `onOpenSessionImport` prop, `FolderInput` import, and `sidebar-import-session` button)
- Modify: `plugins/workbench-ui/src/views/StartPageView.tsx` (remove `onOpenSessionImport` prop and button)
- Modify: `plugins/workbench-ui/src/views/WorkbenchShell.tsx` (remove `SessionImportModal` import, `sessionImportOpen` state, and prop wiring)
- Modify: `plugins/workbench-ui/src/rpc-client.ts` & `plugins/workbench-ui/src/rpc-client.test.ts` (remove hardcoded `sessionImportList` / `sessionImport` methods & `CliSessionSummary` if unused)
- Modify: `plugins/workbench-ui/src/components/search-and-import.test.tsx` (keep global search coverage; remove deleted `SessionImportModal` tests now owned by `plugins/session-import/src/client.test.tsx`)

**Interfaces:**
- Consumes: Task 1's `thread.importTranscript` RPC and `"workbench.hydrate"` action.
- Produces: Zero hardcoded session-import references in `packages/daemon` or `plugins/workbench-ui/src/`.

- [ ] **Step 1: Delete `packages/daemon/src/session-import.ts` and clean `packages/daemon/src/server.ts` + `daemon.test.ts`**
- [ ] **Step 2: Delete `SessionImportModal.tsx` and clean `Sidebar.tsx`, `StartPageView.tsx`, `WorkbenchShell.tsx`, `rpc-client.ts`, and affected tests**
- [ ] **Step 3: Verify core packages build, typecheck, and pass unit tests**
  - Run `pnpm --filter @heph/daemon build && pnpm --filter @heph/daemon test && pnpm --filter @core/workbench-ui build && pnpm --filter @core/workbench-ui test && pnpm check:boundaries && pnpm check:ui`.
  - Expected: PASS, `0 violations`, `rawSelect: 0`, `modalBackdrop: 0`.

---

### Task 4: 3-Profile Assembly, Daemon Isolation Matrix, E2E & Desktop Packaging

**Files:**
- Modify: `profiles/desktop.cordis.patch.yml` (add `heph.session-import: { enabled: true }`)
- Verify untouched: `profiles/web.cordis.patch.yml` (MUST NOT contain `heph.session-import`) and `profiles/headless.cordis.patch.yml` (`plugins: {}`)
- Modify: `packages/daemon/src/daemon.test.ts` (extend 3-profile isolation matrix: `desktop` mounts `heph.session-import` and scans/imports Claude Code, Codex, OpenCode, and Antigravity fixtures for the target project only; `web` and `headless` reject `sessionImport.scanProject` & `sessionImport.importSelected`)
- Modify: `tests/e2e/daily-driver.e2e.test.ts` (update transcript import E2E test to boot `profile: "desktop"`, open project `...` menu `project-more-<workspaceId>` → click `Import local sessions…` → import Claude Code, Codex, OpenCode, and Antigravity sessions → verify searchable message body and `"Imported"` state on re-open; confirm `web` profile project menu does NOT include `Import local sessions…`)

- [ ] **Step 1: Update `profiles/desktop.cordis.patch.yml`**
- [ ] **Step 2: Extend 3-profile isolation tests in `packages/daemon/src/daemon.test.ts`**
- [ ] **Step 3: Update E2E coverage in `tests/e2e/daily-driver.e2e.test.ts`**
- [ ] **Step 4: Run ALL 8 verification commands + packaging artifact check**
  1. `pnpm lint`
  2. `pnpm typecheck`
  3. `pnpm check:boundaries`
  4. `pnpm check:ui`
  5. `pnpm test`
  6. `pnpm build`
  7. `pnpm test:e2e`
  8. `pnpm package:mac` (verify `apps/desktop/release/Heph Work.app/Contents/Resources/runtime/plugins/session-import/{heph-plugin.json,dist/}` exists and passes `codesign --verify --deep --strict` + `hdiutil verify`)

---

### Task 5: Independent Read-Only Review, Live Visual Verification & Desktop App Install

- [ ] **Step 1: Run independent read-only `@Codex CLI` audit against Review Focus #1–#5**
  - Fix any P0/P1 findings and re-run affected verification commands.
- [ ] **Step 2: Capture and visually inspect live Playwright Light + Dark screenshots (`profile: "desktop"`)**
  - Open project `...` menu → `Import local sessions…` → inspect modal with Claude Code, Codex, OpenCode, and Antigravity sessions in Light and Dark mode (`CONSOLE_ERRORS: []`).
- [ ] **Step 3: Reinstall `/Applications/Heph Work.app` cleanly**
  - Stop ONLY v2 `/Applications/Heph Work.app` and its daemon PID (NEVER touch `/Applications/Heph Work Legacy.app` or `~/.heph-work`), install `apps/desktop/release/Heph Work.app` → `/Applications/Heph Work.app`, and launch via `env -u TMPDIR open "/Applications/Heph Work.app"`.
