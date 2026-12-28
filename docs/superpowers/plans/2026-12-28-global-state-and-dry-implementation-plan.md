# Global State-Machine & DRY Consolidation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate all 36 implicit state machines and 24 reinvented wheels / DRY violations across `heph-work` and `heph-plugins` in 4 non-breaking, test-gated parallel waves while strictly improving UX, DX, and AX.

**Architecture:** Extend `@heph/protocol` pure `LifecycleReducer` transitions and discriminated `MessageNotice` schemas as the single source of truth; introduce dependency-neutral `@heph/node-kit` (`packages/node-kit`) for shared Git, `< 5 MiB` pre-filtered scratch index, `PathPolicy` verified file I/O, atomic writes, and executable resolution; unify `@heph/ui` floating overlays (`@floating-ui/dom`), async `<ConfirmDialog>` (zero `window.confirm`), Markdown, and resize/tree primitives; decompose `ChatComposer` and `TurnStream` controllers with indexed store projections and epoch-fenced snapshot hydration.

**Tech Stack:** TypeScript (`strict`, ESM `NodeNext`), `pnpm` monorepo, Node.js `>= 22.19.0` (`node:sqlite`, `node:util.parseArgs`, Fetch `Response.formData()`), `cordis`, `zod` v4 (`z.toJSONSchema()`), `@floating-ui/dom`, `yaml`, `mime-types`, `range-parser`, React 19, Vitest, Playwright, Biome.

**Spec:** `docs/superpowers/specs/2026-12-28-global-state-and-dry-design.md`

## Global Constraints

- `packages/*` MUST NEVER depend on or import `plugins/*` or `apps/*`; `packages/plugin-sdk` MUST NEVER depend on or import `@heph/store` or `@heph/daemon` (`pnpm check:boundaries` = 0 violations).
- Every `Channel` requires non-empty `leadAgentId`; unmentioned messages route to Lead.
- Concurrent `@mentions` of `>= 2` writable agents MUST isolate each writer in its own sub-thread + Git worktree (or serialize on `PathWriteLock` in non-Git workspaces); `readonly` members auto-deny writes and destructive commands.
- `<quoted_room_history>` prompt fencing, code-stripped `@Name` extraction, `handedOff` idempotency, `maxAutoHops = 5`, monotonic `stoppedThroughSequence`.
- No external filesystem, process, or network I/O inside SQLite transactions.
- 90% monochrome + `0.5px` hairline + 18-color Morandi tokens, `Inter` + `JetBrains Mono`, official Agent SVGs, CJK IME guard (`isComposing || keyCode === 229 || key === "Process"`), zero `window.confirm()`.
- Biome formatting: 2-space indent, no semicolons, 80-char line width; `pnpm lint`, `pnpm typecheck`, `pnpm check:boundaries`, `pnpm check:ui`, `pnpm test`, `pnpm build` MUST pass at the end of every wave.

## Review Focus

1. **Concurrent daemon startup on the same `homeDir`**: Second process MUST fail/attach before `openStore` or crash recovery touches active `running`/`waiting_gate` turns (`D01`).
2. **Stale `member_session.upsert` after human Stop**: Must never decrease `stoppedThroughSequence` or `lastSeenSequence` (`S01`).
3. **Busy subagent receiving `task_send(mode: "auto")` (`steered`)**: Active child turn MUST NOT become stale-rejected on completion; unconsumed steering notes MUST auto-promote to a queued follow-up turn (`CH-06`).
4. **Queued human message with `requireApproval: true` or `@mentions`**: Must retain approval gate and explicit targets when drained after an earlier turn finishes (`CH-01`), and delegations from Turn A must not pick queued Message B as `<owner_request>` (`CH-05`).
5. **Rapid `A -> B -> C` composer config failure & WS reconnect**: Failed mutations must roll back to confirmed `A` (never unconfirmed `B`), `{ ok: false }` slash commands must preserve draft text, and old socket `onclose` must never stop the new socket's `#keepaliveTimer` (`A04`, `A09`, `A10`).

---

## Wave 1: Execution Integrity, Exclusive Locks & Monotonic State Machines (P0 Clearance)

Wave 1 runs across 3 file-disjoint parallel worktree lanes and lands all P0 data/execution safety invariants.

### Task 1.1 (Lane W1-A): Store Monotonicity, Authoritative Reducers, Outbox Wiring & Exclusive Daemon/Desktop Ownership

**Files:**
- Modify: `packages/store/src/orchestrator.ts`
- Modify: `packages/store/src/outbox.ts`
- Modify: `packages/store/src/worker-pool.ts`
- Modify: `packages/store/src/repositories.ts`
- Modify: `packages/kernel/src/seams.ts`
- Modify: `packages/kernel/src/index.ts`
- Create: `packages/daemon/src/daemon-lock.ts`
- Modify: `packages/daemon/src/server.ts`
- Modify: `packages/daemon/src/rpc-router.ts`
- Modify: `packages/daemon/src/settings-store.ts`
- Modify: `apps/desktop/src/daemon-launcher.ts`
- Modify: `apps/desktop/src/main.ts`
- Test: `packages/store/src/store.test.ts`, `packages/daemon/src/daemon.test.ts`, `apps/desktop/src/daemon-launcher.test.ts`

**Deliverables & Invariants:**
- [ ] **S01**: In `orchestrator.ts` `member_session.upsert`, clamp `stoppedThroughSequence = Math.max(current.stoppedThroughSequence, command.stoppedThroughSequence ?? 0)` and `lastSeenSequence = Math.max(current.lastSeenSequence, command.lastSeenSequence ?? 0)`.
- [ ] **S04 & S07 & S08**: Route `delegated_task.update` status/version transitions through `reduceDelegatedTask`; remove duplicate `mutate()` transaction path in `repositories.ts` (dispatching `agent.archive` and all writes via `orchestrator.dispatch`); emit post-commit events via a re-entrancy-safe FIFO queue so nested `dispatch` preserves monotonic `seq` delivery.
- [ ] **S02 & S03 & S05**: Add `claimId` fencing to `outbox.ts` (`markCompleted(id, claimId)` / `markFailed(id, claimId, err)`); add `accepting -> draining -> closed` lifecycle to `EffectWorkerPool` (`shutdown()` awaits in-flight handlers and fences late DB writes); add `EffectRegistryService` (`ctx.effects.register(kind, handler)`) in `packages/kernel/src/seams.ts` and wire it as default `effectHandler` in `packages/daemon/src/server.ts` with `replayPending` after `ctx.start()`.
- [ ] **D01 & D02 & D03 & D05 & H05 & H07**: Implement `acquireDaemonLock(homeDir)` (`daemon.lock` with `{ pid, daemonInstanceId, startedAt }`, stale dead-PID recovery, released on `shutdown`) strictly **before** `openStore()` and crash recovery in `server.ts`; include `daemonInstanceId` and `pid` in `/api/health` and `system.info`; add `ws` ping/pong liveness + bounded `bufferedAmount` eviction in `ws-hub.ts`; fix `rpc-router.ts` so `undefined` handler returns normalize to `null` and output/handler errors map to `-32603` while only input schema errors map to `-32602`; broadcast live `settings.updated` notifications from `server.ts`; verify `daemonInstanceId` before signalling PIDs in `apps/desktop/src/daemon-launcher.ts` with explicit `DesktopAttachmentReducer`.
- [ ] Add regression tests for concurrent `startDaemon` lock contention (verifying active running turns survive a second rejected boot), monotonic `stoppedThroughSequence` on stale upsert, outbox `claimId` fencing, `void` RPC return handling, and PID identity check.

### Task 1.2 (Lane W1-B): ChannelBus Execution Engine, Scoped Collab Capability & ACP Client Hardening

**Files:**
- Modify: `plugins/channel-bus/src/channel-service.ts`
- Modify: `plugins/channel-bus/src/collab-mcp.ts`
- Modify: `plugins/channel-bus/src/collab-bridge.ts`
- Modify: `plugins/channel-bus/src/delegation-reactors.ts`
- Modify: `plugins/channel-bus/src/gate-service.ts`
- Create: `plugins/channel-bus/src/resolution-waiter.ts`
- Modify: `plugins/acp-runtime/src/acp-client.ts`
- Modify: `plugins/acp-runtime/src/session-pool.ts`
- Modify: `plugins/acp-runtime/src/logical-fork.ts`
- Test: `plugins/channel-bus/src/channel-routing.test.ts`, `plugins/channel-bus/src/collab-v2.test.ts`, `plugins/acp-runtime/src/acp-client.test.ts`

**Deliverables & Invariants:**
- [ ] **CH-01**: Replace `queuedByThread: Map<string, Message[]>` with `QueuedDispatchIntent[]` preserving `requireApproval`, explicit `mentionedAgents`, and `rootRequestId` through queue drain.
- [ ] **CH-04**: When a human message mentions `>= 2` writable agents, deterministically dispatch isolated sub-threads (+ Git worktrees when workspace is a Git repo, or `PathWriteLock`-serialized turns when non-Git) for each concurrent writer instead of only prompting the Lead in prose.
- [ ] **CH-05**: In `delegateTask`, resolve `<owner_request>` and `rootRequestId` from the triggering `parentTurnId -> triggerMessageId` lineage (falling back to latest human message at or before `parentTurn.triggerSequence`), never leaking newer queued human messages into an older turn's subagent.
- [ ] **CH-06**: In `sendToDelegatedTask`, only invoke `follow_up` (`handoffVersion + 1`) when `dispatchOutcome` is `"dispatched"` or `"queued"`; for `"steered"`, keep `handoffVersion` aligned with the active child turn, and in `onSubagentTurnSettled` / `drainQueue`, if unconsumed steering notes remain (`steerCursor < note.sequence`), promote them into a queued follow-up turn (`handoffVersion + 1`).
- [ ] **CH-10 & CH-11**: Introduce shared `ResolutionWaiter<T>` for `GateService` and `ChannelBusEngine` question/task waiters; when `awaitDelegatedTask` exits early due to a pending `DelegatedQuestion` or `DecisionGate`, upgrade `completionWake` from `"settled_only"` to `"always"` so subsequent completion wakes the parent Lead.
- [ ] **EVT-02**: Mint HMAC-signed session capability tokens (`HEPH_COLLAB_TOKEN`) bound to `{ threadId, agentProfileId, isSubagent }` using a per-daemon random signing secret (never passing master `daemonToken` into `collabMcpServerSpec` env); register authenticated HTTP route `/api/collab` (or verify scoped collab tokens) so child CLIs can only invoke their own role-scoped `collab.invoke`.
- [ ] **ACP-02 & ACP-04 & ACP-06 & ACP-08**: Promote `session.nextUpdate()` to a connection-lifetime update consumer pump so `background_hold` processes late `tool_call_update` / `bg_task_done` events and transitions back to `idle`; remove `"switch_mode"` and `"other"` from `READ_INTENTS`, require non-empty in-workspace paths for auto-approved `accept_edits` writes, and prefer `allow_once`/`reject_once` over `allow_always` in `pickOption`; fix `supportsMcpAttach` to allow standard stdio MCP attachment on ACP v1 agents; unify `pendingForkPrefix` lazy fork hydration into session opening and clear `pendingForkPrefix` once delivered.
- [ ] Add regression tests covering every single P0/P1 scenario above.

### Task 1.3 (Lane W1-C): Safe Worktree Provisioning, Outbox Handler Registration & Pinned-SHA Git Merge

**Files:**
- Modify: `plugins/worktree/src/worktree-manager.ts`
- Modify: `plugins/worktree/src/index.ts`
- Modify: `plugins/worktree/src/checkpoint.ts`
- Modify: `plugins/git-diff/src/git-actions.ts`
- Modify: `plugins/git-diff/src/host.ts`
- Test: `plugins/worktree/src/worktree.test.ts`, `plugins/git-diff/src/git-diff.test.ts`

**Deliverables & Invariants:**
- [ ] **GIT-01 & GIT-03**: Before removing any pre-existing directory at a target managed worktree path in `worktree-manager.ts`, verify path containment under managed worktrees root AND check whether it has uncommitted dirty modifications; never recursively delete dirty unverified directories (preserve/quarantine or allocate a fresh worktree slug). Classify cleanup results (`removed | already_absent | path_reused | failed`) instead of swallowing all Git errors.
- [ ] **GIT-02**: Register `"worktree.remove"` handler on `ctx.effects` (when available on host kernel) and deduplicate inline vs outbox cleanup idempotently by `(worktreeId, path)`.
- [ ] **GIT-05 & GIT-06**: In `plugins/git-diff/src/git-actions.ts` & `host.ts`, resolve and pin the immutable source branch commit SHA (accepting optional `expectedSourceSha`) before acquiring/executing merge on the main repo, and report `{ ok, sourceSha, integratedSha, conflicts, checkoutRestored }` so a `finally` checkout warning never misreports an already-integrated merge as a merge failure. Acquire `PathWriteLock` around `checkpoint.ts` create/restore and apply `WorktreePluginConfig.maxFileBytes` (capped at `5 MiB`).

---

## Wave 2: Structured `MessageNotice`, Epoch-Fenced Snapshot/WS Sync & Zero-Leakage Prompt Planner

### Task 2.1 (Contract Spine on `main`): Protocol `MessageNotice`, `ContextHandoff` Supersession & Typed `StoreDomainEvent`

**Files:**
- Modify: `packages/protocol/src/entities.ts`
- Modify: `packages/protocol/src/events.ts`
- Modify: `packages/protocol/src/index.ts`
- Modify: `packages/store/src/schema.ts`
- Modify: `packages/store/src/orchestrator.ts`
- Modify: `packages/store/src/repositories.ts`
- Modify: `packages/daemon/src/ws-hub.ts`
- Modify: `packages/daemon/src/server.ts` (add `workbench.snapshot` RPC)
- Test: `packages/protocol/src/protocol.test.ts`, `packages/store/src/store.test.ts`, `packages/daemon/src/daemon.test.ts`

**Deliverables & Invariants:**
- [ ] **EVT-01 & H06**: Add `MessageNoticeSchema` discriminated union (`fork_created | fork_merged | gate_resolved | delegation_started | delegation_settled | delegation_question | context_handoff`) to `@heph/protocol` and optional `notice?: MessageNotice` on `MessageSchema` + SQLite `messages.notice_json TEXT` idempotent column migration. Upgrade `event<const T extends string, S extends ZodRawShape>` in `events.ts` and remove manual casts in `ws-hub.ts`.
- [ ] **CTX-01 & CTX-02**: Extend `ContextHandoffDeliveryStatusSchema` with `"delivered"` and `"superseded"` plus optional `baseAcpSessionId?: string`, `deliveredTurnId?: string`, `supersededById?: string`; when recording a new `provider_switch_delta` or `full_summary`, automatically mark prior `"pending"` switch handoffs for `(threadId, targetAgentProfileId)` as `"superseded"`.
- [ ] **D04**: Add `workbench.snapshot` RPC returning `{ daemonInstanceId, snapshotSeq, workspaces, templates, profiles, channels, threads, memberSessions, turns, activeTurnEvents, pendingGates, worktrees, delegatedTasks, delegatedQuestions, contextHandoffs }`.

### Task 2.2 (Lane W2-A): Structured Notice Producers & Unified Prompt Security/Budgeting

**Files:**
- Create: `plugins/channel-bus/src/prompt-planner.ts`
- Modify: `plugins/channel-bus/src/channel-service.ts`
- Modify: `plugins/channel-bus/src/context-handoff.ts`
- Modify: `plugins/channel-bus/src/delegation-reactors.ts`
- Modify: `plugins/channel-bus/src/gate-service.ts`
- Modify: `plugins/channel-bus/src/quoted-history.ts`
- Modify: `plugins/channel-bus/src/collab-mcp.ts`
- Modify: `plugins/acp-runtime/src/logical-fork.ts`
- Test: `plugins/channel-bus/src/channel-routing.test.ts`, `plugins/channel-bus/src/collab-v2.test.ts`

**Deliverables & Invariants:**
- [ ] **EVT-01 & EVT-03 & EVT-05**: Emit structured `notice` on all 8 notice producers (`logical-fork`, `mergeForkBack`, `GateService.resolve` without leaking raw JSON secrets into room history, `delegateTask`, `delegation-reactors` settled/question, `context-handoff` / `sendToDelegatedTask`), quoting untrusted task titles in wake prompts.
- [ ] **CTX-03 & CTX-04 & CTX-05 & CTX-06 & EVT-04**: Centralize `escapePromptTags`, UTF-8 byte slicing, and priority-ordered `PromptPlanner`; deduplicate merge-back summaries by `handoffId` so they never enter both handoff and incremental room history; fall back to bounded full summary if ACP resume fails (`activeSessionId !== handoff.baseAcpSessionId`); emit only resolvable `thread_read` message IDs (never synthetic `artifact:...` IDs) + paginated `messages.listByThread` cursor query (`MCP-02`).

### Task 2.3 (Lane W2-B): Frontend Epoch Hydration, Generation-Fenced Keepalive & Structured Notice Rendering

**Files:**
- Modify: `plugins/workbench-ui/src/rpc-client.ts`
- Modify: `plugins/workbench-ui/src/hydration.ts`
- Modify: `plugins/workbench-ui/src/stores.ts`
- Modify: `plugins/workbench-ui/src/main.tsx`
- Create: `plugins/workbench-ui/src/components/SystemNoticeRow.tsx`
- Modify: `plugins/workbench-ui/src/components/TurnStream.tsx`
- Modify: `plugins/workbench-ui/src/views/ChannelThreadView.tsx`
- Modify: `plugins/workbench-ui/src/i18n/en.ts`
- Modify: `plugins/workbench-ui/src/i18n/zh-CN.ts`
- Test: `plugins/workbench-ui/src/rpc-client.test.ts`, `plugins/workbench-ui/src/stores.test.ts`, `plugins/workbench-ui/src/workbench-ui.test.tsx`

**Deliverables & Invariants:**
- [ ] **A04**: Guard `this.#stopKeepalive()` inside `if (this.#generation === gen)` in `rpc-client.ts` so late old-socket `onclose` never kills a new socket's keepalive timer.
- [ ] **A02 & A03**: Switch `hydration.ts` to `workbench.snapshot` (with backward-compatible fallback for minimal test harnesses), hydrate `memberSessions` & `contextHandoffs`, buffer live WS events during hydration and apply only `seq > snapshotSeq`, and trigger automatic snapshot re-sync on WS reconnect, missed events, or `daemonInstanceId` change.
- [ ] **A13 & A14 & A16**: Render `SystemNoticeRow` directly from `message.notice` with localized `en`/`zh-CN` strings and click navigation (keeping regex parsing only as legacy fallback when `message.notice` is absent); add `turnEventsByTurnId` and `messagesByThreadId` indexed maps in `stores.ts` to eliminate `O(turns × messages + rows × events)` per-render scans; derive `ChannelThreadView` `forkMergedBack` state from persisted `fork_delta` `ContextHandoff.coveredToSeq` vs latest fork message sequence.

---

## Wave 3: Shared Runtime Mechanics (`@heph/node-kit`) & Mature Library Replacements (DRY Wave)

### Task 3.1 (Spine on `main`): Create `@heph/node-kit` (`packages/node-kit`)

**Files:**
- Create: `packages/node-kit/package.json`
- Create: `packages/node-kit/tsconfig.json`
- Create: `packages/node-kit/tsconfig.build.json`
- Create: `packages/node-kit/src/index.ts`
- Create: `packages/node-kit/src/git.ts` (`execGit`, `GitExecError`, porcelain status parser, `< 5 MiB` pre-filtered `withScratchIndex`)
- Create: `packages/node-kit/src/fs-safety.ts` (`writeFileAtomic`, `PathPolicy`, `resolveContainedPath`, `openVerifiedRegularFile`)
- Create: `packages/node-kit/src/exec-resolve.ts` (`resolveExecutable`, `buildEnrichedPath`)
- Test: `packages/node-kit/src/node-kit.test.ts`

**Deliverables & Invariants:**
- [ ] **R01 / GIT-04 / GIT-07**: Single `execGit` and `withScratchIndex` that enumerates candidate paths respecting `.gitignore`, pre-checks `lstat` size (`<= maxFileBytes`, hard ceiling `5 MiB`) **before** staging into the scratch index, distinguishes `ENOENT` deletions from `EACCES`/`EIO`, filters oversized blobs against target base ref, and returns `{ indexFile, skippedFiles }`.
- [ ] **R02 / R03 / FS-01 / CLI-01**: Unified `writeFileAtomic`, `openVerifiedRegularFile` (`O_NOFOLLOW` + pre/post `fstat` inode identity + canonical root containment), and cross-platform `resolveExecutable`. Zero dependencies on `plugins/*`, `apps/*`, `@heph/store`, or `@heph/daemon`.

### Task 3.2 (Lane W3-A): Adopt `@heph/node-kit` & Standard Parsers in Daemon, Kernel, Packaging & Scripts

**Files:**
- Modify: `packages/daemon/package.json`, `packages/daemon/src/server.ts`, `packages/daemon/src/cli.ts`, `packages/daemon/src/workspace-files.ts`, `packages/daemon/src/fs-browse.ts`, `packages/daemon/src/plugin-resolver.ts`
- Modify: `packages/kernel/package.json`, `packages/kernel/src/plugin-manager.ts`, `packages/kernel/src/storage.ts`
- Modify: `apps/desktop/scripts/package-mac.mjs`
- Create: `scripts/lib/ts-import-scanner.mjs`
- Modify: `scripts/check-dep-boundaries.mjs`, `scripts/check-ui-system.mjs`, `scripts/import-vscode-theme.mjs`
- Test: `packages/daemon/src/daemon.test.ts`, `apps/desktop/scripts/package-mac.test.ts`

**Deliverables & Invariants:**
- [ ] **H01 & H02 & H03 & H04**: Replace hand-rolled Latin-1 `parseMultipart` with Node 22 binary/UTF-8-safe `Response.formData()` parser (preserving raw uploads, `413` limit, and cleaning up staged disk files if `store.artifacts` mutation throws); adopt `range-parser`, `mime-types`, and `@heph/node-kit` verified file opening.
- [ ] **D06**: Replace hand-rolled CLI flag loop in `packages/daemon/src/cli.ts` with `node:util.parseArgs` (fixing boolean flags before subcommands).
- [ ] **K01–K04 & P02 & P03 & P06**: Stage external plugin installs/upgrades into a temp directory and atomically swap on validation (`plugin-manager.ts`); stage `package-mac.mjs` into a temporary staging directory and validate daemon/plugin entrypoints before replacing the release directory; share `scripts/lib/ts-import-scanner.mjs` across `check-dep-boundaries.mjs` and `check-ui-system.mjs`; validate `import-vscode-theme.mjs` output with SDK schemas and `writeFileAtomic`.

### Task 3.3 (Lane W3-B): Adopt `@heph/node-kit`, Single-Source Zod Schemas & YAML/TOML Parsers Across Plugins

**Files:**
- Modify: `plugins/worktree/package.json`, `plugins/worktree/src/checkpoint.ts`, `plugins/worktree/src/git-actions.ts`, `plugins/worktree/src/worktree-manager.ts` (delete duplicate `plugins/worktree/src/git-exec.ts` or re-export from `@heph/node-kit`)
- Modify: `plugins/git-diff/package.json`, `plugins/git-diff/src/diff.ts`, `plugins/git-diff/src/git-actions.ts`, `plugins/git-diff/src/host.ts` (delete duplicate `plugins/git-diff/src/git-exec.ts`)
- Modify: `plugins/files/package.json`, `plugins/files/src/path-safety.ts`, `plugins/files/src/fs-walk.ts`
- Modify: `plugins/open-in/package.json`, `plugins/open-in/src/external-apps.ts`, `plugins/open-in/src/host.ts`
- Modify: `plugins/skills/package.json`, `plugins/skills/src/skills-scan.ts`, `plugins/skills/src/index.ts`
- Modify: `plugins/acp-runtime/package.json`, `plugins/acp-runtime/src/presets.ts`, `plugins/acp-runtime/src/agent-config-store.ts`
- Modify: `plugins/channel-bus/src/collab-mcp.ts`
- Modify: `plugins/session-import/src/host.ts`, `plugins/session-import/src/scanners/jsonl.ts`
- Test: All corresponding plugin unit tests

**Deliverables & Invariants:**
- [ ] **R01 & R02 & R03**: Delete duplicated `git-exec.ts` and scratch-index logic from `worktree` and `git-diff` in favor of `@heph/node-kit`; unify `writeFileAtomic`, `openVerifiedRegularFile`, and `resolveExecutable` across `files`, `open-in`, `acp-runtime`.
- [ ] **W04 / SKILL-01 / SKILL-02 / SKILL-03**: Parse Skills YAML frontmatter with `yaml` (`parseDocument` / `parse` on bounded 8 KiB header + Zod schema, supporting multiline/folded descriptions) and async directory traversal; use stable error codes instead of English error message equality.
- [ ] **MCP-01 & MCP-03**: Define single-source Zod input schemas for every `CollabMcp` tool, deriving both runtime validation and MCP JSON Schema (`z.toJSONSchema()`), removing hand-rolled `requireString`/`optionalEnum` duplication.
- [ ] **IMP-01 & IMP-03 & IMP-05 & IMP-06**: Consolidate `SessionScanner` registry in `session-import`, report structured `TranscriptCoverage` & provider scan status diagnostics, and reconcile durable import provenance cleanly.

---

## Wave 4: Shared UI Overlays, Zero `window.confirm`, Mega-Component Decomposition & Client Plugin Contracts

### Task 4.1 (Lane W4-A): `@heph/ui` Floating Infrastructure, `<ConfirmDialog>`, Markdown Core & Tree/Resize Primitives

**Files:**
- Modify: `packages/ui/package.json`
- Create: `packages/ui/src/floating.ts` (shared `@floating-ui/dom` positioning + outside-dismiss + focus restoration hook)
- Create: `packages/ui/src/ConfirmDialog.tsx` (`ConfirmDialog`, `ConfirmProvider`, `useConfirm`)
- Create: `packages/ui/src/useResizablePanel.ts`
- Create: `packages/ui/src/TreeRow.tsx`
- Modify: `packages/ui/src/Select.tsx`, `packages/ui/src/DropdownMenu.tsx`, `packages/ui/src/overlays.tsx`, `packages/ui/src/CommandMenu.tsx`, `packages/ui/src/index.ts`
- Modify: `scripts/check-ui-system.mjs` (enforce `windowConfirm === 0` as a hard failure)
- Test: `packages/ui/src/ui.test.tsx`

**Deliverables & Invariants:**
- [ ] **W02 / U01 / U02 / U03**: Unify `Select`, `DropdownMenu`, and `Tooltip` positioning and outside-click/Escape dismissal on `@floating-ui/dom`; track `CommandMenu` active command by stable `item.id` instead of mutable array index; support localized `closeLabel`/`dismissLabel` props while keeping 100% of existing visual tokens and CJK IME guards.
- [ ] **R06 / A18**: Ship `<ConfirmDialog>` and `ConfirmProvider` / `useConfirm()` in `@heph/ui` (monochrome + hairline + Morandi danger/primary variants, Escape/Enter with `isImeCompositionKey` guard, focus restoration); add AST rule in `scripts/check-ui-system.mjs` failing CI on any `window.confirm` or `confirm(...)` call in UI/plugin sources.
- [ ] **B02 / B06**: Export reusable `useResizablePanel` (pointer capture, keyboard arrows, min/max clamping) and accessible `TreeRow` / `useTreeKeyboard` primitives.

### Task 4.2 (Lane W4-B): Workbench UI Confirm Replacement, Mutation/Resource Hooks & `ChatComposer` Decomposition

**Files:**
- Create: `plugins/workbench-ui/src/lib/async-resource.ts` (`useAsyncResource`, `useKeyedMutation`, `TypedStorage`)
- Create: `plugins/workbench-ui/src/components/composer/useComposerSessionMeta.ts`
- Create: `plugins/workbench-ui/src/components/composer/useComposerAutocomplete.ts`
- Create: `plugins/workbench-ui/src/components/composer/useComposerDraft.ts`
- Modify: `plugins/workbench-ui/src/components/ChatComposer.tsx`
- Modify: `plugins/workbench-ui/src/components/ComposerOptionsPopover.tsx`
- Modify: `plugins/workbench-ui/src/components/Sidebar.tsx`
- Modify: `plugins/workbench-ui/src/views/SettingsWorkspacesView.tsx`
- Modify: `plugins/workbench-ui/src/views/SettingsDaemonView.tsx`
- Modify: `plugins/workbench-ui/src/views/WorkbenchShell.tsx`
- Modify: `plugins/workbench-ui/src/rpc-client.ts` (remove dead plugin-only convenience methods while keeping generic RPC transport)
- Modify: `plugins/workbench-ui/src/lib/project-helpers.ts` (deduplicate entity list helpers with `stores.ts`)
- Test: `plugins/workbench-ui/src/workbench-ui.test.tsx`, `plugins/workbench-ui/src/components/ComposerOptionsPopover.test.tsx`

**Deliverables & Invariants:**
- [ ] **A18**: Wrap `WorkbenchShell` in `ConfirmProvider` and replace all 6 `window.confirm()` calls (`Sidebar.tsx` ×3, `SettingsWorkspacesView.tsx` ×2, `SettingsDaemonView.tsx` ×1) with `await confirm({ title, description, confirmLabel, cancelLabel, tone: "danger" })`.
- [ ] **A09 & A10 & A11**: Extract `useComposerSessionMeta` (separating `confirmedMeta` from request-tagged `optimisticPatch` so `A -> B -> C` double failure rolls back cleanly to `A`), `useComposerDraft` (preserving submitted snapshot when slash commands return `{ ok: false }` or `message.post` rejects, restoring inline if editor is still empty or offering one-click restore), and unified `useComposerAutocomplete` (request-generation-guarded `@mention` + `/slash` completion).
- [ ] **A20 & A21**: Replace `removingWtId` singleton in `SettingsWorkspacesView.tsx` with `useKeyedMutation` (`Set<string>`) + pre-delete dirty status re-verification; gate `SettingsDaemonView.tsx` save on initial settings resource readiness and clamp `maxAutoHops` max to `5` (matching `AGENTS.md` Red Line #4).
- [ ] **B03 & B10 & B11**: Remove unused plugin-specific convenience methods from `workbench-ui/src/rpc-client.ts`, unify immutable `upsertById`/`removeById`, and centralize guarded `localStorage` access via `TypedStorage`.

### Task 4.3 (Lane W4-C): Client SDK Contracts, Hybrid Plugins, Electron Browser Picker ID & External `heph-plugins`

**Files:**
- Modify: `packages/plugin-sdk/src/client.ts` (typed `ActionResult<T>`, `mountReactSlot`, file resource URI codec, Vite build preset helper)
- Modify: `plugins/workbench-ui/src/lib/resource-registry.ts`, `plugins/workbench-ui/src/main.tsx`
- Modify: `plugins/files/src/FilesDrawer.tsx`, `plugins/files/src/markdown.tsx`, `plugins/files/src/slots.tsx`
- Modify: `plugins/git-diff/src/DiffDrawer.tsx`, `plugins/git-diff/src/ChangedFilesTree.tsx`
- Modify: `plugins/session-import/src/SessionImportModal.tsx`
- Modify: `plugins/terminal/src/pty-host.ts`, `plugins/terminal/src/host.ts`, `plugins/terminal/src/TerminalDrawer.tsx`, `plugins/terminal/src/BottomTerminalDrawer.tsx`
- Modify: `plugins/open-in/src/client.tsx`
- Modify: `apps/desktop/src/browser-service.ts`, `apps/desktop/src/browser-guest.cts`, `apps/desktop/src/preload.cts`
- Modify: `/Users/terenceliu/Downloads/development/heph-plugins/plugins/web-preview/src/*` and `/Users/terenceliu/Downloads/development/heph-plugins/plugins/pdf-preview/src/*`
- Test: `apps/desktop/src/browser-service.test.ts`, plugin tests in `plugins/*` and `heph-plugins`

**Deliverables & Invariants:**
- [ ] **B04 & B05 & B13 & B14**: Add structured `ActionResult<T>` / `hasAction(id)` capability query to client action bus, canonical file resource URI encode/decode helpers, error-bounded `mountReactSlot` helper, and shared client-plugin Vite config preset in `@heph/plugin-sdk`.
- [ ] **A30 & A31 & A32 & A33 & B07 & B08 & PTY-01 & PTY-02**:
  - `FilesDrawer`: per-directory `idle | loading | ready | failed` map (allowing retry on re-expand), decouple line-jump from file content refetch, align fence-length/tilde Markdown parsing with `workbench-ui`.
  - `DiffDrawer`: use authoritative Git status file paths + `@pierre/diffs` model instead of ambiguous ` b/` header regex; guard `localStorage`.
  - `SessionImportModal`: separate `imported` from `refresh_failed` so hydration errors don't misreport completed imports as failed.
  - `Open In`: register menu/file slots unconditionally and refresh external-app inventory asynchronously.
  - `Terminal`: strictly bound `pty-host.ts` scrollback to `64 KiB` even for single oversized chunks; expose `pty.list` & reattach/status bar in `TerminalDrawer` disabling dropped keystrokes while disconnected.
- [ ] **B01 & B02 & WEB-01–04 & PDF-01**: Add `{ requestId, navigationGeneration }` to Electron DOM picker IPC and recoverable `crashed` view state to `browser-service.ts`; update `heph-plugins` (`web-preview` & `pdf-preview`) to consume `@heph/plugin-sdk/client` types, propagate picker operation generation, sanitize shared URLs to origin+pathname by default, and enforce target-validated `composer.attachContext` without untargeted cross-chat `insertText` fallback.

---

## Final Gate: End-to-End Verification, Visual Audit & macOS Packaging

- [ ] Run full repository verification: `pnpm lint`, `pnpm typecheck`, `pnpm check:boundaries`, `pnpm check:ui`, `pnpm test`, `pnpm build`, `pnpm test:e2e`.
- [ ] Run external `heph-plugins` build & test suite (`pnpm test && pnpm build` in `/Users/terenceliu/Downloads/development/heph-plugins`).
- [ ] Capture and inspect high-DPI Light & Dark mode screenshots via Playwright (verifying Chat Stream, T3 Composer Picker, New Thread, in-app `<ConfirmDialog>` on Delete Conversation, Files/Diff/Terminal drawers, Settings).
- [ ] Build & verify macOS release bundle (`pnpm package:mac`, `codesign --verify`, `hdiutil verify`) and install updated `/Applications/Heph Work.app` without touching Legacy app.
