# Heph Work Global State-Machine & DRY Consolidation Design

**Date:** 2026-12-28  
**Status:** Approved for 4-Wave Swarm Execution  
**Baseline Commit:** `0c61865`

---

## 1. Intent & Architectural Diagnosis

Heph Work v2 already has the right microkernel and event-sourcing primitives:
- Pure `LifecycleReducer<S, A, E>` (`accept` / `ignore` / `reject` + `assertNever`) in `packages/protocol/src/lifecycle.ts` and `plugins/workbench-ui/src/lib/ui-lifecycles.ts`.
- Synchronous `node:sqlite` (`DatabaseSync`) transactions and two-lane `EffectWorkerPool`.
- Dual-end `cordis` host/client kernel with strict dependency boundaries (`packages/*` never imports `plugins/*` or `apps/*`; `@heph/plugin-sdk` never imports `@heph/store` or `@heph/daemon`).
- Shared `@heph/kernel` `PathWriteLock` and `@heph/ui/ime` CJK composition guard.

A joint full-repository audit (Antigravity × Codex CLI) identified **36 implicit state machines** and **24 reinvented wheels / DRY violations** introduced during rapid feature iteration and plugin extraction. Rather than introducing a heavyweight external FSM framework (such as XState), this design makes existing pure reducers authoritative at their owning boundaries, replaces stringly-typed English `system` message protocols with structured domain notices, extracts dependency-safe shared Node/Git/FS/UI primitives, and decomposes mega-components without breaking any existing user-facing functionality.

---

## 2. Hard Invariants & Non-Goals

1. **Zero Feature Regression**: Every existing capability (DM & Channel+Thread collaboration, `@Name` relays, Lead switching, Logical/Native Fork & Merge-back, DecisionGates, DelegatedTasks & Questions, Git Worktrees & Diffs, Files, Terminal PTY, Skills, Session Import, External PDF/Web Preview & Theme plugins, Electron Desktop shell) must keep working identically or better.
2. **Preserve `AGENTS.md` Red Lines 1–7**:
   - Package boundaries (`pnpm check:boundaries` 0 violations).
   - Non-empty `Channel.leadAgentId`.
   - Multi-writer isolation (concurrent `@writer` mentions get isolated sub-threads + Git worktrees; non-Git paths serialize on `PathWriteLock`; `readonly` auto-denies writes/destructive tools).
   - `<quoted_room_history>` prompt fencing, code-stripped `@Name` parsing, `handedOff` idempotency, `maxAutoHops = 5`, monotonic `stoppedThroughSequence`.
   - ACP Turn-End Hold, 3-minute idle reaper, `hostToolsPolicy`, separate image upload + server-side hydration, `.gitignore` + `5 MiB` checkpoint/diff ceiling, DB-first worktree teardown.
   - 90% monochrome + `0.5px` hairline + 18-color Morandi palette, `Inter` + `JetBrains Mono`, official Agent SVGs, CJK IME guard (`isComposing || keyCode === 229 || key === "Process"`).
   - No external I/O inside SQLite transactions.
3. **Anti-Goals**:
   - Do NOT introduce XState or another state-machine library.
   - Do NOT rewrite the wire RPC protocol into full JSON-RPC 2.0 or break existing plugin manifests (`heph-plugin.json`).

---

## 3. Core Architectural Upgrades Across Layers

### 3.1 Daemon Process Ownership, Scoped Collab Capabilities & Snapshot Sync
- **Exclusive Daemon Lock Before Recovery (`D01`, `D02`, `D03`)**:
  - Acquire an exclusive cross-process lock file (`<homeDir>/daemon.lock` storing `{ pid, daemonInstanceId, startedAt }`, verified with `process.kill(pid, 0)` stale-lock recovery and atomic `O_CREAT | O_EXCL` creation) **before** calling `openStore()` or running crash recovery (`outbox.recoverStaleDispatched`, orphan turn cancellation, member session reset).
  - Expose `daemonInstanceId` on `GET /api/health` and `system.info`.
  - Desktop `daemon-launcher.ts` verifies live `daemonInstanceId` / authenticated shutdown before sending `SIGTERM` to cached PIDs, governed by an explicit `DesktopAttachmentReducer` (`probing | spawning | attached | switching | failed`).
- **Scoped Collaboration Capability Token (`EVT-02`)**:
  - Never inject the master `daemonToken` into ACP child CLI environments.
  - Mint a session-scoped HMAC capability token `HEPH_COLLAB_TOKEN = hmacSha256(collabSecret, "collab:v1:" + threadId + ":" + agentProfileId + ":" + (isSubagent ? "1" : "0"))` (keeping MCP server spec deterministic across turns on the same session).
  - Expose `POST /api/collab` verifying `HEPH_COLLAB_TOKEN` with `timingSafeEqual` against `{ threadId, agentProfileId, isSubagent }` and routing exclusively to `collab.invoke`.
- **Epoch-Fenced Workbench Snapshot & Transport Safety (`D04`, `D05`, `H05`, `H06`, `H07`, `A02`, `A03`, `A04`)**:
  - Fix `DaemonRpcClient` WebSocket `onclose` so `#stopKeepalive()` only runs when `this.#generation === gen` (`A04`).
  - Add server-side `ws` ping/pong heartbeat and bounded `bufferedAmount` slow-client eviction (`D05`).
  - Add `workbench.snapshot` RPC returning `{ daemonInstanceId, snapshotSeq, workspaces, templates, profiles, channels, threads, memberSessions, turns, activeTurnEvents, pendingGates, worktrees, delegatedTasks, delegatedQuestions, contextHandoffs }` (`D04`).
  - Frontend hydration buffers live WS events during snapshot fetch, replays only `seq > snapshotSeq`, and automatically re-synchronizes on WS reconnect, sequence gap, or `daemonInstanceId` change (`A02`, `A03`).
  - Separate RPC input validation errors (`-32602`) from handler/output errors (`-32603`), normalizing `undefined` handler returns to `null` (`H05`).
  - Preserve literal event & payload generics in `@heph/protocol` `event<const T extends string, S extends ZodRawShape>(type: T, payload: S)` (`H06`).
  - Propagate runtime-updatable daemon settings (`idleTimeoutMs`, `maxAutoHops`, `gateTimeoutMs`, `defaultShell`, `worktreePrefix`) via live config listeners and report `restartRequired` explicitly (`H07`).

### 3.2 Store Authority & Durable Outbox Wiring
- **Monotonic Watermarks (`S01`)**: `member_session.upsert` clamps `stoppedThroughSequence = Math.max(current.stoppedThroughSequence, command.stoppedThroughSequence ?? 0)` and `lastSeenSequence = Math.max(current.lastSeenSequence, command.lastSeenSequence ?? 0)`.
- **Authoritative Task Reducer & Single Transaction Entry (`S04`, `S07`, `S08`)**:
  - `delegated_task.update` validates status/version transitions through `reduceDelegatedTask` inside `orchestrator.ts` (preserving metadata-only updates when status/version do not regress).
  - Eliminate duplicate `mutate()` transaction wrapper in `repositories.ts` so all mutations flow through `orchestrator.dispatch`.
  - Drain post-commit domain event notifications through an in-memory FIFO queue so re-entrant `dispatch` preserves strict `seq` ordering for all subscribers (`S08`).
- **Wired Host Outbox & Claim Fencing (`S02`, `S03`, `S05`, `GIT-02`)**:
  - Add `EffectRegistryService` seam in `@heph/kernel` so plugins (including `@core/worktree`) register durable outbox effect handlers by `effect.kind`; `startDaemon` wires the kernel effect dispatcher into `openStore` and replays pending outbox items after `ctx.start()`.
  - Fence outbox claims with a `claimId` token and add `accepting -> draining -> closed` shutdown draining to `EffectWorkerPool`.

### 3.3 ChannelBus Execution Engine, Structured `MessageNotice` & Zero-Leakage Prompt Planner
- **Execution Correctness (`CH-01`, `CH-04`, `CH-05`, `CH-06`, `CH-10`, `CH-11`)**:
  - `queuedByThread` stores full `QueuedDispatchIntent` (`message`, `requireApproval`, `mentionedAgents`, `rootRequestId`) so queued human prompts never lose approval gates or explicit `@mentions` (`CH-01`).
  - Concurrent human `@mentions` of `>= 2` writable agents deterministically fan out isolated sub-threads (+ isolated Git worktrees in Git workspaces, or serialized `PathWriteLock` turns in non-Git workspaces) instead of relying solely on an advisory LLM prompt (`CH-04`).
  - `delegateTask` resolves `<owner_request>` from the triggering `parentTurnId -> triggerMessageId / rootRequestId` chain rather than blindly picking the newest human message in the parent thread (`CH-05`).
  - Separate turn execution generation (`handoffVersion`, incremented only when dispatching or queueing a new child turn) from in-turn steering mailbox delivery (`steered`); if an active child turn finishes without consuming pending steering notes (`steerCursor < note.sequence`), automatically promote unconsumed steering notes into a queued follow-up turn (`CH-06`).
  - Share a `ResolutionWaiter<T>` primitive across `DecisionGate` and `DelegatedQuestion`, make question raise/answer + task status transitions atomic in the store, and ensure `awaitDelegatedTask` upgrades `settled_only -> always` whenever a wait exits early on a pending question or gate (`CH-10`, `CH-11`).
- **Structured `MessageNotice` (`EVT-01`, `EVT-03`, `A13`, `A16`)**:
  - Add optional `notice?: MessageNotice` discriminated union on `MessageSchema` (stored in SQLite `messages.notice_json TEXT`):
    `fork_created | fork_merged | gate_resolved | delegation_started | delegation_settled | delegation_question | context_handoff`.
  - Gate resolution ledger messages record safe `gate_resolved` notice metadata without dumping raw JSON answers into room history (`EVT-03`).
  - `TurnStream.tsx` renders localized `en` / `zh-CN` notices and navigation buttons directly from `message.notice` (keeping regex parsing solely as a backward-compatible fallback for legacy rows with `notice === undefined`).
  - `ChannelThreadView.tsx` derives Fork `Merge back` disabled/merged state from persisted `fork_delta` `ContextHandoff.coveredToSeq` vs latest fork message sequence (`A16`).
- **Context Handoff Lifecycle & Unified Prompt Security (`CTX-01`–`CTX-06`, `EVT-04`, `EVT-05`)**:
  - Extend `ContextHandoff` with `deliveryStatus: "pending" | "inline" | "delivered" | "superseded"` and `baseAcpSessionId?: string`; supersede older pending switch handoffs when a newer switch handoff is recorded; fall back to bounded full summary if session resume fails and opens a fresh session; deduplicate merge-back summaries by `handoffId` so they never enter the same prompt twice.
  - Centralize prompt tag escaping (`escapePromptTags`), UTF-8 byte budgeting, and typed `ContextReference` omission hints.

### 3.4 ACP Runtime, Worktree/Git Mechanics & Shared Node Primitives (`@heph/node-kit`)
- **ACP Client Hardening (`ACP-02`, `ACP-04`, `ACP-06`, `ACP-08`)**:
  - Run a connection-lifetime `session.nextUpdate()` consumer loop so `background_hold` drains `bg_task_done` events after foreground `stop` (`ACP-02`).
  - Remove `"switch_mode"` and `"other"` from `READ_INTENTS`; require non-empty in-workspace target paths for auto-approved `accept_edits` writes; prefer one-shot `allow_once` / `reject_once` options over persistent `allow_always` (`ACP-04`).
  - Fix `supportsMcpAttach` so standard stdio MCP servers attach to ACP v1 agents regardless of optional `http`/`sse` transport flags (`ACP-06`).
  - Unify `pendingForkPrefix` hydration into session admission and clear `pendingForkPrefix` atomically on delivery (`ACP-08`).
- **Dependency-Neutral `@heph/node-kit` (`packages/node-kit`) (`R01`, `R02`, `R03`, `GIT-01`, `GIT-03`, `GIT-04`, `GIT-05`, `GIT-07`, `GIT-08`, `FS-01`, `CLI-01`)**:
  - `git`: single `execGit`, porcelain status parser, and **pre-filtered `< 5 MiB` scratch index** (enumerating candidates via `git status`/`ls-files`, checking `lstat` size *before* `git update-index` / `git add --`, distinguishing `ENOENT` from I/O errors, checking base-diff blob sizes, and returning `skippedFiles` metadata). Delete duplicate `git-exec.ts` and duplicate scratch-index code from `@core/worktree` and `plugins/git-diff`.
  - `fs`: `writeFileAtomic`, and policy-driven `openVerifiedFile` / `resolveContainedPath` (`O_NOFOLLOW`, descriptor inode check, canonical containment) consolidating the 7 path-containment variants.
  - `exec`: unified `resolveExecutable` & enriched PATH discovery shared across `acp-runtime`, `open-in`, and `terminal`.
  - Harden `worktree-manager.ts` against deleting unverified/dirty directories during provisioning recovery (`GIT-01`, `GIT-03`) and pin immutable source commit SHAs during `git-diff` branch merge (`GIT-05`).
- **Standard Library & Mature Parser Replacements (`W01`, `W03`, `W04`, `W05`, `W06`, `W07`, `MCP-01`)**:
  - Replace hand-rolled Latin-1 `parseMultipart` in `packages/daemon/src/server.ts` with Node 22 built-in binary/UTF-8-safe `new Response(new Uint8Array(body), { headers: { "content-type": contentType } }).formData()` + staged file cleanup on store failure (`H01`, `H02`).
  - Replace hand-rolled CLI arg parser in `packages/daemon/src/cli.ts` with `node:util.parseArgs` (`D06`).
  - Replace hand-rolled HTTP Range & MIME tables with `range-parser` and `mime-types` (`H04`).
  - Replace hand-rolled regex YAML frontmatter parser in `plugins/skills` with `yaml` + bounded async scan (`SKILL-01`, `SKILL-02`).
  - Derive `CollabMcp` tool JSON schemas and runtime argument parsing from single-source Zod schemas (`z.toJSONSchema()`), eliminating parallel hand-rolled validators (`MCP-01`).
  - Stage `package-mac.mjs` output into a temporary release directory, verify daemon/plugin entrypoints, and atomically swap into `apps/desktop/release` only after validation passes (`P02`).

### 3.5 Shared UI Primitives (`@heph/ui`), Zero `window.confirm` & Frontend Decomposition
- **Floating Positioning, Overlay Stack & In-App `<ConfirmDialog>` (`W02`, `R06`, `A18`, `U01`, `U02`, `U03`)**:
  - Centralize floating positioning (`@floating-ui/dom` `computePosition` + `autoUpdate` + `offset`/`flip`/`shift`), outside-press dismissal, and focus restoration in `@heph/ui`, consumed by `Select`, `DropdownMenu`, `Tooltip`, and `ComposerOptionsPopover`.
  - Track `CommandMenu` active item by stable item `id` instead of mutable array index (`U03`).
  - Add `<ConfirmDialog>` and `ConfirmProvider` / `useConfirm()` in `@heph/ui`; replace all 6 `window.confirm()` call sites in `Sidebar.tsx`, `SettingsWorkspacesView.tsx`, and `SettingsDaemonView.tsx`; enforce `windowConfirm: 0` as a hard failure in `scripts/check-ui-system.mjs`.
- **Frontend Lifecycle Hooks & Mega-Component Decomposition (`A09`–`A14`, `A20`, `A21`, `A30`–`A33`)**:
  - Extract reusable `useAsyncResource` and `useKeyedMutation` hooks.
  - Fix `ChatComposer` `A -> B -> C` optimistic `sessionMeta` rollback to confirmed baseline, preserve/restore draft on `{ ok: false }` command or rejected send, unify `@mention` / `/slash` autocomplete controller, and split `ChatComposer.tsx` into focused controller modules (`composer-session-meta.ts`, `composer-autocomplete.ts`, `composer-draft.ts`).
  - Add `turnEventsByTurnId` & `messagesByTurn` indexed projections in `stores.ts`, remove regex-first notice decoding, and split `TurnStream.tsx` notice rendering into `SystemNoticeRow.tsx`.
  - Fix `SettingsWorkspacesView` keyed `removingWtIds` set + dirty re-check, `SettingsDaemonView` hydrated-baseline guard + `maxAutoHops <= 5`, `FilesDrawer` per-directory retryable resource map, `SessionImportModal` distinct `imported` vs `refresh_failed` stage, `Open In` resilient slot registration, and `TerminalDrawer` explicit PTY `ready | disconnected` status + `pty.list/attach` recovery + bounded 64 KiB byte ring (`PTY-01`, `PTY-02`).
- **Client Plugin Contracts & DRY Cleanup (`B01`–`B14`, `WEB-01`–`WEB-05`, `PDF-01`–`PDF-02`)**:
  - Typed `ActionResult<T>` on the client action bus + target-validated `composer.attachContext` across `workbench-ui` and external `heph-plugins` (`web-preview`, `pdf-preview`), plus `requestId` + `navigationGeneration` fencing on Electron browser DOM picker IPC (`B01`, `B02`).
  - Consolidate shared Markdown core between `workbench-ui` and `plugins/files`, shared `TreeRow` / `useResizablePanel` primitives, shared `TypedStorage`, `mountReactSlot` error-boundary helper, client plugin Vite config preset, shared TS AST scanner in `scripts/check-*.mjs`, and remove dead plugin RPC wrappers from `workbench-ui/src/rpc-client.ts`.
