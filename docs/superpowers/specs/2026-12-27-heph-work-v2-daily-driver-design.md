# Heph Work v2 — Daily-Driver Simplification & Core Workflow Design

> **Date**: 2026-12-27  
> **Status**: Approved  
> **Scope**: Cut ~5,500+ LOC of redundant/over-designed UI surfaces and close the 4 table-stakes daily-driver workflow gaps (Git delivery + Checkpoint rollback, Workspace file tree/preview/`Open in...`, Full-text search + CLI session import, Slash `/skill` + interactive question flow).

---

## 1. Product Goal

Transform Heph Work v2 from a feature-heavy prototype with overlapping multi-agent abstractions into a **razor-sharp, fast, daily-driver local ADE** where:
- Every core daily loop finishes inside Heph Work without switching back to a raw terminal or external git GUI;
- Unused Slack-style abstractions (DM vs Channel split, heavy team roster panels, standalone Kanban board, 1,377-line handoff swimlane graph) are deleted cleanly;
- Optional extensions (themes, compute, literature, automations, usage meters) live outside the core in `@heph/plugin-sdk` + `heph-ie/heph-plugins`.

---

## 2. Pillar 1 — Radical UI Slimdown (Cut ~5,500+ LOC)

### What Gets Deleted
1. `plugins/workbench-ui/src/views/HandoffsView.tsx` (1,377 LOC) & `plugins/workbench-ui/src/components/ActivityDrawer.tsx` (666 LOC) — inline `DelegatedTaskRows` + clicking into child `SubagentDrawer` covers multi-agent visibility cleanly.
2. `plugins/workbench-ui/src/views/TasksBoardView.tsx` (1,265 LOC) — removed from core primary nav (can become an optional plugin later).
3. `plugins/workbench-ui/src/components/ProjectTeamPanel.tsx` (1,027 LOC), `plugins/workbench-ui/src/views/SettingsRolesView.tsx` (459 LOC), and `plugins/workbench-ui/src/views/DmView.tsx` (401 LOC) — collapse the 5-layer Slack metaphor (`Preset / Template / Profile / DM / Channel`) into a unified **Project → Thread** model rendered by `ChannelThreadView` (supporting default single agent, mid-thread agent switching, and `@Agent` parallel worktree fan-out).
4. `plugins/workbench-ui/src/components/DaemonSwitcher.tsx` — remote daemon URL/token configuration lives solely inside **Settings → System**.
5. Fragmented Settings pages (`SettingsChatView.tsx`, `SettingsNotificationsView.tsx`, `SettingsPermissionsView.tsx`) merged into **5 crisp Settings pages**:
   - **General & Appearance** (`settings-preferences`): Language, Appearance & Color Theme, Density/Mono font, Send key / Tool trace default, Desktop Notifications.
   - **Agents & Permissions** (`settings-agents`): ACP Agents presets/options + default permission policy.
   - **Workspaces & Worktrees** (`settings-workspaces`): Project workspaces, branch prefix, worktree lifecycle.
   - **Plugins & MCP** (`settings-plugins`): Installed, Discover, MCP Servers, ACP CLIs.
   - **System** (`settings-daemon`): Local/Remote daemon connection, logs, idle/hop guardrails, attachment storage.

### Data Compatibility Guarantee
- Existing SQLite tables in `packages/store` remain untouched — existing `~/.heph/heph-work.db` workspaces, channels, DMs, threads, and turns continue loading with zero migration risk (legacy `dm` routes normalize cleanly to `ChannelThreadView`).

---

## 3. Pillar 2 — Full Git Delivery Loop & Checkpoint Rollback

### Backend (`plugins/worktree`)
All commands run via `execFile("git", args, { cwd })` (ZERO shell interpolation), strictly path-validated inside the worktree root:
- `worktree.status` (enriched): returns `{ branch, upstream, ahead, behind, staged: FileChange[], unstaged: FileChange[], untracked: string[] }` with per-file `added` / `deleted` line counts.
- `worktree.stage({ worktreePath, paths?: string[] })` / `worktree.unstage({ worktreePath, paths?: string[] })` (empty/omitted `paths` stages/unstages all).
- `worktree.discard({ worktreePath, paths: string[] })`: discards unstaged edits (and cleans untracked paths strictly inside `worktreePath`).
- `worktree.commit({ worktreePath, message: string, stageAll?: boolean })`: commits staged changes (or all if `stageAll: true`), returns `{ sha, branch, summary }`.
- `worktree.push({ worktreePath, setUpstream?: boolean })`: pushes current branch to remote, returning structured `{ ok, remote, branch, error? }`.
- `worktree.merge({ worktreePath, targetBranch?: string, squash?: boolean })`: cleanly merges a child worktree branch into target branch, surfacing structured conflict files if merge cannot fast-forward/auto-merge.
- `worktree.revertCheckpoint({ worktreePath, checkpointId: string })`:
  1. First writes an automatic **pre-revert safety checkpoint** (`refs/heph-work/checkpoints/cp_pre_revert_...`) so no work is ever irrecoverably lost;
  2. Restores working tree cleanly to `refs/heph-work/checkpoints/<checkpointId>` (`git read-tree --reset -u` + removing newly created tracked/untracked files outside `.gitignore`), returning `{ restoredCheckpointId, safetyCheckpointId }`.

### Frontend (`DiffDrawer.tsx` & `TurnStream.tsx`)
- **`DiffDrawer.tsx` (Right Inspector `Changes` tab)**:
  - Branch badge + ahead/behind indicator + Refresh;
  - Per-file list with `+N / -M` stats, Stage/Unstage checkbox, Discard button (guarded by `@heph/ui` Modal confirmation);
  - **Inline Diff Comment → Agent**: clicking a hunk or line's comment action inserts a concise structured quote (`In <file>:<start>-<end>: ...`) into `ChatComposer` and focuses the composer so the user can tell the Agent to fix that exact hunk immediately;
  - Bottom Commit bar: commit message input (CJK IME guarded), **Commit** and **Commit & Push** buttons; child worktree **Merge back** action when viewing a child worktree.
- **`TurnStream.tsx`**:
  - Turns with a `git-checkpoint` artifact display a subtle **Revert / 回滚** button opening an `@heph/ui` confirmation modal (`worktree.revertCheckpoint`), notifying the user of the safety checkpoint SHA upon restore.

---

## 4. Pillar 3 — Workspace File Tree, Preview & `Open in...`

### Backend (`packages/daemon`)
- `workspace.readFile({ workspaceId, path })`: strictly validates resolved realpath stays inside workspace root; returns `{ kind: "text" | "image" | "binary", path, size, language, content?, truncated?, previewUrl? }` (max 512 KB for text; images return authenticated `/api/workspace-file?workspaceId=...&path=...` URL).
- `GET /api/workspace-file`: Bearer-authenticated read-only static preview endpoint for workspace images/SVGs/PDFs, strictly realpath-guarded inside the workspace root with `X-Content-Type-Options: nosniff`.
- `workspace.listExternalApps()`: detects locally installed editors/apps (`finder`, `terminal`, `zed`, `vscode`, `cursor`) without executing untrusted shells.
- `workspace.openIn({ workspaceId, path?, app })`: safely launches the selected external app on the workspace root or file path via `execFile` (`open -a ...` on macOS).

### Frontend (`FilesDrawer.tsx`, `OpenInMenu.tsx`, `ResizableInspector.tsx`, `SheetHeader.tsx`)
- Right Inspector built-in tabs become **`Changes` | `Files` | `Subagent`** (plus plugin inspector tabs).
- **`FilesDrawer.tsx`**:
  - Filterable workspace tree (hiding `.git`, `node_modules`, `dist` by default with toggle),
  - Click file → inline preview (code with monospace + line numbers, rendered Markdown, or inline image),
  - Quick actions: **Mention `@file` in chat**, **Copy relative path**, **Open in...**.
- **`OpenInMenu.tsx`**: compact dropdown in `SheetHeader.tsx` and `FilesDrawer.tsx` listing detected external apps (`Zed`, `VS Code`, `Cursor`, `Finder`, `Terminal`).
- Clicking any `md-file-link` inside a chat turn opens that exact file directly in `FilesDrawer`!

---

## 5. Pillar 4 — Full-Text Search, CLI Session Import & `/skill`

### Full-Text Conversation Search (`packages/store` + `packages/daemon` + `GlobalSearchModal.tsx`)
- `store.messages.search({ query, workspaceId?, limit? })` + `message.search` RPC: case-insensitive search across `messages.text`, `channels.title`, and `threads.title`, returning matching snippets with `channelId`, `threadId`, `workspaceId`, `sequence`, `authorLabel`, `createdAt`.
- `Cmd+K` / header search button opens `GlobalSearchModal` (built on `@heph/ui` Modal, CJK IME guarded, keyboard Up/Down/Enter navigation) jumping directly to the matched thread.

### Local CLI Session Import (`packages/daemon/src/session-import.ts` + `SessionImportModal.tsx`)
- Strictly read-only discovery of local CLI transcripts:
  - **Claude Code**: `~/.claude/projects/*/*.jsonl`
  - **Codex CLI**: `~/.codex/sessions/**/*.jsonl`
- `sessionImport.list({ limit? })`: scans recent transcripts, extracting `{ source: "claude" | "codex", filePath, title, cwd, updatedAt, messageCount }` (skipping malformed/empty lines safely; NEVER modifying source files).
- `sessionImport.import({ source, filePath, workspaceId? })`: creates/matches the workspace for `cwd`, creates a Heph Channel + Thread, imports human/assistant messages in order, and returns `{ workspaceId, channelId, threadId, importedMessages }`.
- Accessible via Sidebar / Start Page **"Import CLI session / 导入终端会话"** action opening `SessionImportModal`.

### Slash `/skill` Picker & Interactive Question Flow (`ChatComposer.tsx`)
- Wire `skills.list` into `ChatComposer`'s `/` popover alongside plugin commands (showing a subtle `Skill` vs `Command` badge), allowing one-click insertion/invocation of workspace and user skills.
- Keep `delegatedQuestion` / pending approval interactions clean and inline inside `PendingApprovalDock` / `TurnStream`.

---

## 6. Verification & Red Lines
- Zero raw `<select>` (`rawSelect: 0`) and zero raw modal backdrops (`modalBackdrop: 0`) via `pnpm check:ui`.
- Zero boundary violations via `pnpm check:boundaries`.
- Bilingual `zh-CN` & `en` across every new string; CJK IME guard on every input (Commit box, Search input, Diff comment box).
- Full verification: `pnpm lint`, `pnpm typecheck`, `pnpm check:boundaries`, `pnpm check:ui`, `pnpm test`, `pnpm build`, `pnpm test:e2e`, `pnpm package:mac`.
