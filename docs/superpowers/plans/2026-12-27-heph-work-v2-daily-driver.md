# Heph Work v2 Daily-Driver Implementation Plan

> **For agentic workers:** Execute waves in strict order; workers inside the same wave own strictly disjoint files and run in parallel via `@Codex CLI`.

**Goal:** Slim down ~5,500+ LOC of redundant UI surfaces into a unified Project → Thread workbench and deliver Git Commit/Push/Diff-Comment/Checkpoint-Rollback, Workspace Files/Preview/`Open in...`, Full-Text Search + Local CLI Session Import, and Slash `/skill` support.

**Architecture:** Wave 1 builds all backend primitives in parallel across 3 disjoint packages (`plugins/worktree`, `packages/store`, `packages/daemon`); Wave 2 performs the structural UI slimdown (`plugins/workbench-ui`) and establishes shared `rpc-client.ts` + bilingual `i18n` contracts; Wave 3 builds the 3 frontend feature surfaces in parallel on disjoint component files; Wave 4 updates E2E proofs, verifies all 8 workspace checks, and packages macOS.

**Tech Stack:** TypeScript strict ESM, Node 22 (`node:sqlite`, `execFile`), Cordis, Zod, React 19, Tailwind CSS v4, `@heph/ui`, Vitest, Playwright, Biome.

**Spec:** [2026-12-27-heph-work-v2-daily-driver-design.md](file:///Users/terenceliu/Downloads/development/codeg/docs/superpowers/specs/2026-12-27-heph-work-v2-daily-driver-design.md)

## Global Constraints
- `pnpm check:boundaries` MUST pass with 0 violations; `pnpm check:ui` MUST report `rawSelect: 0`, `modalBackdrop: 0`.
- All git / OS launchers MUST use `execFile` (zero shell string interpolation) and strictly validate paths inside workspace/worktree roots.
- Local CLI session import MUST be 100% read-only on `~/.claude` and `~/.codex`.
- All text inputs MUST include CJK IME Enter guarding (`isImeComposing`).
- All new UI copy MUST be bilingual (`en` and `zh-CN`).
- Never touch `/Users/terenceliu/.heph-work` or `Heph Work Legacy.app`.

---

## Wave 1 (3 Parallel Backend Workers — Disjoint Packages)

### Task W1A: Git Delivery & Checkpoint Rollback (`plugins/worktree/**`)
- **Files**: `plugins/worktree/src/{checkpoint,diff,worktree-manager,index,worktree.test}.ts` (and new `git-actions.ts`).
- **Produces RPCs**:
  - `worktree.status` (enriched with `branch`, `upstream`, `ahead`, `behind`, `staged`, `unstaged`, `untracked`)
  - `worktree.stage({ worktreePath, paths? })`
  - `worktree.unstage({ worktreePath, paths? })`
  - `worktree.discard({ worktreePath, paths })`
  - `worktree.commit({ worktreePath, message, stageAll? })`
  - `worktree.push({ worktreePath, setUpstream? })`
  - `worktree.merge({ worktreePath, targetBranch?, squash? })`
  - `worktree.revertCheckpoint({ worktreePath, checkpointId })` (writes automatic safety checkpoint before restoring!)
- **Verification**: `pnpm --filter @core/worktree test && pnpm --filter @core/worktree typecheck`.

### Task W1B: Full-Text Conversation Search (`packages/store/**`)
- **Files**: `packages/store/src/{repositories,store.test}.ts`.
- **Produces**: `store.messages.search({ query: string, workspaceId?: string, limit?: number })` returning `{ messageId, channelId, threadId, workspaceId, sequence, authorLabel, channelTitle, threadTitle, snippet, createdAt }[]`.
- **Verification**: `pnpm --filter @heph/store test && pnpm --filter @heph/store typecheck`.

### Task W1C: Workspace File Preview, `Open in...`, Search RPC & CLI Session Import (`packages/daemon/**`)
- **Files**: `packages/daemon/src/{server,daemon.test}.ts`, new `workspace-files.ts`, `external-apps.ts`, `session-import.ts`.
- **Produces RPCs & Routes**:
  - `workspace.readFile({ workspaceId, path })` + authenticated `GET /api/workspace-file`
  - `workspace.listExternalApps()` & `workspace.openIn({ workspaceId, path?, app })`
  - `message.search({ query, workspaceId?, limit? })`
  - `sessionImport.list({ limit?, claudeDir?, codexDir? })` & `sessionImport.import({ source, filePath, workspaceId? })`
- **Verification**: `pnpm --filter @heph/daemon test && pnpm --filter @heph/daemon typecheck`.

---

## Wave 2 (1 Structural Slimdown & Shared Contracts Worker — `plugins/workbench-ui/**`)

### Task W2: UI Slimdown, 5 Settings Pages, Unified Thread, `rpc-client.ts` & `i18n`
- **Files**: Delete `HandoffsView.tsx`, `ActivityDrawer.tsx`, `TasksBoardView.tsx`, `ProjectTeamPanel.tsx`, `SettingsRolesView.tsx`, `DmView.tsx`, `SettingsChatView.tsx`, `SettingsNotificationsView.tsx`, `SettingsPermissionsView.tsx`, `DaemonSwitcher.tsx`. Modify `routes.ts`, `WorkbenchShell.tsx`, `Sidebar.tsx`, `ChannelThreadView.tsx`, `ResizableInspector.tsx`, `SettingsPreferencesView.tsx`, `SettingsAcpAgentsView.tsx`, `SettingsDaemonView.tsx`, `rpc-client.ts`, `i18n/{en,zh-CN}.ts`, and existing tests.
- **Produces**:
  - Clean 5-page Settings (`settings-preferences`, `settings-agents`, `settings-workspaces`, `settings-plugins`, `settings-daemon`),
  - Unified `ChannelThreadView` (legacy `dm` routes normalized cleanly),
  - Clean Sidebar (`New thread` + `Needs you`, zero `Tasks` tab),
  - `rpc-client.ts` typed methods for ALL Wave 1 RPCs (`stageWorktree`, `unstageWorktree`, `discardWorktree`, `commitWorktree`, `pushWorktree`, `mergeWorktree`, `revertWorktreeCheckpoint`, `readWorkspaceFile`, `listExternalApps`, `openInExternalApp`, `searchMessages`, `listImportableSessions`, `importCliSession`),
  - All bilingual `i18n` keys needed by Wave 3A/3B/3C defined up front so Wave 3 has zero file overlap!
- **Verification**: `pnpm --filter @core/workbench-ui test && pnpm --filter @core/workbench-ui build && pnpm check:ui`.

---

## Wave 3 (3 Parallel Frontend Feature Workers — Disjoint Files in `plugins/workbench-ui/src/`)

### Task W3A: Git Delivery Drawer & Checkpoint Rollback UI
- **Files**: `DiffDrawer.tsx`, `TurnStream.tsx`, `DiffDrawer.test.tsx` (new).
- **Deliverables**: Per-file stage/unstage/discard (`@heph/ui` Modal confirm), inline hunk/line comment → composer insertion event (`heph:insert-composer-quote`), Commit & Commit+Push bar (CJK IME guarded), child worktree Merge back, and turn-level Checkpoint Revert button (`worktree.revertCheckpoint`) with confirmation modal.

### Task W3B: Workspace Files Drawer, Preview & `Open in...`
- **Files**: `FilesDrawer.tsx` (new), `OpenInMenu.tsx` (new), `ResizableInspector.tsx`, `SheetHeader.tsx`, `FilesDrawer.test.tsx` (new).
- **Deliverables**: Right Inspector `Files` tab with searchable tree, code/Markdown/image preview, `@` insert-path action, `Open in...` menu in `SheetHeader` + `FilesDrawer`, and `md-file-link` click-to-preview wiring (`heph:open-workspace-file` event).

### Task W3C: Full-Text Search Modal, CLI Session Import Modal & Slash `/skill`
- **Files**: `GlobalSearchModal.tsx` (new), `SessionImportModal.tsx` (new), `ChatComposer.tsx`, `Sidebar.tsx`, `StartPageView.tsx`, `WorkbenchShell.tsx`, `search-and-import.test.tsx` (new).
- **Deliverables**: `Cmd+K` / header search opening `GlobalSearchModal` (`message.search` + jump to thread), Sidebar/StartPage **Import CLI session** opening `SessionImportModal` (Claude Code / Codex CLI one-click import), `ChatComposer` `/` popover integrating `skills.list` alongside plugin commands, plus listening to `heph:insert-composer-quote` from W3A and `heph:open-workspace-file` from W3B!

---

## Wave 4 (E2E Reconciliation, Full 8-Command Verification & Packaging)

### Task W4: Playwright E2E, Full Checks & macOS Package
- **Files**: `tests/e2e/workbench-clickthrough.e2e.test.ts`, `tests/e2e/daily-driver.e2e.test.ts` (new).
- **Deliverables**: Reconcile clickthrough E2E to slimmed 5-page Settings & unified Thread, add E2E covering Git Commit + Checkpoint Rollback, Files Preview, Global Search, and CLI Session Import; pass ALL 8 commands (`pnpm lint`, `pnpm typecheck`, `pnpm check:boundaries`, `pnpm check:ui`, `pnpm test`, `pnpm build`, `pnpm test:e2e`, `pnpm package:mac`).
