# Heph Work Screens & Personas Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver Heph Work v2's Project-First collaboration workbench, global `agent_templates` library with independent per-project prompts, dual-layer Notion-style avatars (`@dicebear/notionists` + `faces.notion.com` uploads + ACP corner badges), and all 9 monochrome Morandi workbench screens across Milestones M1–M3.

**Architecture:** Retain the existing event-sourced `Workspace → Channel → Thread → Turn` engine (`Channel.leadAgentId NOT NULL`) and `@core/dsh-compat` isolation untouched; extend SQLite via migration v2 (`agent_templates`, `agent_profiles` extension + partial unique index for archived agents, `member_sessions` persona/reset columns), expose the matching daemon RPCs and sandboxed `/api/avatars` endpoints, and rebuild `@core/workbench-ui` into a Project-First expandable sidebar (`App Shell Inset` + `< Settings` secondary sidebar) covering all 9 workbench screen patterns.

**Tech Stack:** TypeScript (`strict`, ESM `NodeNext`), Node.js `>= 22.19.0` (`node:sqlite` WAL + foreign_keys), `cordis`, `zod`, `@agentclientprotocol/sdk`, React 19, Vite, Tailwind CSS v4, `@xterm/xterm`, `@dicebear/core` + `@dicebear/collection` (`notionists` CC0), Vitest, Playwright, Biome.

**Spec:** [docs/superpowers/specs/2026-12-25-heph-work-screens-and-personas-design.md](file:///Users/terenceliu/Downloads/development/codeg/docs/superpowers/specs/2026-12-25-heph-work-screens-and-personas-design.md)

## Global Constraints

- Node.js `>= 22.19.0`; SQLite persistence via `node:sqlite` (`WAL`, `foreign_keys = ON`); zero external DB drivers.
- Biome: 2-space indent, no semicolons, 80-char line width; TypeScript: `strict: true`, `noUnusedLocals: true`, `noUnusedParameters: true`.
- Red Line #1: `packages/*`, `@core/acp-runtime`, `@core/worktree`, `@core/channel-bus`, `@core/workbench-ui` must NEVER import `@core/dsh-compat` or `@deepseek-ai/*`.
- Red Line #2: Every `Channel` keeps non-null `leadAgentId` inside `memberAgentIds`; archiving an active non-DM lead is rejected until lead is reassigned.
- Red Line #3: Concurrent `@multiple writers` continue spawning isolated child Threads + Git Worktrees; non-Git folders fall back to `PathWriteLock`.
- Red Line #4: `<quoted_room_history>` escaping, `<agent_persona>` closing-tag escaping, `maxAutoHops = 5`, `handedOff` idempotency, human-only `DecisionGate` resolution, and Stop `stoppedThroughSequence` cutoff remain strictly enforced.
- Red Line #6: 90% pure neutral + `0.5px` hairline shadows + 18-color Morandi tokens; `Inter` + `JetBrains Mono`; `zh-CN` and `en` ONLY; every `<input>` and `<textarea>` guards CJK IME Enter via `isImeCompositionKey` (`isComposing || keyCode === 229 || key === "Process"`).
- Red Line #7: Single-user local-first + Bearer Token auth; never expose MCP `env` values or `daemon.token` to UI; never reflect `Access-Control-Allow-Origin: *`.
- Never execute DB external I/O inside SQLite transactions; keep control lane (`Stop`/gates) isolated from slow ACP/Worktree lanes.
- Local testing isolation: always run `heph-workd` with `--home /Users/terenceliu/.heph-work-v2 --port 8787` so legacy `~/.heph-work` / `app.codeg` (`:3090`) stays untouched.

## Review Focus

1. **Archive-then-recreate same agent name in a Project** (`Task 2`): partial unique index `WHERE archived_at IS NULL` permits creating a fresh active `Reviewer` after archiving the old one, while historical messages still render the archived agent via `includeArchived: true` without FK failure.
2. **Updating session-bound persona fields while a turn is `running` or `waiting_gate`** (`Task 2`, `Task 3`): `agent.update` sets `needs_session_reset = 1` without clearing `acp_session_id` mid-flight (so `Stop` still cancels the live handle), and the next turn (including after `LogicalFork`) opens a fresh session and injects `<agent_persona>`.
3. **Hostile / oversized / path-traversal `/api/avatars` requests** (`Task 4`): `POST /api/avatars` rejects `> 512 KB`, disallowed MIME types, and mismatched magic bytes; `GET /api/avatars/:id` rejects non-32-hex / `../` ids and always sends `Content-Security-Policy: sandbox; default-src 'none'` and `X-Content-Type-Options: nosniff`.
4. **CJK IME Enter & hotkey focus guards** (`Task 6`, `Task 8`): every new `<input>`/`<textarea>` ignores IME-confirm Enter, and pressing `1`/`2`/`3`/`ArrowUp`/`ArrowDown` in `Needs you` while focused in the search box or note field never resolves or switches a gate.
5. **Refusing unsafe lead archive and active worktree removal** (`Task 2`, `Task 3`, `Task 9`): `agent.archive` refuses an agent that is `leadAgentId` of any non-DM channel; `worktree.remove` refuses removal when any bound turn is `running` or `waiting_gate`, and UI requires confirmation when `worktree.status` reports `dirty: true`.

---

## File Structure Overview

- `packages/protocol/src/`: `persona.ts` (new: `personaConfigHash`, `formatAgentPersonaBlock`, `normalizeGateOption`), `entities.ts`, `events.ts`, `index.ts`.
- `packages/store/src/`: `migrations.ts` (v2), `orchestrator.ts`, `repositories.ts`, `index.ts`.
- `plugins/acp-runtime/src/`: `presets.ts` (`probePresets`), `logical-fork.ts`, `index.ts`.
- `plugins/worktree/src/`: `worktree-manager.ts` (`getWorktreeStatus`), `index.ts`.
- `plugins/channel-bus/src/`: `channel-service.ts`, `gate-service.ts`.
- `packages/daemon/src/`: `avatars.ts` (new: validated upload/read handlers), `server.ts`.
- `plugins/workbench-ui/src/`:
  - Primitives & shared: `primitives/AgentAvatar.tsx`, `components/AvatarPicker.tsx`, `stores.ts`, `hydration.ts`, `rpc-client.ts`, `routes.ts`, `app-context.tsx`, `i18n/{zh-CN,en}.ts`.
  - M1 views/panels: `components/Sidebar.tsx`, `components/CreateProjectModal.tsx`, `components/CreateThreadModal.tsx`, `components/ProjectTeamPanel.tsx`, `components/ResizableInspector.tsx`, `components/ActivityDrawer.tsx`, `views/AgentsRosterView.tsx`, `views/ChannelThreadView.tsx`, `views/DmView.tsx`, `components/TurnStream.tsx`, `components/ChildWorktreeCards.tsx`, `components/ChatComposer.tsx`, `views/WorkbenchShell.tsx`, `main.tsx`.
  - M2 views: `components/NeedsYouInbox.tsx`, `views/SettingsPreferencesView.tsx`, `views/SettingsWorkspacesView.tsx`, `views/SettingsPermissionsView.tsx`, `views/SettingsPluginsView.tsx`, `views/SettingsDaemonView.tsx`, `views/OnboardingView.tsx`.
  - M3 views: `views/TasksBoardView.tsx`, `views/HandoffsView.tsx`.

---

# Milestone 1 — Core Data Model, Dual-Layer Avatars & Project-First Workbench

### Task 1: Protocol schemas, event types & persona prompt helpers

**Files:**
- Create: `packages/protocol/src/persona.ts`
- Modify: `packages/protocol/src/entities.ts`, `packages/protocol/src/events.ts`, `packages/protocol/src/index.ts`
- Test: `packages/protocol/src/protocol.test.ts`

**Interfaces:**
- Produces:
  - `MorandiAvatarToneSchema`, `MorandiAvatarTone`, `AgentAvatarSchema`, `AgentAvatar`, `AgentTemplateSchema`, `AgentTemplate`
  - `GateOptionSchema`, `GateOption`, `NormalizedGateOption` (`{ label: string; value: string; description?: string }`)
  - Extended `AgentProfileSchema` (`templateId?: string`, `avatar?: AgentAvatar`, `systemPrompt?: string`, `updatedAt?: string`, `archivedAt?: string`)
  - Extended `MemberSessionSchema` (`needsSessionReset?: boolean`, `appliedPersonaHash?: string`)
  - Extended `StoreDomainEventSchema`: `workspace.updated`, `agent_template.created`, `agent_template.updated`, `agent_template.deleted` (global events carry `workspaceId: "*"`)
  - `personaConfigHash(agent: Pick<AgentProfile, "systemPrompt" | "providerId" | "role" | "permissionPolicy" | "hostToolsPolicy">): string` (deterministic pure-JS SHA/FNV-safe hex digest — keep `@heph/protocol` browser-safe with zero `node:crypto` imports!)
  - `formatAgentPersonaBlock(agent: Pick<AgentProfile, "name" | "role" | "systemPrompt">): string | undefined` (returns `undefined` when trimmed `systemPrompt` is empty; escapes literal `</agent_persona>` case-insensitively and attribute quotes in `name`)
  - `normalizeGateOption(raw: unknown): NormalizedGateOption | undefined`

- [ ] **Step 1: Write failing protocol tests in `packages/protocol/src/protocol.test.ts`**
  - Assert `AgentAvatarSchema` accepts `{ kind: "notionists", seed: "arch", bgTone: "violet" }` and `{ kind: "uploaded", avatarId: "a".repeat(32), mimeType: "image/png" }`, and rejects `"../etc"`, short hex, or `"image/gif"`.
  - Assert `AgentTemplateSchema` and extended `AgentProfileSchema` / `MemberSessionSchema` round-trip all new optional fields.
  - Assert `StoreDomainEventSchema` accepts `workspace.updated` and `agent_template.{created,updated,deleted}` with `workspaceId: "*"`.
  - Assert `personaConfigHash` changes when any of `systemPrompt`, `providerId`, `role`, `permissionPolicy`, or `hostToolsPolicy` changes, and stays identical when `name`/`avatar`/`description` change.
  - Assert `formatAgentPersonaBlock` returns `undefined` for blank prompts and escapes `</agent_persona>` / `</AGENT_PERSONA>`.
  - Assert `normalizeGateOption("Kafka")` → `{ label: "Kafka", value: "Kafka" }` and `normalizeGateOption({ label: "SQS", description: "Managed" })` → `{ label: "SQS", value: "SQS", description: "Managed" }`.

- [ ] **Step 2: Run test to verify failure**
  - Run: `pnpm --filter @heph/protocol test`
  - Expected: FAIL with missing exports/schemas.

- [ ] **Step 3: Implement schemas and `persona.ts` helpers**
  - Edit `entities.ts`, `events.ts`, create `persona.ts` (pure TS, zero Node built-ins so `@core/workbench-ui` stays browser-clean), re-export from `index.ts`.

- [ ] **Step 4: Run tests, typecheck & build**
  - Run: `pnpm --filter @heph/protocol build && pnpm --filter @heph/protocol test && pnpm --filter @heph/protocol typecheck`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add packages/protocol && git commit -m "feat(protocol): add avatar, agent template, gate option, and persona helpers"`

---

### Task 2: Store migration v2, `agent_templates`, archive & session-reset semantics

**Files:**
- Modify: `packages/store/src/migrations.ts`, `packages/store/src/orchestrator.ts`, `packages/store/src/repositories.ts`, `packages/store/src/index.ts`
- Test: `packages/store/src/store.test.ts`

**Interfaces:**
- Consumes: Task 1 types, `StoreDomainEventSchema`.
- Produces:
  - Migration v2 in `MIGRATIONS` (note: run the 12-step `agent_profiles` rebuild with `PRAGMA foreign_keys = OFF` outside the transaction or around the migration runner, verify `PRAGMA foreign_key_check` returns 0 rows before restoring `PRAGMA foreign_keys = ON`, and create `idx_agent_profiles_active_name` `ON agent_profiles(workspace_id, name) WHERE archived_at IS NULL`, plus `member_sessions.needs_session_reset` and `member_sessions.applied_persona_hash`).
  - `store.agentTemplates`: `create`, `update`, `delete`, `get`, `list` (dispatches `agent_template.{create,update,delete}` commands emitting `workspaceId: "*"` events).
  - `store.workspaces.update(id, { name })` (`workspace.update` command; rejects empty name; does NOT accept `rootPath`).
  - `store.agents.create`: accepts optional `templateId`, `avatar`, `systemPrompt` (when `templateId` is provided, fills unset fields from the template snapshot; stores independent copy).
  - `store.agents.update(id, patch)`: accepts `name?`, `providerId?`, `description?`, `systemPrompt?`, `avatar?`, `role?`, `permissionPolicy?`, `hostToolsPolicy?`; sets `updated_at = now()`; when any of `systemPrompt`, `providerId`, `role`, `permissionPolicy`, `hostToolsPolicy` actually changed, executes `UPDATE member_sessions SET needs_session_reset = 1 WHERE agent_profile_id = ?` in the same transaction WITHOUT clearing `acp_session_id`.
  - `store.agents.archive(id)`: rejects if `agent.id` is `lead_agent_id` of any `kind = 'channel'` channel; removes from non-DM `channel_members`; sets `archived_at = now()`, `updated_at = now()`; emits **`agent_profile.updated`** (NOT `agent_profile.removed`).
  - `store.agents.remove(id)`: rejects with a clear error when referenced by `messages`, `turns`, or `member_sessions` (hinting to use `archive`), keeping hard-delete strictly for unreferenced rows (`agent_profile.removed`).
  - `store.agents.listByWorkspace(workspaceId, opts?: { includeArchived?: boolean })`: defaults to `includeArchived: false` (filters `archived_at IS NULL`).
  - `store.memberSessions.markPersonaApplied(threadId, agentProfileId, personaHash)` (clears `needs_session_reset = 0` and stores `applied_persona_hash`).
  - `store.gates.list(filter?: { workspaceId?: string; status?: "pending" | "resolved" | "cancelled" | "all"; limit?: number }): DecisionGate[]` (ordered `created_at DESC`, default `limit = 100`).

- [ ] **Step 1: Write failing store tests in `packages/store/src/store.test.ts`**
  - Migration v1 → v2 test: seed a v1 SQLite DB containing a workspace, agent, channel, thread, message, and turn; run `openStore`; assert `PRAGMA user_version = 2`, `PRAGMA foreign_key_check` is empty, and existing rows remain readable.
  - Review Focus #1 test: archive agent `"Reviewer"` with an existing message, assert `agent.archive` emits `agent_profile.updated` with `archivedAt`, `listByWorkspace(wsId)` excludes it, `listByWorkspace(wsId, { includeArchived: true })` includes it, and creating a new active `"Reviewer"` succeeds.
  - Review Focus #5 test: archiving an active non-DM channel `leadAgentId` throws; archiving after `reassignLead` succeeds.
  - Review Focus #2 test: updating `systemPrompt` or `providerId` while a `member_session` has `status: "waiting_gate"` and `acpSessionId: "s1"` keeps `acpSessionId === "s1"` and sets `needsSessionReset === true`.
  - Snapshot-copy isolation test: create template `"Architect"`, create agent from `templateId`, update template's `systemPrompt`, assert the project agent's `systemPrompt` is unchanged.
  - Hard-delete guard test: `agent.remove` throws on an agent referenced by a message; succeeds on an unreferenced agent and emits `agent_profile.removed`.
  - `gates.list` test: returns pending + resolved filtered by `workspaceId`, `status`, and `limit` in descending `createdAt` order.

- [ ] **Step 2: Run test to verify failure**
  - Run: `pnpm --filter @heph/store test`
  - Expected: FAIL.

- [ ] **Step 3: Implement migration v2, orchestrator commands, mappers & repositories**
  - Update `migrations.ts` (note: wrap migration loop cleanly when toggling `foreign_keys` before `BEGIN IMMEDIATE`), `orchestrator.ts`, `repositories.ts`, and `index.ts`.

- [ ] **Step 4: Run tests, typecheck & build**
  - Run: `pnpm --filter @heph/store build && pnpm --filter @heph/store test && pnpm --filter @heph/store typecheck`
  - Expected: PASS (including all 14 existing store tests).

- [ ] **Step 5: Commit**
  - `git add packages/store && git commit -m "feat(store): add v2 migration for agent templates, archive, and persona reset"`

---

### Task 3: Plugin hooks — `acp.probePresets`, `LogicalFork` persona injection, `worktree.{create,status,remove}`, `gate.list`

**Files:**
- Modify: `plugins/acp-runtime/src/presets.ts`, `plugins/acp-runtime/src/logical-fork.ts`, `plugins/acp-runtime/src/index.ts`
- Modify: `plugins/worktree/src/worktree-manager.ts`, `plugins/worktree/src/index.ts`
- Modify: `plugins/channel-bus/src/channel-service.ts`, `plugins/channel-bus/src/gate-service.ts`
- Test: `plugins/acp-runtime/src/acp-runtime.test.ts`, `plugins/acp-runtime/src/logical-fork.test.ts`, `plugins/worktree/src/worktree.test.ts`, `plugins/channel-bus/src/channel-routing.test.ts`, `plugins/channel-bus/src/gates-and-mcp.test.ts`

**Interfaces:**
- Consumes: Task 1 (`personaConfigHash`, `formatAgentPersonaBlock`), Task 2 (`markPersonaApplied`, `gates.list`, `needsSessionReset`, `appliedPersonaHash`).
- Produces:
  - `probePresets(overrides?)` + RPC `acp.probePresets` returning `Array<{ id: string; label: string; available: boolean; channel: "binary" | "npx" | "uvx" | "missing"; command?: string }>` (uses `which`/`where` only — NEVER executes `npx` downloads).
  - `WorktreeManager.getWorktreeStatus(worktreeId)` returning `{ worktreeId: string; path: string; branch: string; dirty: boolean; changedFiles: number; activeTurns: number; isGit: boolean }`.
  - RPCs in `@core/worktree`: `worktree.create` (`{ workspaceId, repoPath, threadId, baseRef? }` defaulting `baseRef = "HEAD"`), `worktree.status` (`{ worktreeId }`), `worktree.remove` (`{ worktreeId }` — throws if any bound thread has a `running` or `waiting_gate` turn before touching DB/disk).
  - RPC in `@core/channel-bus`: `gate.list` (`{ workspaceId?, status?: "pending" | "resolved" | "cancelled" | "all", limit?: number }`) backed by `GateService.listGates`.
  - `ChannelBusEngine.executeTurn`: when `session.needsSessionReset === true`, skips `resumeSessionId` and opens a fresh ACP session replaying the room; when `!resumedLive || session.appliedPersonaHash !== personaConfigHash(agent)`, prepends `formatAgentPersonaBlock(agent)` (if defined) before fork prefix / `<quoted_room_history>` / `wakeNote`, then calls `store.memberSessions.markPersonaApplied(thread.id, agent.id, personaConfigHash(agent))`.
  - `ForkEngine.hydrateLazyForkSession`: when hydrating with a fork prefix (or fresh session), prepends `formatAgentPersonaBlock(agent)` if defined and calls `markPersonaApplied`.

- [ ] **Step 1: Write failing plugin tests**
  - `acp-runtime.test.ts`: `probePresets` reports `"binary"` for present override/binary, `"npx"` without running npx, and `"missing"` when absent.
  - `logical-fork.test.ts`: forked thread hydrates with `<agent_persona>` prepended before the fork prefix and records `appliedPersonaHash`.
  - `worktree.test.ts`: `getWorktreeStatus` detects clean vs dirty files and active turns; `removeWorktree` throws when a bound turn is `running` or `waiting_gate` and preserves disk/DB rows.
  - `channel-routing.test.ts` (Review Focus #2): turn 1 injects `<agent_persona>` v1; updating `systemPrompt` to v2 while a session is `waiting_gate` leaves `acpSessionId` intact for `stopThread`, then the next turn forces a fresh ACP session injecting v2 and clears `needsSessionReset`.
  - `gates-and-mcp.test.ts`: `gate.list` returns resolved + pending gates filtered by `status` and `workspaceId`.

- [ ] **Step 2: Run targeted tests to verify failures**
  - Run: `pnpm --filter @core/acp-runtime test && pnpm --filter @core/worktree test && pnpm --filter @core/channel-bus test`
  - Expected: FAIL on new tests.

- [ ] **Step 3: Implement changes across the three plugins**
  - Keep `plugins/channel-bus` free of any runtime dependency on `@core/dsh-compat` or `@core/acp-runtime` implementation internals; reuse `formatAgentPersonaBlock` and `personaConfigHash` from `@heph/protocol`.

- [ ] **Step 4: Run plugin builds, tests & typechecks**
  - Run: `pnpm --filter @core/acp-runtime build && pnpm --filter @core/worktree build && pnpm --filter @core/channel-bus build && pnpm --filter @core/acp-runtime test && pnpm --filter @core/worktree test && pnpm --filter @core/channel-bus test`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add plugins/acp-runtime plugins/worktree plugins/channel-bus && git commit -m "feat(plugins): add persona injection, preset probing, worktree status/remove guards, and gate.list"`

---

### Task 4: Daemon RPC wiring & sandboxed `/api/avatars` endpoints

**Files:**
- Create: `packages/daemon/src/avatars.ts`
- Modify: `packages/daemon/src/server.ts`
- Test: `packages/daemon/src/daemon.test.ts`

**Interfaces:**
- Consumes: Task 2 repositories (`workspace.update`, `agentTemplates.*`, `agents.{create,update,archive,listByWorkspace}`, `channels.{addMember,removeMember,reassignLead}`).
- Produces:
  - New/updated RPCs in `server.ts`: `workspace.update`, `agentTemplate.{list,create,update,delete}`, extended `agent.create` (`templateId?`, `avatar?`, `systemPrompt?`), `agent.update` (accepts `agentId` and maps it to store command `id`, plus `name?`, `providerId?`, `description?`, `systemPrompt?`, `avatar?`, `role?`, `permissionPolicy?`, `hostToolsPolicy?`), `agent.archive` (`{ agentId }`), `agent.list` (`{ workspaceId, includeArchived? }`), `channel.{addMember,removeMember,reassignLead}`.
  - `POST /api/avatars` (Bearer auth, max `512 * 1024` bytes, accepts `multipart/form-data` or raw binary with `Content-Type`, validates MIME + magic bytes for PNG/JPEG/WEBP and non-empty SVG XML, writes `<homeDir>/avatars/<32hex>.<ext>`, returns `201 { avatarId, mimeType, size }`).
  - `GET /api/avatars/:id` (Bearer or session cookie auth, validates `/^[a-f0-9]{32}$/`, responds with `Content-Security-Policy: sandbox; default-src 'none'`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, max-age=31536000, immutable`).
  - Optional `allowOrigins?: string[]` in `DaemonOptions` for explicit CORS + `OPTIONS` preflight (never emits `*`).

- [ ] **Step 1: Write failing daemon tests in `packages/daemon/src/daemon.test.ts`**
  - RPC round-trip for `agentTemplate.{create,list,update,delete}`, `agent.create` from `templateId`, `agent.update`, `agent.archive`, `agent.list({ includeArchived: true })`, `workspace.update`, `channel.{addMember,removeMember,reassignLead}`.
  - Review Focus #3: `POST /api/avatars` succeeds for valid PNG (`201`), valid SVG (`201`), rejects `513 KB` (`413`), rejects mismatched magic bytes (`400`), rejects `image/gif` (`400`). `GET /api/avatars/:id` returns exact bytes + `CSP: sandbox; default-src 'none'` + `X-Content-Type-Options: nosniff`; `GET /api/avatars/..%2fdaemon.token` returns `400`/`404` and requires auth (`401` without token/cookie).

- [ ] **Step 2: Run test to verify failure**
  - Run: `pnpm --filter @heph/daemon test`
  - Expected: FAIL.

- [ ] **Step 3: Create `packages/daemon/src/avatars.ts` and wire RPCs/routes in `packages/daemon/src/server.ts`**
  - Reuse existing `readBody`, `parseMultipart`, `PayloadTooLargeError`, and auth helpers in `server.ts`.

- [ ] **Step 4: Run daemon build, test & typecheck**
  - Run: `pnpm --filter @heph/daemon build && pnpm --filter @heph/daemon test && pnpm --filter @heph/daemon typecheck`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add packages/daemon && git commit -m "feat(daemon): add template/persona RPCs and sandboxed avatar endpoints"`

---

### Task 5: Workbench UI stores, hydration, offline Notion avatars & `AvatarPicker`

**Files:**
- Modify: `plugins/workbench-ui/package.json` (add `@dicebear/core`, `@dicebear/collection`)
- Modify: `plugins/workbench-ui/src/stores.ts`, `plugins/workbench-ui/src/hydration.ts`, `plugins/workbench-ui/src/rpc-client.ts`, `plugins/workbench-ui/src/i18n/zh-CN.ts`, `plugins/workbench-ui/src/i18n/en.ts`, `plugins/workbench-ui/src/styles/tokens.css`
- Create: `plugins/workbench-ui/src/primitives/AgentAvatar.tsx`, `plugins/workbench-ui/src/components/AvatarPicker.tsx`
- Test: `plugins/workbench-ui/src/stores.test.ts`, `plugins/workbench-ui/src/workbench-ui.test.tsx`

**Interfaces:**
- Consumes: Task 1 types (`AgentAvatar`, `AgentTemplate`, `MorandiAvatarTone`), Task 4 endpoints (`POST /api/avatars`, `GET /api/avatars/:id`, `agentTemplate.list`, `agent.list({ includeArchived: true })`, `gate.list`).
- Produces:
  - `stores.agentTemplate: Store<readonly AgentTemplate[]>` + reducers for `workspace.updated`, `agent_template.{created,updated,deleted}` (`agent_profile.updated` already upserts archived snapshots).
  - `hydrateStores`: fetches `agentTemplate.list`, `agent.list({ workspaceId, includeArchived: true })`, and `gate.list({ status: "all", limit: 100 })` (falling back to `gate.listPending` / `[]` on minimal daemons).
  - `DaemonRpcClient.uploadAvatar(file: File | Blob): Promise<{ avatarId: string; mimeType: string; size: number }>` and `DaemonRpcClient.avatarUrl(avatarId: string): string`.
  - `<AgentAvatar avatar? providerId name size={"xs"|"sm"|"md"|"lg"} ringBg? />`: deterministic fallback `{ kind: "notionists", seed: name, bgTone: hashTone(name) }`; memoized offline `@dicebear/core` `createAvatar(notionists, { seed })` SVG data URI; `<img>` for `uploaded` avatars; bottom-right `AgentIcon` badge with `1.5px` cutout ring for `sm`/`md`/`lg` (`xs` renders portrait only).
  - `<AvatarPicker value providerId name onChange />`: `lg` preview, shuffle seed, 8 Morandi tone swatches, upload button (`POST /api/avatars`), external link `https://faces.notion.com`.
  - CSS variables for 8 avatar tones (`--avatar-violet`, `--avatar-blush`, `--avatar-almond`, `--avatar-parchment`, `--avatar-teal`, `--avatar-moss`, `--avatar-steel`, `--avatar-greige`) in light & dark themes.

- [ ] **Step 1: Install DiceBear dependencies**
  - Run: `pnpm --filter @core/workbench-ui add @dicebear/core @dicebear/collection`
  - Confirm `notionists` imports cleanly offline (no runtime network calls).

- [ ] **Step 2: Write failing tests in `stores.test.ts` and `workbench-ui.test.tsx`**
  - `stores.test.ts`: `agent_template.{created,updated,deleted}` and `workspace.updated` mutate stores cleanly; `agent_profile.updated` with `archivedAt` keeps the record in `stores.agent` (never removes it); `agent_profile.removed` still drops the record.
  - `workbench-ui.test.tsx`: `AgentAvatar` renders offline `notionists` data URI deterministically for legacy agents without `avatar`, omits badge at `size="xs"`, renders ACP corner badge at `size="md"`/`"lg"`, and renders `/api/avatars/<id>` for `uploaded`. `AvatarPicker` shuffles seed, switches Morandi tone, and uploads a file through `client.uploadAvatar`.

- [ ] **Step 3: Run tests to verify failures**
  - Run: `pnpm --filter @core/workbench-ui test`
  - Expected: FAIL.

- [ ] **Step 4: Implement stores, hydration, rpc-client, tokens, i18n, `AgentAvatar`, and `AvatarPicker`**
  - Keep both `zh-CN.ts` and `en.ts` strictly aligned on all new keys (`projects`, `tasks`, `mainThread`, `newProject`, `newThread`, `newDm`, `avatarShuffle`, `avatarUpload`, `facesHint`, `systemPrompt`, `saveAsTemplate`, `resetFromTemplate`, `projectCustom`, `fromTemplate`, `archiveMember`, `archived`, `open`, `resolved`, `later`, `activity`, `team`, `preferences`, `workspaces`, `permissions`, `acpClis`, `cliReady`, `cliNpx`, `cliMissing`, `reprobe`, etc.).

- [ ] **Step 5: Run build, tests & typecheck**
  - Run: `pnpm --filter @core/workbench-ui build && pnpm --filter @core/workbench-ui test && pnpm --filter @core/workbench-ui typecheck`
  - Expected: PASS.

- [ ] **Step 6: Commit**
  - `git add pnpm-lock.yaml plugins/workbench-ui && git commit -m "feat(workbench-ui): add offline Notion avatars, AvatarPicker, and template stores"`

---

### Task 6: Project-First routes, collapsible `Sidebar`, `AgentsRosterView` & `ProjectTeamPanel`

**Files:**
- Modify: `plugins/workbench-ui/src/routes.ts`, `plugins/workbench-ui/src/app-context.tsx`, `plugins/workbench-ui/src/components/Sidebar.tsx`, `plugins/workbench-ui/src/views/WorkbenchShell.tsx`, `plugins/workbench-ui/src/main.tsx`
- Create: `plugins/workbench-ui/src/components/CreateProjectModal.tsx`, `plugins/workbench-ui/src/components/CreateThreadModal.tsx`, `plugins/workbench-ui/src/views/AgentsRosterView.tsx`, `plugins/workbench-ui/src/components/ProjectTeamPanel.tsx`
- Test: `plugins/workbench-ui/src/workbench-ui.test.tsx`

**Interfaces:**
- Consumes: Task 5 (`stores.agentTemplate`, `AgentAvatar`, `AvatarPicker`, `i18n`).
- Produces:
  - Extended `MainRoute`:
    - `{ kind: "dm"; channelId: string; threadId?: string }`
    - `{ kind: "channel"; channelId: string; threadId: string }`
    - `{ kind: "needs-you" }`
    - `{ kind: "tasks" }`
    - `{ kind: "agents" }`
    - `{ kind: "settings-preferences" | "settings-workspaces" | "settings-permissions" | "settings-plugins" | "settings-mcp" | "settings-daemon" }`
  - Extended `InspectorState`: adds `{ kind: "activity"; threadId: string; title: string }` and `{ kind: "team"; workspaceId: string; channelId?: string }`, plus `{ kind: "diff" | "terminal" }` carrying optional `workspaceId` / `channelId` / `worktreePath` so tab switching keeps context.
  - `Sidebar`: `238px` inset rail with `mode: "main" | "settings"` toggle (`⚙` enters `< Settings`, `< Back to app` returns). Main mode shows `Search… ⌘K`, `Needs you`, `Tasks`, `Agents`, collapsible `Projects` tree (each Project defaults expanded when `workspaces.length <= 3`, otherwise active project only; shows `✦ Main` with `nav-channel-<mainChannelId>`, child/task Threads, secondary legacy `#channel` rows, and 1v1 rows with `nav-agent-<agentId>` and `AgentAvatar sm`; `Projects +` opens `CreateProjectModal`, row `+` opens `CreateThreadModal`). Footer shows `daemon-chip` + `⚙` + theme toggle.
  - `CreateProjectModal`: creates `Workspace`, optionally clones selected global `AgentTemplate`s (or quick-adds a starter role), creates primary `kind: "channel"` + starter thread, and navigates to `✦ Main`. All inputs guard CJK IME + global `Escape`.
  - `CreateThreadModal`: creates either a new task Thread (with optional worktree checkbox calling `worktree.create` with `baseRef: "HEAD"`; disabled with hint on non-Git folder) or a 1v1 chat (lazily creating the agent's `kind: "dm"` channel if missing, then adding a new thread).
  - `AgentsRosterView` (`Agent / Agents`): `All / Writer / Readonly` filter, `+ New agent`, card grid with `AgentAvatar lg`, `acp.probePresets` status dot (`Ready` / `npx` / `Missing`), project usage count; right edit drawer with `AvatarPicker`, name, `providerId` dropdown, role, permissionPolicy, hostToolsPolicy, base `systemPrompt`, Save & Delete.
  - `ProjectTeamPanel`: project-scoped member list showing `AgentAvatar md`, `Lead`/`Writer`/`RO` badge, source label (`fromTemplate` / `projectCustom`), inline `systemPrompt`/avatar/role/policy editor, `Reset from template`, `Save as template`, `Set Lead`, `Pull from global library` (independent copy), `New project-only agent`, `Archive` (blocks archiving active Lead with inline error).

- [ ] **Step 1: Write failing UI tests in `workbench-ui.test.tsx`**
  - `Sidebar` renders collapsible `Projects` tree with `✦ Main`, task threads, secondary legacy `#channels`, and 1v1 agent rows (filtering out archived agents), and toggles into `< Settings` mode via `sidebar-settings-button`.
  - Review Focus #4: `CreateProjectModal`, `CreateThreadModal`, and `AgentsRosterView` editor ignore IME-confirm Enter (`isComposing: true, keyCode: 229`).
  - `ProjectTeamPanel` pulls a global template via `agent.create` (`templateId`), saves an edited project prompt via `agent.update`, supports `Save as template` (`agentTemplate.create`) and `Reset from template`, and disables/reports error on archiving the current Lead.

- [ ] **Step 2: Run test to verify failure**
  - Run: `pnpm --filter @core/workbench-ui test`
  - Expected: FAIL.

- [ ] **Step 3: Implement routes, context, modals, `Sidebar`, `AgentsRosterView`, `ProjectTeamPanel`, `WorkbenchShell` & `main.tsx` auto-selection**
  - On boot (`main.tsx`), route to `✦ Main` of first workspace (or `Onboarding` in Task 10 when `workspaces.length === 0`). Keep `nav-channel-*`, `nav-agent-*`, `sidebar-toggle`, `daemon-chip` testids clean.

- [ ] **Step 4: Run build, tests & typecheck**
  - Run: `pnpm --filter @core/workbench-ui build && pnpm --filter @core/workbench-ui test && pnpm --filter @core/workbench-ui typecheck`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add plugins/workbench-ui && git commit -m "feat(workbench-ui): add Project-First sidebar, global Agents roster, and Project Team panel"`

---

### Task 7: Upgraded `Agent / Thread`, `ResizableInspector` (`Diff | Terminal | Activity | Team`) & M1 Gate

**Files:**
- Create: `plugins/workbench-ui/src/components/ResizableInspector.tsx`, `plugins/workbench-ui/src/components/ActivityDrawer.tsx`
- Modify: `plugins/workbench-ui/src/views/ChannelThreadView.tsx`, `plugins/workbench-ui/src/views/DmView.tsx`, `plugins/workbench-ui/src/components/TurnStream.tsx`, `plugins/workbench-ui/src/components/ChildWorktreeCards.tsx`, `plugins/workbench-ui/src/components/ChatComposer.tsx`, `plugins/workbench-ui/src/components/DiffDrawer.tsx`, `plugins/workbench-ui/src/components/TerminalDrawer.tsx`, `plugins/workbench-ui/src/views/WorkbenchShell.tsx`
- Modify (selector sync): `plugins/workbench-ui/src/workbench-ui.test.tsx`, `tests/e2e/multi-agent-workbench.e2e.test.ts`

**Interfaces:**
- Consumes: Task 5 (`AgentAvatar`), Task 6 (`ProjectTeamPanel`, extended `InspectorState`, `CreateThreadModal`).
- Produces:
  - `ResizableInspector`: draggable left-edge divider (`320px–640px`, persisted under `localStorage["heph.inspectorWidth"]`), unified 46px header `SegmentedControl` switching `Diff | Terminal | Activity | Team` + plugin `inspectorTab` slots.
  - `ActivityDrawer`: real `turn_events` timeline (thinking → tool_call → tool_result → diff → error) with duration ms (zero fake `$cost`).
  - `ChannelThreadView` & `DmView`: Project/Thread breadcrumb header, Team button, `+ Thread / Fork`, `Stop`, `Diff`, `Terminal` (`Thread | Handoffs` toggle is added in Task 12 alongside `HandoffsView` so M1 ships with zero empty tabs); `DmView` honors optional `threadId` prop (defaulting to `channelThreads.at(-1)`).
  - `TurnStream`: `AgentAvatar md` on agent turn headers (including archived historical agents), `AgentAvatar xs` inside inline `@mention` chips, upgraded tool foldout (`✓ Ran N tools · Xs` using real event timestamps when available), artifact/Diff chips linking straight to Inspector `Diff`.
  - `ChildWorktreeCards` & `ChatComposer`: `AgentAvatar sm` with corner ACP badge (archived agents excluded from `@mention` menu & member strip).

- [ ] **Step 1: Write failing tests for `ResizableInspector`, `ActivityDrawer`, and `TurnStream` tool summary**
  - Assert `ResizableInspector` switches between `Diff`, `Terminal`, `Activity`, and `Team` and clamps drag width within `[320, 640]`.
  - Assert `ActivityDrawer` renders real `turn_events` in sequence order with zero cost placeholder.
  - Assert `TurnStream` still renders an archived agent's `AgentAvatar` and name on historical messages while `ChatComposer` excludes that archived agent from `@mention` candidates.
  - Update affected sidebar selector assertions in `workbench-ui.test.tsx` and `tests/e2e/multi-agent-workbench.e2e.test.ts` for the Project-First tree.

- [ ] **Step 2: Run tests to verify failures**
  - Run: `pnpm --filter @core/workbench-ui test`
  - Expected: FAIL.

- [ ] **Step 3: Implement `ResizableInspector`, `ActivityDrawer`, and upgraded thread/stream/composer views**

- [ ] **Step 4: Run full Milestone 1 verification gate**
  - Run: `pnpm build && pnpm test && pnpm typecheck && pnpm lint && pnpm check:boundaries && pnpm test:e2e`
  - Expected: exit 0 across all 6 checks.
  - Visually verify M1 in `ego-browser` (1440×900 2× light & dark against isolated `~/.heph-work-v2:8787`): Project-First expandable sidebar, `AgentAvatar` + ACP badges, `Agents` roster, `Team` drawer with independent Prompt edit, `ResizableInspector` switching `Diff / Terminal / Activity / Team`.

- [ ] **Step 5: Commit M1**
  - `git add plugins/workbench-ui tests/e2e && git commit -m "feat(workbench-ui): upgrade Agent/Thread with dual-layer avatars and resizable multi-tab inspector"`

---

# Milestone 2 — Decision Center, Unified Settings & Onboarding

### Task 8: Upgraded `Needs you` Decision Center (`Agent / Inbox` + `Agent / Decisions`)

**Files:**
- Modify: `plugins/workbench-ui/src/components/NeedsYouInbox.tsx`
- Test: `plugins/workbench-ui/src/workbench-ui.test.tsx`

**Interfaces:**
- Consumes: Task 1 (`normalizeGateOption`), Task 3 (`gate.list`), Task 5 (`AgentAvatar`, `stores.gate` containing pending + resolved), Task 6 (`MainRoute`).
- Produces:
  - 3-column `280px | 1fr | 270px` inbox with:
    - Left column: search input (IME-guarded), `Open / Resolved` `SegmentedControl`, filtered list showing requesting agent `AgentAvatar sm`, Project name, relative time, gate kind dot.
    - Center column: `1 / N` + `↑ ↓` pager; `permission` view highlights command & path in monospace (+ diff preview button when worktree exists); `question` view renders normalized numbered `1` / `2` / `3` option cards; note `<input>` (IME-guarded); `Approve / Deny / Later` (`Later` is purely client-side rotation to the end of the pending order — NEVER calls `gate.cancel`); auto-advances to next pending gate after resolve.
    - Right `bg-tray` column: real status, Project, Thread (clickable jump), Worktree, attached Artifacts.
    - Keyboard shortcuts (`1`–`9` option pick, `ArrowUp`/`ArrowDown` queue nav, `Enter` submit when safe): **strictly suppressed** when `event.target` is `<input>`, `<textarea>`, `<select>`, `contentEditable`, or `isImeCompositionKey(event)`.

- [ ] **Step 1: Write failing tests in `workbench-ui.test.tsx`**
  - Switch `Open / Resolved` and filter by search query.
  - Review Focus #4: pressing `1` while focused inside the note `<input>` types `"1"` and does NOT select an option or call `gate.resolve`; pressing `1` with body focus selects option 1 and resolving sends `{ outcome: "answered", optionIndex: 0, value, note }`.
  - Clicking `Later` rotates the item to the end of the visible queue and does NOT call `gate.cancel`.
  - Empty pending state displays no bogus green `Done` badge.

- [ ] **Step 2: Run test to verify failure**
  - Run: `pnpm --filter @core/workbench-ui test`
  - Expected: FAIL.

- [ ] **Step 3: Implement upgraded `NeedsYouInbox.tsx`**

- [ ] **Step 4: Run build, tests & typecheck**
  - Run: `pnpm --filter @core/workbench-ui build && pnpm --filter @core/workbench-ui test && pnpm --filter @core/workbench-ui typecheck`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add plugins/workbench-ui && git commit -m "feat(workbench-ui): upgrade Needs you inbox with Open/Resolved, keyboard options, and rich previews"`

---

### Task 9: Unified `< Settings` suite (`Preferences`, `Workspaces & Worktrees`, `Permissions`, `Plugins & MCP & ACP CLIs`, `Daemon`)

**Files:**
- Create: `plugins/workbench-ui/src/views/SettingsPreferencesView.tsx`, `plugins/workbench-ui/src/views/SettingsWorkspacesView.tsx`, `plugins/workbench-ui/src/views/SettingsPermissionsView.tsx`, `plugins/workbench-ui/src/views/SettingsPluginsView.tsx`, `plugins/workbench-ui/src/views/SettingsDaemonView.tsx`
- Modify: `plugins/workbench-ui/src/views/WorkbenchShell.tsx`, `plugins/workbench-ui/src/components/Sidebar.tsx`
- Test: `plugins/workbench-ui/src/workbench-ui.test.tsx`

**Interfaces:**
- Consumes: Task 3 (`acp.probePresets`, `worktree.status`, `worktree.remove`), Task 4 (`workspace.update`, `agent.update`), Task 5 (`stores.agent`, `stores.gate`, `stores.worktree`, `AgentAvatar`).
- Produces:
  - `SettingsPreferencesView`: `简体中文 / English` `SegmentedControl`, `System / Light / Dark` theme control, concise keyboard shortcut reference (`⌘K`, `1-9`, `↑↓`, `Esc`).
  - `SettingsWorkspacesView`: rename Project (`workspace.update`, IME-guarded, no `rootPath` edit), active Git worktrees list fetching `worktree.status`, blocking removal when `activeTurns > 0` with clear message, showing inline confirmation when `dirty === true` before calling `worktree.remove`.
  - `SettingsPermissionsView` (`Agent / Permissions`): Project selector, 3 batch cards (`Careful: ask`, `Balanced: accept_edits`, `Hands-off: full_access`), Readonly red-line rules card, per-agent override table (`permissionPolicy`, `hostToolsPolicy`), real resolved gate audit list (`stores.gate` filtered `status === "resolved"`).
  - `SettingsPluginsView` (`Agent / Skills`): `SegmentedControl` for `Plugins | MCP Servers | ACP CLIs`, calling `plugin.list`, `mcp.list`, and `acp.probePresets` (with `Re-probe` button) and right detail panel (zero env secrets).
  - `SettingsDaemonView`: connection status, endpoint URL, inline `Switch daemon` trigger (reusing `DaemonSwitcher`).

- [ ] **Step 1: Write failing tests in `workbench-ui.test.tsx`**
  - Review Focus #5: in `SettingsWorkspacesView`, a worktree with `activeTurns: 1` disables/blocks removal; a worktree with `dirty: true, activeTurns: 0` shows confirmation before calling `worktree.remove`; a clean idle worktree removes cleanly.
  - `SettingsPermissionsView` batch-applies `"accept_edits"` via `agent.update` for active agents in the selected Project.
  - `SettingsPluginsView` switches across `Plugins`, `MCP Servers`, and `ACP CLIs` tabs and renders `binary` / `npx` / `missing` badges from `acp.probePresets`.
  - `SettingsPreferencesView` toggles `zh-CN` / `en` and theme mode.

- [ ] **Step 2: Run test to verify failure**
  - Run: `pnpm --filter @core/workbench-ui test`
  - Expected: FAIL.

- [ ] **Step 3: Implement all 5 Settings views and wire into `WorkbenchShell.tsx`**

- [ ] **Step 4: Run build, tests & typecheck**
  - Run: `pnpm --filter @core/workbench-ui build && pnpm --filter @core/workbench-ui test && pnpm --filter @core/workbench-ui typecheck`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add plugins/workbench-ui && git commit -m "feat(workbench-ui): add unified Settings views for preferences, workspaces, permissions, plugins, and daemon"`

---

### Task 10: 3-Step `Onboarding` Wizard & Milestone 2 Gate

**Files:**
- Create: `plugins/workbench-ui/src/views/OnboardingView.tsx`
- Modify: `plugins/workbench-ui/src/views/WorkbenchShell.tsx`, `plugins/workbench-ui/src/main.tsx`
- Test: `plugins/workbench-ui/src/workbench-ui.test.tsx`

**Interfaces:**
- Consumes: Task 3 (`acp.probePresets`), Task 4 (`workspace.create`, `agentTemplate.create`, `agent.create`, `channel.create`, `thread.create`), Task 5 (`AgentAvatar`, `AvatarPicker`).
- Produces:
  - `OnboardingView`: shown automatically when `daemon.state === "online"` and `workspaces.length === 0` (with Skip option).
    - Step 1: Project name + folder path (IME-guarded).
    - Step 2: runs `acp.probePresets`; displays 4 optional starter persona cards (`Architect`, `Builder`, `Reviewer`, `Researcher`) with pre-set `notionists` seeds, Morandi tones, concise bilingual `systemPrompt`s, and CLI availability badge (user picks which to create).
    - Step 3: summary + Lead selector → creates `Workspace`, selected `AgentTemplate`s + independent `AgentProfile` copies, primary `channel`, and starter `thread`, then navigates into `✦ Main`.

- [ ] **Step 1: Write failing test in `workbench-ui.test.tsx`**
  - Empty online workspace shows `OnboardingView`; stepping 1 → 2 → 3 invokes `workspace.create`, `agentTemplate.create`, `agent.create`, `channel.create`, `thread.create` and lands on the new Project's main thread. IME Enter inside folder/name inputs does not advance.

- [ ] **Step 2: Run test to verify failure**
  - Run: `pnpm --filter @core/workbench-ui test`
  - Expected: FAIL.

- [ ] **Step 3: Implement `OnboardingView.tsx` and wire into `WorkbenchShell.tsx`**

- [ ] **Step 4: Run full Milestone 2 verification gate**
  - Run: `pnpm build && pnpm test && pnpm typecheck && pnpm lint && pnpm check:boundaries && pnpm test:e2e`
  - Expected: exit 0 across all 6 checks.
  - Visually verify M2 in `ego-browser` (1440×900 2× light & dark): `Needs you` upgraded inbox, all 5 `< Settings` screens, plus a quick fresh temporary `--home` walkthrough of the 3-step `Onboarding` wizard (remove the temp dir afterward).

- [ ] **Step 5: Commit M2**
  - `git add plugins/workbench-ui && git commit -m "feat(workbench-ui): add 3-step Onboarding wizard and complete M2"`

---

# Milestone 3 — Multi-Agent Global Visualizations (`Tasks` & `Handoffs`)

### Task 11: `Tasks` cross-project 3-column board (`Agent / Inbox Board`)

**Files:**
- Create: `plugins/workbench-ui/src/views/TasksBoardView.tsx`
- Modify: `plugins/workbench-ui/src/views/WorkbenchShell.tsx`
- Test: `plugins/workbench-ui/src/workbench-ui.test.tsx`

**Interfaces:**
- Consumes: Task 5 (`stores.workspace`, `stores.channel`, `stores.thread`, `stores.turn`, `stores.gate`, `stores.worktree`, `AgentAvatar`).
- Produces:
  - `TasksBoardView`: top Project filter (`All` + each Workspace) and real column counts; 3 columns derived purely from live stores:
    - `Needs you`: threads with at least one `pending` gate.
    - `Running`: threads (not in `Needs you`) with at least one `running` turn.
    - `Done`: threads whose latest turn finished `completed` (showing recent threads / child worktrees).
  - Clicking a card opens a right slide-over preview showing `AgentAvatar md`, status, latest reply snippet, pending gate quick `Approve`/`Deny` (or `Stop` when running), `Open Diff` (when path exists), and `Open thread` jump button.

- [ ] **Step 1: Write failing test in `workbench-ui.test.tsx`**
  - Seed threads in `Needs you`, `Running`, and `Done` across 2 workspaces; assert column placement, Project filter narrowing, slide-over preview opening, and `Open thread` navigation.

- [ ] **Step 2: Run test to verify failure**
  - Run: `pnpm --filter @core/workbench-ui test`
  - Expected: FAIL.

- [ ] **Step 3: Implement `TasksBoardView.tsx` and wire route `{ kind: "tasks" }` in `WorkbenchShell.tsx`**

- [ ] **Step 4: Run build, tests & typecheck**
  - Run: `pnpm --filter @core/workbench-ui build && pnpm --filter @core/workbench-ui test && pnpm --filter @core/workbench-ui typecheck`
  - Expected: PASS.

- [ ] **Step 5: Commit**
  - `git add plugins/workbench-ui && git commit -m "feat(workbench-ui): add cross-project Tasks board view"`

---

### Task 12: `Handoffs` swimlane view (`Agent Run / Handoffs`) & Final M3 Gate

**Files:**
- Create: `plugins/workbench-ui/src/views/HandoffsView.tsx`
- Modify: `plugins/workbench-ui/src/views/ChannelThreadView.tsx`
- Test: `plugins/workbench-ui/src/workbench-ui.test.tsx`

**Interfaces:**
- Consumes: Task 5 (`AgentAvatar`), Task 7 (`ChannelThreadView` header segmented toggle `Thread | Handoffs | [Plugin Views]`).
- Produces:
  - `HandoffsView`: derives real sequence rows from the active thread's `messages` (grouped by `rootRequestId` / `hopCount`) and `turns`:
    - Top horizontal swimlane diagram: one lane for `Human` and one lane per participating `AgentProfile` (with `AgentAvatar sm`), SVG Bézier arrows connecting sender → receiver nodes labeled with `hop N / maxAutoHops`.
    - Bottom compact handoff ledger table (`From`, `To`, `Trigger excerpt`, `Status`, `At`).
    - Clean empty state when a thread has no handoffs yet.

- [ ] **Step 1: Write failing test in `workbench-ui.test.tsx`**
  - Toggle `Thread | Handoffs` in `ChannelThreadView`, assert participant swimlanes, SVG connecting edge, `hop 1 / 5` label, and ledger row render from seeded handoff messages; assert clean empty state on a single-turn thread.

- [ ] **Step 2: Run test to verify failure**
  - Run: `pnpm --filter @core/workbench-ui test`
  - Expected: FAIL.

- [ ] **Step 3: Implement `HandoffsView.tsx` and wire toggle in `ChannelThreadView.tsx`**

- [ ] **Step 4: Run full Milestone 3 final verification gate**
  - Run: `pnpm build && pnpm test && pnpm typecheck && pnpm lint && pnpm check:boundaries && pnpm test:e2e`
  - Expected: exit 0 across all 6 checks.
  - Full visual audit in `ego-browser` (1440×900 2× light & dark against restarted isolated daemon `~/.heph-work-v2:8787`): verify Project-First sidebar, `✦ Main` thread, `Agents` roster, `Team` drawer, `ResizableInspector`, `Needs you`, `Tasks` board, `Handoffs` swimlanes, and all 5 `< Settings` screens; close task space with `task.finish({ keep: [] })`.

- [ ] **Step 5: Commit M3**
  - `git add plugins/workbench-ui && git commit -m "feat(workbench-ui): add Handoffs swimlane view to complete M3"`
