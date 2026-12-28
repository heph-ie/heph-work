# Heph Work Phase 1 ADE Parity & Productivity Design Spec

**Date**: 2026-12-29  
**Baseline**: `heph-work@ed66687` · `heph-plugins@387edaf`  
**Reference Catalog**: `ade-promoted-features-catalog.md` (T3 Code, Orca, Codeg)

---

## 1. Goal & Architectural Guardrails

Close every high-leverage Phase 1 feature gap surfaced by the T3 Code / Orca / Codeg audit while preserving every architectural redline in `AGENTS.md`:

1. **Strict Package Boundaries**: `packages/*` never imports `plugins/*` or `apps/*`; `packages/plugin-sdk` never imports `@heph/store` or `@heph/daemon`. `pnpm check:boundaries` must report 0 violations.
2. **SQLite Single-Tx Discipline**: All state transitions and outbox writes commit synchronously inside SQLite transactions; ALL external I/O (`git`, `gh`, `fs` worktree copying, setup scripts, cron prechecks, notifications) executes strictly outside transactions.
3. **UI Craft & Gates**: 90% pure black/white/gray + `0.5px` hairlines + 18-color Morandi semantic tokens; `Inter` + `JetBrains Mono`; `zh-CN` & `en` bilingual; CJK IME guard (`isImeCompositionKey`) on every input; `pnpm check:ui` must remain `windowConfirm: 0, rawSelect: 0, modalBackdrop: 0`.
4. **Minimalism**: No decorative bloat, no verbose helper paragraphs in UI, icon-first dense controls, reuse `@heph/ui` primitives (`Button`, `Dialog`, `ConfirmDialog`, `StatusBadge`, `Select`, `TreeRow`).
5. **External Ecosystem Discipline**: GitHub integration (`heph.github`) is built cleanly in `/Users/terenceliu/Downloads/development/heph-plugins` via `@heph/plugin-sdk` and registered in `heph-catalog.json`.

---

## 2. Wave 1: Core UX & Review Loop

### W1-A. Batched AI Diff Inline Annotations (`plugins/git-diff`)
- **Problem**: `RichDiff.tsx` currently supports only a single transient line comment that dumps raw markdown straight into the composer and vanishes.
- **Design** (inspired by Orca `Annotate AI Diff` & T3 Code `diffs`):
  - **Multi-line selection**: Clicking a line number opens the inline comment editor anchored to `(side, startLine, endLine)`. Holding `Shift` and clicking another line on the same side in the same file extends the selection to a contiguous range (`L12-L18`).
  - **Multi-file accumulated annotation store**: Store annotations per `worktreePath` in a small reactive module (`annotations-store.ts`, persisted to `sessionStorage` keyed by `worktreePath`) so switching tabs, collapsing files, or refreshing diff keeps unresolved notes intact.
  - **Annotation model**: `{ id, filePath, side: "additions" | "deletions", startLine, endLine, codeExcerpt, body, status: "open" | "sent" | "resolved", createdAt, updatedAt }`.
  - **Inline thread cards**: Rendered via `@pierre/diffs` `lineAnnotations` + `renderAnnotation`. Support **Edit**, **Delete**, **Resolve / Reopen**. Resolved comments collapse into a slim 1-line pill with a Reopen button.
  - **File header badge**: Show unresolved comment count badge on each file card header when `> 0`.
  - **Toolbar batch action**: When `openCount > 0`, show a crisp primary action button **`Send N`** (sends structured line-anchored batch prompt directly via `composer.attachContext` with `{ title, kind: "generic", text, submit: true }` and marks included comments `"sent"` so they stay pinned for post-revision verification!) plus a secondary icon button to **Insert into composer draft** (`submit: false`) and **Clear resolved / all**.
  - **Batch prompt format**:
    ```markdown
    Please address these inline diff review comments:

    ### `path/to/file.ts` (L12-L18)
    ```text
    + ...excerpt...
    ```
    <user comment>
    ```

### W1-B. Project Worktree Config: `heph.json` & `.worktreeinclude` (`plugins/worktree` + `packages/protocol` + `packages/daemon` + `plugins/workbench-ui`)
- **Problem**: New isolated Git worktrees lack `.env` / gitignored local config and project setup hooks (e.g., `pnpm install`), causing immediate test/dev failures.
- **Design** (synthesizing Orca `orca.yaml` / `.worktreeinclude` & T3 Code `t3.json`):
  - **`.worktreeinclude`** (read from primary checkout root, max 256 KiB):
    - One entry per line, `#` comments and blank lines ignored.
    - Supports literal relative paths (`.env`, `.env.local`, `apps/web/.env`) and gitignore-style globs (`**/.envrc`).
    - Security & safety invariants: rejects absolute paths, `..` traversal, `.git` segments, symlinks escaping primary root; copies ONLY existing **gitignored** entries (verified with `git check-ignore`); skips existing destination paths; enforces admission caps (max 50,000 entries, 2 GiB ordinary copy bytes); uses APFS clone-copy (`COPYFILE_FICLONE`) on macOS when available with regular copy fallback.
  - **`heph.json`** (Zod schema in `@heph/protocol` `ProjectConfigSchema`, max 256 KiB):
    - `defaultEnvMode?: "local" | "worktree"`
    - `worktree?: { sharedDirectories?: string[]; setup?: string; setupPolicy?: "wait" | "async"; settle?: string }`
    - `scripts?: Array<{ name: string; command: string; icon?: "play" | "test" | "lint" | "configure" | "build" | "debug" }>` (max 50)
  - **Execution lifecycle** (strictly outside SQLite transactions):
    - On `WorktreeManager.createForThread`: after `git worktree add`, apply `worktree.sharedDirectories` (symlink existing gitignored directories from primary checkout), apply `.worktreeinclude` copy, then if `worktree.setup` is set and workspace/daemon policy allows (`worktreeSetupPolicy !== "skip"`), run setup via shell with env `HEPH_ROOT_PATH`, `HEPH_WORKTREE_PATH`, `HEPH_WORKSPACE_NAME` (timeout 180s; `"wait"` awaits completion before returning; `"async"` starts detached/tracked with log capture).
    - On `WorktreeManager.removeWorktree`: if `worktree.settle` is configured in primary `heph.json`, run best-effort settle hook (timeout 60s) before disk removal; log any warning without corrupting DB convergence.
  - **RPC & Settings visibility**: `workspace.projectConfig` RPC returns parsed `heph.json`, `.worktreeinclude` entry count, and any validation warnings; `SettingsWorkspacesView` shows a compact status row + toggle for running setup hooks (`auto` / `skip`).

### W1-C. Unified `⌘K` Command Palette & `⌘P` File Quick Open (`plugins/workbench-ui` + `packages/daemon`)
- **Problem**: `GlobalSearchModal` only searches message bodies and static commands; jumping across threads, projects, or files requires clicking the sidebar or files drawer.
- **Design** (inspired by Orca `Quick Open & Jump Palette` & T3 Code):
  - **Daemon RPC `workspace.searchFiles`**: Fast bounded fuzzy filename/path search across the active workspace/worktree (respecting `.gitignore` + skipping `.git`/`node_modules`, cap 50 results, returns `{ path, name, dir }[]`).
  - **Unified Palette (`⌘K` / `Ctrl+K`) & File Mode (`⌘P` / `Ctrl+P`)**:
    - Supports prefix modes (`>` commands, `@` threads/projects, `#` files) AND unified zero-prefix search.
    - **Empty query**:
      1. **Needs you** (pending gates, highest priority)
      2. **Recent & Active Threads** (top 6, ordered: `waiting_gate` → `running` → most recent, showing workspace chip + live status indicator + `⌘1`–`⌘6` instant jump hints!)
      3. **Quick Actions** (New thread, New project, Open Diff, Open Files, Settings)
    - **Typed query**: Interleaves top matches across **Threads & Projects**, **Files** (filename-first layout, opens directly in `heph.files` inspector!), **Messages** (debounced `message.search`), and **Commands** (built-in + plugin `command` slots with shortcut keycaps).
    - Full keyboard navigation (`↑`/`↓`, `Enter`, `Esc`, `⌘1`–`⌘6`), CJK IME safe, zero raw inputs without IME guard.

### W1-D. Desktop Notifications, Dock Badge & Sound Alerts (`apps/desktop` + `plugins/workbench-ui`)
- **Design** (inspired by Codeg `desktop-notifications` & Orca `notifications`):
  - **Electron IPC (`apps/desktop/src/main.ts` + `preload.cts`)**:
    - Validate caller origin + `mainFrame` on every IPC handler (matching `heph:restart-daemon`).
    - `heph:notify`: shows native Electron `Notification({ title, body, silent })`; on `click`, restores/focuses `mainWindow` and dispatches `heph:notification-click` with `{ channelId, threadId, routeKind }` so renderer navigates directly to the thread/gate!
    - `heph:badge`: sets `app.dock?.setBadge(count > 0 ? String(count) : "")` (macOS) / `app.setBadgeCount(count)` (Linux).
    - `heph:dock-bounce`: calls `app.dock?.bounce("informational")` when unfocused and a `Needs you` gate arrives.
  - **Renderer Notification Controller (`plugins/workbench-ui/src/lib/notifications.ts`)**:
    - Subscribes to live store events / WS domain events (`turn.completed`, `turn.failed`, `gate.created`, `delegated_question.created`) and pending `Needs you` count.
    - Deduplicates by event ID; fires OS notification ONLY when window is unfocused (`!document.hasFocus()` or `document.hidden`) to avoid nagging while actively looking at the app.
    - Web fallback uses standard `window.Notification` API when not in Electron.
    - Subtle synthesized Web Audio chime (2-note soft sine envelope, zero external binary assets) when sound is enabled.
  - **Preferences**: `notificationsEnabled` (default `true`), `notificationSound` (default `true`), `dockBadgeEnabled` (default `true`) exposed in `SettingsPreferencesView` (bilingual `zh-CN` / `en`).

### W1-E. Drag Files from File Tree & Desktop Straight into Composer (`plugins/files` + `plugins/workbench-ui` + `apps/desktop`)
- **Design**:
  - **`plugins/files/src/FilesDrawer.tsx`**: File & folder `TreeRow` items set `draggable`, encoding `application/x-heph-workspace-file` (`JSON.stringify({ workspaceId, threadId, path, kind })`) and `text/plain` (`@${path}`).
  - **`apps/desktop/src/preload.cts`**: Expose `getPathForFile(file: File): string` via Electron's `webUtils.getPathForFile` inside `__HEPH_DESKTOP__` (safe, sandbox-compatible Electron 39 API).
  - **`plugins/workbench-ui/src/components/ChatComposer.tsx`**:
    - Full drag-and-drop overlay ring (`onDragEnter`/`onDragOver`/`onDragLeave`/`onDrop`, depth-counted so child hovers don't flicker).
    - Case 1: `application/x-heph-workspace-file` → attaches as a clean `ComposerContextChip` (`kind: "file"`, `title: basename(path)`, `subtitle: path`, `text: "@"+path`) OR inserts `@path` cleanly into the draft.
    - Case 2: Dropped OS image `File`s → feeds straight into existing `ComposerImageThumbnails` upload pipeline.
    - Case 3: Dropped OS non-image `File`s → resolves path via `getPathForFile` when available (inserts file context chip referencing the path) or reads small UTF-8 text files (`<= 256 KiB`) as a `file` context chip; safely warns via toast if oversized/unreadable.

---

## 3. Wave 2: Background Productivity & Observability

### W2-A. Automations & Unattended To-dos (`packages/protocol` + `packages/store` + `plugins/automations`)
- **SQLite Migration v7** (`packages/store/src/migrations.ts`):
  - `automations`: `id`, `workspace_id`, `name`, `prompt`, `agent_profile_id`, `isolation` (`shared`|`worktree`), `schedule_kind` (`manual`|`cron`), `cron_expr`, `timezone`, `precheck_cmd`, `enabled`, `next_run_at`, `last_run_at`, `last_status`, `created_at`, `updated_at`.
  - `automation_runs`: `id`, `automation_id`, `workspace_id`, `channel_id`, `thread_id`, `status` (`queued`|`running`|`completed`|`failed`|`skipped_precheck`|`cancelled`), `trigger` (`schedule`|`manual`), `error`, `started_at`, `finished_at`.
  - `work_todos`: `id`, `workspace_id`, `title`, `prompt`, `agent_profile_id`, `isolation` (`worktree`|`shared`), `status` (`backlog`|`running`|`review`|`done`|`failed`|`cancelled`), `priority` (`low`|`normal`|`high`), `channel_id`, `thread_id`, `worktree_id`, `source_ref`, `created_at`, `updated_at`, `completed_at`.
- **Store Repositories** (`packages/store/src/repositories.ts`):
  - `store.automations`, `store.automationRuns`, `store.todos` — pure synchronous SQLite repositories with strict foreign keys & Zod validation in `@heph/protocol`.
- **Bundled Native Plugin `plugins/automations` (`heph.automations`)**:
  - Host:
    - Uses `croner` (mature, zero-bloat TZ-aware cron library) to compute `nextRunAt` and schedule enabled automations in `heph-workd`.
    - Precheck runner executes `precheck_cmd` outside DB tx (60s timeout); non-zero exit records `skipped_precheck` run without spawning an agent turn.
    - Execution delegates cleanly via existing RPCs (`channel.create`, `thread.create`, `worktree.create`, `message.post`) so all ACP permissions, gates, worktree isolation, and Turn-End Hold work automatically with ZERO duplicated runtime!
    - Monitors turn completion domain events to transition `automation_runs` (`completed`/`failed`) and `work_todos` (`running` → `review` on turn completion, or `failed`).
    - Supports `todos.start`, `todos.create`, `todos.update`, `todos.delete`, `todos.list`, `todos.autoRun` (optional concurrency-limited queue runner, default max 2 concurrent worktrees) + `automations.list|create|update|delete|runNow|listRuns`.
  - Client:
    - Registers two crisp `sidebarItem` + `mainView` slots (`heph.todos` & `heph.automations`) + `command` palette entries.
    - **To-dos View**: Filter by workspace/status, quick-add card modal (title, prompt, project, agent, worktree isolation, priority), one-click **Run**, live running badge, **Open Thread / Review Diff** jump button when in `review`, **Mark Done**, `<ConfirmDialog>` delete.
    - **Automations View**: Clean list with schedule badge, next fire time, last run status badge, **Run now** button, Enable/Disable switch, Create/Edit modal (presets: Hourly / Daily / Weekdays / Custom Cron / Manual + optional precheck command), expandable run history linking directly to each run's thread!

### W2-B. Token Usage & Activity Analytics (`packages/store` + `plugins/usage`)
- **Store Query**:
  - `store.usage.aggregate({ workspaceId?, sinceIso? })` querying `turns` joined with `threads`, `agent_profiles`, `workspaces` (pure synchronous SQLite aggregation over `turns.token_usage`, `turns.duration_ms`, `turns.created_at`).
  - Preserve `cacheReadTokens`, `cacheWriteTokens`, `modelId` in `Turn.tokenUsage` schema & ACP runtime reporting when available (backward-compatible optional fields!).
- **Bundled Native Plugin `plugins/usage` (`heph.usage`)**:
  - Host RPC: `usage.summary({ range: "7d" | "30d" | "90d" | "all", workspaceId? })`.
  - Built-in estimated API list-price table (Claude / GPT-Codex / Gemini / OpenCode models) + clear disclaimer that figures are API-equivalent estimates for BYO subscriptions.
  - Client (`sidebarItem` + `mainView` + `command`):
    - Top KPI strip: Total Tokens, Input / Output split, Cache Hit Rate, Estimated API Value, Total Turns.
    - Clean responsive SVG **Daily Token Bar Chart** + **12-Week Activity Heatmap** (monochrome + Morandi intensity scale, dark/light aware).
    - Breakdown tables by **Project**, **Agent**, and **Top Threads** (click any thread row to navigate straight to it!).

---

## 4. Wave 3: External GitHub Plugin + Scriptable `heph` CLI & Outside-Agent MCP

### W3-A. External Plugin `heph.github` (`/Users/terenceliu/Downloads/development/heph-plugins/plugins/github`)
- Built strictly against `@heph/plugin-sdk` (`heph-plugin.json`, `host.ts`, `client.tsx`, `vite.config.ts`) and listed in `heph-plugins/heph-catalog.json`.
- **Host (`gh` CLI wrapper, zero OAuth server needed)**:
  - Auto-detects repo from `git remote get-url origin` (or `gh repo view --json nameWithOwner,url`), verifies `gh auth status` cleanly with actionable non-crashing states (`missing_cli` | `unauthenticated` | `not_github_repo` | `ready`).
  - RPCs:
    - `github.overview({ worktreePath })`: repo slug, current branch, linked PR (if any), open PRs (capped 30), open issues (capped 30).
    - `github.prDetail({ worktreePath, number })`: PR body, checks (`statusCheckRollup`), reviews, review comments, conversation comments.
    - `github.failedCheckLogs({ worktreePath, runId })`: fetches clipped failed job logs (`gh run view <runId> --log-failed`, capped 24 KiB).
    - `github.createPr({ worktreePath, title, body, base?, draft? })`: creates PR via `gh pr create` (never force-pushes; surfaces clear error if branch isn't pushed).
    - `github.issueDetail({ worktreePath, number })`: issue body + comments.
- **Client**:
  - Registers `inspectorTab` (`github`, with attention dot when linked PR has failing checks), `rightEdgeAction` (GitPullRequest icon), and `command` entries.
  - **PRs Sub-tab**: Linked branch PR card pinned at top + PR list; click into PR detail to inspect Checks, Comments, and Reviews.
    - **"Fix failing checks"** button: fetches failed log tails and sends structured context directly to the active agent via `composer.attachContext`!
    - **"Address review comments"** button: bundles PR review comments into `composer.attachContext`!
    - **"Create PR"** modal when current branch has no open PR.
  - **Issues Sub-tab**: Searchable open issues list; detail view with **"Send to Chat"** (`composer.attachContext`) and **"Queue as To-do"** (invokes `todos.create` if available, gracefully hidden if not).

### W3-B. Scriptable `heph` CLI & Outside-Agent MCP (`packages/daemon`)
- **New `heph` binary** (`packages/daemon/src/heph-cli.ts`, exported in `packages/daemon/package.json#bin`):
  - Discovers running daemon via `--url`/`--token` or `HEPH_URL`/`HEPH_TOKEN` or `~/.heph/daemon.json` + `~/.heph/daemon.token`.
  - Subcommands:
    - `heph status [--json]`
    - `heph run [-w <workspace>] [-a <agent>] [-t <thread>] [--worktree] [--json] [-p <prompt>]` (accepts piped stdin, connects via RPC + WS to stream turn events, exits 0 on completed, 1 on failed/cancelled).
    - `heph automations <list|run|enable|disable> [id] [--json]`
    - `heph todos <list|add|run> [...] [--json]`
    - `heph mcp` — launches a clean stdio MCP server (JSON-RPC 2.0 over stdin/stdout, Zod-validated schemas via `z.toJSONSchema()`) backed by the running daemon's HTTP/RPC API, exposing:
      - `heph_list_workspaces`, `heph_list_threads`, `heph_get_thread`, `heph_post_message`, `heph_list_todos`, `heph_create_todo`, `heph_run_automation`.
  - Security: `heph mcp` never leaks the raw daemon Bearer token into tool responses or prompts.

---

## 5. Verification & Release Gate

Every wave MUST pass all checks before advancing or committing:
- `pnpm lint` (0 diagnostics)
- `pnpm typecheck` (all packages green)
- `pnpm check:boundaries` (0 violations)
- `pnpm check:ui` (`windowConfirm: 0, rawSelect: 0, modalBackdrop: 0`)
- `pnpm test` (full unit & integration suite, including new tests for every feature!)
- `pnpm build`
- `pnpm test:e2e` (Playwright E2E green)
- `heph-plugins` build & test suite green (Wave 3)
- Final macOS build: `pnpm package:mac`, `codesign --verify --deep --strict`, `hdiutil verify`, install & live smoke-test `/Applications/Heph Work.app` (never touching Legacy!).
