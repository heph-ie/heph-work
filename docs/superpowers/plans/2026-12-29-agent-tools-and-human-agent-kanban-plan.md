# Plugin Agent Tool Seam & Human-Agent Shared Kanban Implementation Plan

> **For agentic workers:** Implemented via Codex CLI swarm orchestration (`delegate_to_agent` with `agent_type: "codex"`) with iterative architectural & visual QA between waves.

**Goal:** Deliver the governed `ctx.agentTools` Host plugin seam with a T3code-aligned 4-tier permission matrix, upgrade `heph.todos` into a two-way Human ↔ Agent Shared Kanban (without `Auto-run`), expose P0/P1/P2 workbench surfaces to Agents across `heph-work` and `heph-plugins`, and complete a full codebase implicit-state-machine & DRY audit + cleanup.

**Architecture:** `packages/plugin-sdk` defines plain-JSON-Schema `AgentToolSpec` and `AgentToolCallerContext`; `packages/kernel` provides `AgentToolRegistryService` with Cordis lifecycle cleanup; `plugins/channel-bus` aggregates plugin tools dynamically via `collab.listTools` and enforces role scoping, clamped 4-tier `permissionPolicy`, `Approve for session` memory, and `DecisionGate.kind = "permission"` confirmation gates before invoking handlers. Each bundled and external plugin registers its own tools cleanly through `ctx.agentTools.register(...)`.

**Tech Stack:** TypeScript (strict ESM `NodeNext`), Node.js `>= 22.19.0` (`node:sqlite`), Cordis, React 19 + Tailwind CSS v4, Electron `WebContentsView`, Vitest, Playwright, Biome.

**Spec:** `docs/superpowers/specs/2026-12-29-agent-tools-and-human-agent-kanban-design.md`

## Global Constraints
- `packages/*` MUST NEVER import `plugins/*` or `apps/*`; `packages/plugin-sdk` MUST NEVER import `@heph/store` or `@heph/daemon` (`pnpm check:boundaries` = 0 violations).
- UI MUST maintain `pnpm check:ui` = `0/0/0` (`windowConfirm: 0`, `rawSelect: 0`, `modalBackdrop: 0`), 90% monochrome + `0.5px` hairlines + 18-color Morandi palette, `Inter` + `JetBrains Mono`, CJK IME guard on every input, `en` & `zh-CN` bilingual strings.
- Zero backward-compat bloat: delete `Auto-run` (`drain()`, `queueConfig`, UI switch) cleanly from `plugins/todos`.
- Every wave passes `pnpm lint`, `pnpm typecheck`, `pnpm check:boundaries`, `pnpm check:ui`, `pnpm build`, `pnpm test`, `pnpm test:e2e`, plus live Playwright visual inspection.

## Review Focus
1. **Cross-origin cookie pivot in `web-preview`**: Navigating a shared tab cross-origin resets both `Share` and `Allow actions`; `browser_navigate` refuses cross-origin targets (`browser_cross_origin_blocked`).
2. **Privilege escalation via `todo_start`**: An `ask` agent calling `todo_start` on a card whose agent profile defaults to `full_access` MUST clamp the execution thread's `permissionPolicyCeiling` to `ask` (never escalate).
3. **Human Stop while awaiting a plugin `confirm` / `ask` gate**: Clicking Stop immediately cancels the pending `DecisionGate`, aborts `caller.signal`, and does not invoke the plugin handler.
4. **Mixed Zod v3 / Zod v4 / external plugin schemas**: `AgentToolSpec` uses `inputJsonSchema` + optional `parseInput`, preventing `z.toJSONSchema()` crashes across plugin boundaries.
5. **Human/Unassigned card drag to `In Progress`**: Dragging a `human` or `unassigned` card to `running` updates status ONLY—never creates a worktree, never spawns a thread or ACP turn.

---

## Wave 1A — Foundation: `ctx.agentTools` Seam + `heph-collab` Permission Engine + Cross-Thread Reads

### Task 1.1: SDK, Kernel, and Daemon Permission Seam (`ctx.agentTools`)
**Files:**
- Modify: `packages/plugin-sdk/src/host.ts`, `packages/plugin-sdk/src/index.ts`, `packages/protocol/src/plugin.ts` (manifest permissions: add `"agentTools"` and `"desktop.browser.control"`)
- Modify: `packages/kernel/src/seams.ts`, `packages/kernel/src/context.ts`, `packages/kernel/src/index.ts`
- Modify: `packages/daemon/src/plugin-resolver.ts` (grant `"agentTools"` to bundled plugins; enforce manifest permission on external plugins)
- Test: `packages/kernel/src/kernel.test.ts`, `packages/plugin-sdk/src/plugin-sdk.test.ts`

**Interfaces:**
- Produces: `AgentToolRisk`, `AgentToolRoleScope`, `EffectivePermissionPolicy`, `AgentToolCallerContext`, `AgentToolConfirmPresentation`, `AgentToolSpec`, `RegisteredAgentTool`, `AgentToolRegistryService`, `HephHostContext["agentTools"]`.
- Validates `/^[a-z][a-z0-9_]{1,63}$/`, rejects duplicates and reserved built-in `COLLAB_TOOLS` names, auto-disposes via Cordis `ctx.effect`.

### Task 1.2: Dynamic `heph-collab` Bridge, T3code 4-Tier Permission Matrix & Workspace Cross-Thread Tools
**Files:**
- Modify: `plugins/channel-bus/src/collab-mcp.ts`
- Modify: `plugins/channel-bus/src/collab-bridge.ts`
- Modify: `plugins/channel-bus/src/channel-service.ts`
- Modify: `plugins/channel-bus/src/gate-service.ts` (support plugin-tool `DecisionGate.kind = "permission"` with `allowSessionOption`, setting `waiting_gate` on turn/member session and respecting Stop cancellation)
- Modify: `plugins/workbench-ui/src/components/ApprovalCard.tsx` (and `NeedsYouInbox` if needed) to render `source: "plugin_tool"` title/detail and `[Reject, Approve, Approve for session]` when `allowSessionOption` is true
- Test: `plugins/channel-bus/src/gates-and-mcp.test.ts`, `plugins/channel-bus/src/collab-bridge.test.ts`

**Interfaces:**
- Produces:
  - `collab.listTools` RPC (session-scoped, no `turnId` required)
  - `collab.invoke` dynamic plugin tool pipeline with `readonly < ask < accept_edits < full_access` matrix, `(threadId, agentProfileId, toolName)` session allow cache, `DecisionGate` suspension, `AbortSignal` propagation, 30KB UTF-8 truncation, structured audit log
  - Lead-only read tools: `workspace_list_threads`, `workspace_search_messages`, and Lead workspace-scoped `thread_read`.

---

## Wave 1B — Parallel Swarm: P0 Shared Kanban (`heph.todos`) & Daemon Diff Annotations (`heph.git-diff`)

### Task 1.3 (Worker A): Human ↔ Agent Shared Kanban (`heph.todos`, Scheme B, No `Auto-run`)
**Files:**
- Modify: `packages/protocol/src/automation.ts` (`WorkTodoAssigneeKindSchema`, `WorkTodoCreatorKindSchema`, `WorkTodoNoteSchema`, optional `prompt`, provenance fields)
- Modify: `packages/store/src/migrations.ts` (SQLite migration v8: `work_todos` columns + backfill + `work_todo_notes` table)
- Modify: `packages/store/src/todos-repo.ts` (or store todo repository), `packages/daemon/src/server.ts`, `packages/daemon/src/plugin-resolver.ts` (`todos.store.listNotes`, `todos.store.addNote`)
- Modify: `plugins/todos/src/host.ts` (remove `Auto-run`/`drain()`/`queueConfig`, add `todos.listNotes`/`todos.addNote`, support `permissionPolicyCeiling` on `todos.start`, enforce max-4 running concurrency cap on Agent-triggered `todo_start`, register 6 Agent tools: `todo_list`, `todo_get`, `todo_create`, `todo_start`, `todo_add_note`, `todo_update_status`)
- Modify: `plugins/todos/src/BoardView.tsx`, `TaskCard.tsx`, `TaskDialogs.tsx`, `todos.css`, `editor.css`, `view.tsx`, `client.tsx` (remove `Auto-run` UI, add `All / Mine / Agents / Unassigned` filter, unified `Assignee` selector hiding `Worktree` for human/unassigned, optional description, assignee & provenance badges, Detail dialog with diff summary + `View Diff` + `Merge` + `Request changes` + `work_todo_notes` timeline, register `todos.openCreateModal` client action)
- Modify: `plugins/workbench-ui/src/views/ChannelThreadView.tsx` (subtle message action button invoking `todos.openCreateModal` with message excerpt + `sourceChannelId`/`sourceThreadId`)
- Test: `packages/store/src/*.test.ts`, `plugins/todos/src/host.test.ts`, `plugins/todos/src/client.test.tsx`

### Task 1.4 (Worker B): Daemon-Persisted Diff Annotations + Agent Tools (`plugins/git-diff`)
**Files:**
- Modify: `plugins/git-diff/src/host.ts` (daemon storage via `ctx.storage` keyed by canonical `realpath(worktreePath)`, RPCs `diff.annotations.{list,add,update,setStatus,remove,clear}`, register `diff_list_annotations` [`read`] and `diff_resolve_annotation` [`write`])
- Modify: `plugins/git-diff/src/annotations-store.ts` & `DiffDrawer.tsx` (hydrate & persist through daemon RPC with optimistic updates; show Agent `resolutionNote` on resolved annotations)
- Test: `plugins/git-diff/src/host.test.ts`, `plugins/git-diff/src/DiffDrawer.test.tsx`

---

## Wave 2 — Parallel Swarm: P1 Workbench Tools (`terminal`, `automations`, `web-preview`)

### Task 2.1 (Worker A): `plugins/terminal` Read-Only Scrollback & `plugins/automations` Policy-Gated Tools
**Files:**
- Modify: `plugins/terminal/src/pty-host.ts`, `plugins/terminal/src/host.ts` (track `exitCode`, add `readScrollback({ maxLines, stripAnsi })`, workspace scoping via `workspaceId`/canonical `cwd`, register `terminal_list` [`read`] and `terminal_read` [`read`])
- Modify: `plugins/automations/src/host.ts` (register `automation_list` [`read`, `lead`], `automation_create` [`confirm`, `lead`], `automation_toggle` [`confirm`, `lead`], `automation_run_now` [`confirm`, `lead`] with rich `confirmSummary`)
- Test: `plugins/terminal/src/*.test.ts`, `plugins/automations/src/host.test.ts`

### Task 2.2 (Worker B): Consented Live Browser Control (`apps/desktop` + `heph-plugins/plugins/web-preview`)
**Files:**
- Modify (`heph-work`): `apps/desktop/src/browser-service.ts`, `apps/desktop/src/preload.ts`, `packages/plugin-sdk/src/client.ts` (extend `DesktopBrowserView` with `snapshot`, `consoleMessages`, `screenshot`, `click`, `type`, `pressKey` gated by `"desktop.browser.control"`)
- Modify/Create (`heph-plugins`): `plugins/web-preview/src/host-plugin.ts` (Host companion plugin registering WS relay `/api/plugins/web-preview/bridge` + 8 Agent tools: `browser_list_tabs`, `browser_snapshot`, `browser_console_messages`, `browser_screenshot` [attaches artifact], `browser_navigate` [same-origin only], `browser_click`, `browser_type`, `browser_press_key`)
- Modify (`heph-plugins`): `plugins/web-preview/src/WebPreviewPanel.tsx`, `client.tsx`, `package.json` (per-tab `Share with agents` & `Allow actions` toggle, cross-origin reset of both `Share` & `Allow actions`, workspace-scoped tab registration over WS bridge)
- Test: `apps/desktop/src/*.test.ts`, `heph-plugins/plugins/web-preview/src/*.test.tsx`

---

## Wave 3 — Parallel Swarm: P2 Ecosystem & Read-Only Tools (`github`, `skills`, `usage`)

### Task 3.1 (Worker A): External `heph.github` Agent Tools (`heph-plugins/plugins/github`)
**Files:**
- Modify (`heph-plugins`): `plugins/github/src/host.ts`, `plugins/github/src/gh.ts`, `plugins/github/package.json` (add `"agentTools"` permission; register `github_overview`, `github_pr_detail`, `github_issue_detail`, `github_failed_checks` [`read`], plus `github_create_pr`, `github_comment` [`confirm`, `lead`] with rich `confirmSummary`)
- Test: `heph-plugins/plugins/github/src/host.test.ts`

### Task 3.2 (Worker B): `plugins/skills` & `plugins/usage` Read-Only Agent Tools
**Files:**
- Modify: `plugins/skills/src/index.ts`, `plugins/skills/src/skills-scan.ts` (register `skills_list` [`read`] and `skills_read` [`read`] strictly resolved from scanned registry, never raw paths)
- Modify: `plugins/usage/src/host.ts` (register `usage_summary` [`read`, `lead`])
- Test: `plugins/skills/src/skills.test.ts`, `plugins/usage/src/host.test.ts`

---

## Wave 4 — Global Implicit State Machine & DRY Audit + Exhaustive E2E + Release

### Task 4.1: Joint Global Audit (Antigravity + Codex)
- Scan entire `heph-work` (and `heph-plugins`) for implicit state machines, duplicated state/helpers/reinvented wheels, UX/DX/AX friction; write structured audit report.

### Task 4.2: Parallel Codex Fix Swarm & Iterative Verification
- Resolve every confirmed audit finding via file-disjoint Codex workers without breaking any existing functionality.

### Task 4.3: Exhaustive E2E Suite, Visual QA, Packaging & Live Deployment
- Expand `tests/e2e/` to cover plugin Agent tools end-to-end (4-tier permission matrix & `Approve for session`, Human ↔ Agent Kanban creation/drag/notes/start/done/chat-to-task, daemon Diff annotations, Terminal/Automations/Skills/Usage tools).
- Run all quality gates, visual Playwright audit, commit & push `heph-work` and `heph-plugins`, build & verify `package:mac`, install & live-verify `/Applications/Heph Work.app`.
