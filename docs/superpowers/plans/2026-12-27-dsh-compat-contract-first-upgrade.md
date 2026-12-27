# `@core/dsh-compat` Contract-First Architecture Upgrade Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Transform `@core/dsh-compat` from per-plugin patching (`dsh-synapse`-specific hacks and hollow service stubs) into a single-source-of-truth, versioned, Contract-First DSH compatibility layer — fixing `Cannot read properties of undefined (reading 'session')` on prompt submission at the protocol level and guaranteeing that every advertised DSH capability is backed by a verified implementation and 4-layer conformance tests.

**Architecture:** All DSH protocol contracts live strictly inside `plugins/dsh-compat/` (preserving Red Line #1: zero DSH references in `packages/*` or `plugins/workbench-ui/*`). A single `ContractRegistry` derives Discover capability catalogs, manifest preflight rules, Cordis runtime injection allowlists, and the conformance test matrix. Protocol implementations are organized into clean Suites (`sessions`, `conversation`, `workspace`, `shell`, `platform`) with zero plugin-name runtime branches and zero hollow stubs.

**Tech Stack:** TypeScript (strict, ESM `NodeNext`), Node `>= 22.19.0`, Cordis 4, React 19 (shared singleton via `frontendRuntime`), Vite 8 (zero-bare-import single ESM client bundle), Vitest, Playwright, Biome.

**Spec & Audit Reference:**
- [dsh-compat-contract-first-architecture.md](file:///Users/terenceliu/.gemini/antigravity-cli/brain/7587228e-1ab3-4dae-9271-64401750fc6a/dsh-compat-contract-first-architecture.md)
- [2026-12-27-dsh-compat-a-lite-and-discover-design.md](file:///Users/terenceliu/Downloads/development/codeg/docs/superpowers/specs/2026-12-27-dsh-compat-a-lite-and-discover-design.md)
- Upstream DSH reference (read-only contract anchor, NEVER a CI runtime dependency): `/Users/terenceliu/Downloads/development/ADE/deepseek-harness/packages/` (revision `e018ed8b99`)

## Global Constraints

- **Red Line #1 (DSH Strict Isolation):** `packages/*` and `@core/acp-runtime`, `@core/worktree`, `@core/channel-bus`, `@core/workbench-ui` MUST maintain ZERO imports, dependencies, or textual references to `@core/dsh-compat`, `dsh`, or `@deepseek-ai/*` (`pnpm check:boundaries` 0 violations).
- **Single Source of Truth:** Every token in `DSH_CAPABILITY_CATALOG` MUST be derived from `ContractRegistry` and backed by both a real implementation and passing L1/L2 conformance tests. Zero hollow aliases, zero `unverified -> supported` auto-upgrades, zero allow-by-default unknown externals.
- **Zero Plugin-Specific Runtime Branches:** Zero `.dsh-synapse-overlay` hardcoding, zero plugin-name `if` branches in runtime code, zero duplicated Session implementations (`client-shims.ts` consolidated/removed).
- **Security Boundaries:** Remove arbitrary `config.client.call()` passthrough from client plugins; `session.prompt()` only accepts validated text blocks in `"queue"` mode over a trusted human-submission path bridged to `channels.postHumanMessage`, refusing non-human forgery, `"steer"`, and unsafe multi-writer submissions.
- **Guardrail G1 (Browser Bundle Purity):** `plugins/dsh-compat/dist/client-runtime.js` remains a single browser ESM file with ZERO bare import specifiers and ZERO bundled React copy.

## Review Focus (Mandatory Negative / Anti-Regression Tests)

1. `reference.ready` missing / `undefined` MUST fail conformance tests.
2. `sessions.binding(id)` returning a fresh object per call OR implicitly retaining an unretained session MUST fail conformance tests.
3. Duplicate `reference.release()` MUST be idempotent and NEVER decrement another consumer's reference count.
4. `uiConversation.binding(id).target("chat")` triggering navigation (`closeMainView` / `openThread`) MUST fail conformance tests.
5. Unknown `external` modules, hollow short/long aliases of unsupported services, empty `subscribe()` disposers (leaks after dispose), and untrusted/non-human `prompt()` calls MUST be rejected and proven by tests.

---

## Wave A: P0 (Freeze & Tighten Catalog) + P1 (Contract Registry & Test Harness)

### Task A1: P0 + P1 — Tighten Catalog, Remove Hollow Stubs & Build Single-Source-of-Truth `ContractRegistry`

**Files:**
- Create: `plugins/dsh-compat/src/contracts/types.ts`
- Create: `plugins/dsh-compat/src/contracts/profiles.ts`
- Create: `plugins/dsh-compat/src/contracts/registry.ts`
- Create: `plugins/dsh-compat/src/contracts/contract-registry.test.ts`
- Modify: `plugins/dsh-compat/src/capabilities/catalog.ts` (derive from `ContractRegistry` — no hand-maintained duplicate token list!)
- Modify: `plugins/dsh-compat/src/capabilities/compatibility.ts` (strict allowlist for externals, remove name-based `verified` heuristics, remove theme keyword hacks where superseded by capabilities)
- Modify: `plugins/dsh-compat/src/capabilities/inspect.ts` (REMOVE `unverified -> supported` auto-upgrade; conservative `partial`/`unverified` when manifest only proves token names)
- Modify: `plugins/dsh-compat/src/client/index.ts` (REMOVE arbitrary `config.client.call()` passthrough, REMOVE hollow `connection`, `remotes`, `@deepseek-ai/dsh-client-runtime`, `renderer`/`sidebar`/`sidebarRight` mechanical aliases, client `settings` alias, and module-as-service entries `dsh-client-store` / `dsh-client-ui-primitives`)
- Modify: `plugins/dsh-compat/src/incompat-check.ts` (derive checks strictly from `ContractRegistry`)
- Delete or deprecate-into-reexport: `plugins/dsh-compat/src/client-shims.ts` (eliminate duplicate Session implementation; update `plugins/dsh-compat/src/client.ts` & tests to use the single production adapter!)

**Interfaces:**
- Produces in `plugins/dsh-compat/src/contracts/`:
  - `ContractDescriptor`: `{ id: string; aliases?: readonly string[]; kind: "service" | "module" | "slot" | "event"; side: "host" | "client"; status: "supported" | "partial" | "unsupported"; upstreamRevision: string; profile: "dsh-0.1.7" | "dsh-0.4"; notes?: string; testId: string }`
  - `CONTRACT_REGISTRY`: single source of truth array of all descriptors.
  - Derived helpers: `supportedClientServiceTokens()`, `supportedHostServiceTokens()`, `supportedClientModules()`, `supportedClientSlots()`, `isSupportedToken(side, token)`.
  - `VERIFIED_PLUGIN_EVIDENCE`: versioned evidence records (`{ id, version, dshProfile, verifiedAt, operations }`) separate from runtime logic.

- [ ] **Step 1:** Create `src/contracts/{types,profiles,registry}.ts` capturing honest status (`supported` / `partial` / `unsupported`) for every client service, host service, client module, and slot — explicitly removing hollow stubs (`remotes`, `dsh-client-runtime`, mechanical `renderer`/`sidebar`/`sidebarRight`, hollow `connection`, client `settings` alias, module-as-service `dsh-client-store`/`dsh-client-ui-primitives`, and moving Host `commands`/`skills`/`tools`/`mcpManager`/`actionCards` to `partial` or internal-only unless contract-verified!).
- [ ] **Step 2:** Refactor `capabilities/catalog.ts`, `capabilities/compatibility.ts`, `capabilities/inspect.ts`, and `incompat-check.ts` to derive 100% from `CONTRACT_REGISTRY`:
  - Reject any unknown `external` module (allowlist-only, not blacklist-only!).
  - Remove `level: metadata.level === "unverified" ? "supported" : metadata.level`.
  - Keep `inspectManifest` honest: `"supported"` only when all declared host/client/external contracts are verified in `CONTRACT_REGISTRY`, `"partial"` when using explicitly partial subsets, `"unsupported"` when any required capability is missing/unsupported, `"unverified"` when manifest lacks sufficient evidence.
- [ ] **Step 3:** Remove `config.client.call` passthrough and all hollow client aliases from `src/client/index.ts`, and remove duplicate session implementation in `src/client-shims.ts` (updating `src/client.ts` & existing tests cleanly).
- [ ] **Step 4:** Write `src/contracts/contract-registry.test.ts` enforcing:
  - Every `supported` descriptor in `CONTRACT_REGISTRY` has a non-empty `testId` and matches runtime allowlists;
  - Unsupported tokens are rejected under BOTH short alias and `@deepseek-ai/dsh-*` long name;
  - Unknown `external` modules are rejected at Discover/preflight time;
  - `unverified` manifests are NEVER auto-upgraded to `supported`.
- [ ] **Step 5:** Verify `pnpm --filter @core/dsh-compat build && pnpm --filter @core/dsh-compat test && pnpm --filter @core/dsh-compat typecheck && pnpm check:boundaries`.

---

## Wave B: P2 (`SessionRegistry` + `PromptAdapter`) & P4 (`FrameAdapter` + Standard `Slots`) — PARALLEL

### Task B1: P2 — Real `SessionRegistry` & Trusted `PromptAdapter` (`suites/sessions/` + Host Prompt RPC)

**Files:**
- Create: `plugins/dsh-compat/src/suites/sessions/types.ts`
- Create: `plugins/dsh-compat/src/suites/sessions/session-registry.ts`
- Create: `plugins/dsh-compat/src/suites/sessions/prompt-adapter.ts`
- Create: `plugins/dsh-compat/src/suites/sessions/index.ts`
- Modify: `plugins/dsh-compat/src/host-plugin.ts` (register `dsh.sessions.prompt` RPC bridging cleanly to `channels.postHumanMessage` with validation + safe multi-writer guard!)
- Create: `plugins/dsh-compat/src/tests/contracts/session-contract.test.ts`

**Interfaces:**
- Produces in `suites/sessions/`:
  - `SessionBinding`: `{ readonly sessionId: string; readonly id: string; readonly session: DshClientSession; readonly eventSource: SessionEventSource; readonly ctx: { readonly sessionId: string } }`
  - `DshClientSession`: `{ readonly sessionId: string; prompt(blocks: readonly PromptBlock[], mode?: "queue" | "steer"): Promise<RemoteResult<{ accepted: true }>>; getSnapshot(): SessionRuntimeSnapshot; subscribe(listener: () => void): () => void; loadThrough(seq: number): Promise<void> }`
  - `SessionReference`: `{ readonly sessionId: string; readonly ready: Promise<SessionBinding>; readonly binding: SessionBinding; release(): void; [Symbol.dispose](): void }`
  - `SessionRegistry`:
    - `list`: reactive `Listenable<SessionListSnapshot>` (`{ ids, byId }`) with live `retainedBy` counts updated locally (no full `dsh.sessions.list` refetch on every retain/release!) and active `mainView` route tracking.
    - `retain(sessionId, options?: { source?: string; facets?: string[] }): SessionReference` (creates/reuses active `SessionGeneration`, returns independent idempotent `SessionReference`, decrements ONLY its own count on `release()`, disposes generation on last release).
    - `binding(sessionId): SessionBinding | undefined` (borrows ONLY an already-retained active binding; returns `undefined` if unretained; referentially stable within same generation!).
    - `create(input?): Promise<string>` (returns `SessionId` string per real DSH contract!).
    - `fork(input): Promise<string>` (returns `SessionId` string per real DSH contract!).
- Host RPC `dsh.sessions.prompt`:
  - Input schema: `{ sessionId: z.string().min(1), blocks: z.array(z.object({ type: z.literal("text"), text: z.string() })).min(1), mode: z.enum(["queue", "steer"]).default("queue"), trustedUserGesture?: z.boolean() }`.
  - Rejects `"steer"` with `{ ok: false, error: { code: "UNSUPPORTED_MODE", message: "..." } }`.
  - Rejects empty text, unknown session, or unsafe multi-writer `@mention` dispatch before forwarding to Heph Work's `channels.postHumanMessage` (never bypassing `ChannelService`, ACP routing, Worktree isolation, or `DecisionGate`!).

- [ ] **Step 1:** Write L1/L2/L3 contract tests in `src/tests/contracts/session-contract.test.ts` including ALL negative assertions:
  - `retain()` returns `{ ready: Promise<SessionBinding>, binding, release, [Symbol.dispose] }` and `await ref.ready === ref.binding`;
  - `binding(id)` returns `undefined` before retain, returns the EXACT same `SessionBinding` object across repeated calls while retained, and returns `undefined` again after last release;
  - Calling `ref1.release()` twice does NOT affect `ref2` or decrement `retainedBy` below `ref2`'s count;
  - `ref.binding.session.prompt([{ type: "text", text: "hi" }], "queue")` resolves `{ ok: true, value: { accepted: true } }` and rejects `"steer"`, released references, and non-text/empty blocks;
  - `create()` and `fork()` resolve to a `string` `SessionId` (not `{ id }`).
- [ ] **Step 2:** Implement `suites/sessions/{types,session-registry,prompt-adapter,index}.ts` (strictly browser-safe, zero bare runtime imports!).
- [ ] **Step 3:** Add `dsh.sessions.prompt` RPC in `host-plugin.ts` forwarding strictly to `channels.postHumanMessage` (no direct DB writes, no agent spoofing).
- [ ] **Step 4:** Verify `pnpm --filter @core/dsh-compat test && pnpm --filter @core/dsh-compat typecheck`.

---

### Task B2: P4 — Single `FrameAdapter` & Clean Standard `Slots` (`suites/shell/` — Parallel with Task B1)

**Files:**
- Create: `plugins/dsh-compat/src/suites/shell/frame-adapter.ts`
- Create: `plugins/dsh-compat/src/suites/shell/index.ts`
- Modify: `plugins/dsh-compat/src/client/slots.ts`
- Create: `plugins/dsh-compat/src/tests/contracts/shell-contract.test.ts`

**Interfaces:**
- Produces in `suites/shell/`:
  - `createFrameAdapter(deps: { shellLayout?: RuntimeShellLayout; nav?: RuntimeNav })`:
    - Single source of truth for DSH AppFrame DOM/CSS environment:
      - Derives `--dsh-frame-chrome-top` and `--dsh-frame-top-clearance` from real host topbar geometry (reading actual `[data-testid="sidebar-header"]` / header rect when present, falling back cleanly on macOS desktop without hardcoding any plugin CSS class!);
      - Sets `data-platform="darwin"` on macOS desktop and mirrors `shellLayout.sidebarCollapsed` onto `document.documentElement` / `document.body[data-sidebar-collapsed]` (NO `.dsh-synapse-overlay` queries, NO ARIA label rewriting, NO second collapsed state!);
      - Provides explicit releasable `requestCompactChrome(ownerId: string): () => void` arbitrating `shellLayout.setChromeMode("shared-compact" | "default")` across standard `shell.overlay` plugins AND optional explicit overlay declarations;
      - Provides `layout` service (`toggleSidebar()`, `panelInfo.getSnapshot()`, `selectPanel(id)`, `subscribe()`).
  - Hardened `client/slots.ts`:
    - Integrates with `FrameAdapter.requestCompactChrome` for `shell.overlay` registrations;
    - Cleans up `renderFactorySlot` (honest undefined/fallback when factory unsupported), eliminates fake owner props, strictly suppresses `slots.inject` for unsupported slot names, guarantees zero DOM/Root/listener leaks on dispose.

- [ ] **Step 1:** Write L1/L2 contract tests in `src/tests/contracts/shell-contract.test.ts` with brand-free fixtures (ZERO `.dsh-synapse-overlay` or plugin names!) verifying:
  - `FrameAdapter` derives chrome clearance from host geometry, mirrors `sidebarCollapsed` cleanly, restores all attributes/CSS vars on dispose;
  - `requestCompactChrome(ownerA)` + `requestCompactChrome(ownerB)` ref-counts properly (restores `"default"` ONLY when all owners release);
  - `slots.inject` does NOT fire for unsupported slot names, priority/order resolves deterministically, and disposal leaves zero DOM/subscription leaks.
- [ ] **Step 2:** Implement `suites/shell/{frame-adapter,index}.ts` and update `client/slots.ts`.
- [ ] **Step 3:** Verify `pnpm --filter @core/dsh-compat test && pnpm --filter @core/dsh-compat typecheck`.

---

## Wave C: P3 (`ConversationAssembly` + `WorkspaceSuite`) & P5 (Platform Contracts & Runtime Wiring)

### Task C1: P3 — Reactive `ConversationAssembly`, Versioned Legacy View & `WorkspaceSuite` (`suites/conversation/`, `suites/workspace/`)

**Files:**
- Create: `plugins/dsh-compat/src/suites/conversation/types.ts`
- Create: `plugins/dsh-compat/src/suites/conversation/chat-target-store.ts`
- Create: `plugins/dsh-compat/src/suites/conversation/conversation-assembly.ts`
- Create: `plugins/dsh-compat/src/suites/conversation/index.ts`
- Create: `plugins/dsh-compat/src/suites/workspace/workspace-suite.ts`
- Create: `plugins/dsh-compat/src/suites/workspace/index.ts`
- Create: `plugins/dsh-compat/src/tests/contracts/conversation-contract.test.ts`

**Interfaces:**
- Produces in `suites/conversation/`:
  - `UiConversationService`:
    - `binding(sessionId): { target(name: "chat"): ChatTargetStore }` — **ZERO navigation side effects**!
    - Same active `SessionGeneration` + `"chat"` target returns the EXACT same `ChatTargetStore` instance.
    - First `subscribe(listener)` activates live projection from `stores.message` / `stores.turn` / `SessionEventSource`; unsubscribing last listener tears down cleanly.
    - `getSnapshot()` returns stable reference when unchanged: `{ order: string[], nodes: Map<string, ConversationNode>, partial?: { blocks: Array<{ kind: "text"; text: string }> }, legacy: { partial?: { blocks: Array<{ kind: "text"; text: string }> } } }` (where `legacy` is explicitly isolated in a versioned `dsh-0.1.7` compatibility projection wrapper!).
- Produces in `suites/workspace/`:
  - `WorkspaceSuite`: reactive `workspaces.list` (`{ items, archivedSessionIds }`) grouped from real Heph Work workspaces/channels/threads (`archiveSession` explicitly omitted while unsupported), and `uiWorkspace.openSession(sessionId)` navigating via `nav.openThread` + updating `mainView` active highlight cleanly!

- [ ] **Step 1:** Write L1/L2/L3 tests in `src/tests/contracts/conversation-contract.test.ts` including negative assertions:
  - Calling `uiConversation.binding(id).target("chat")` NEVER calls `nav.closeMainView()` or `nav.openThread()`;
  - Same generation returns referentially identical `ChatTargetStore`;
  - Subscribing activates streaming `partial` text updates and populates `nodes` with stable `key` + `anchorSeq`;
  - Disposing/releasing tears down all store subscriptions (zero leaks).
- [ ] **Step 2:** Implement `suites/conversation/*` and `suites/workspace/*` (browser-safe, zero bare runtime imports!).
- [ ] **Step 3:** Verify `pnpm --filter @core/dsh-compat test && pnpm --filter @core/dsh-compat typecheck`.

---

### Task C2: P5 — Wire `client/index.ts` to Protocol Suites, Upgrade `locale`/`theme`/Host Contracts & Delete Legacy `sessions-bridge.ts` Hacks

**Files:**
- Modify: `plugins/dsh-compat/src/client/locale.ts` (full `LocaleSnapshot`: `{ active, locales, revision }`, `resolveText`, fallback chain, `'locale/change'`)
- Modify: `plugins/dsh-compat/src/client/theme.ts` (structured readonly `ThemeSnapshot`: `{ mode, resolved, dark }`, `'theme/change'`, NO `setTheme`)
- Modify: `plugins/dsh-compat/src/client/index.ts` (assemble `SessionRegistry`, `ConversationAssembly`, `WorkspaceSuite`, `FrameAdapter`, `LocaleRuntime`, `ThemeService`, `Slots` from `ContractRegistry` — ZERO hardcoded `.dsh-synapse-overlay`, ZERO `client.call` passthrough!)
- Delete or slim: `plugins/dsh-compat/src/client/sessions-bridge.ts` (replaced completely by `suites/sessions`, `suites/conversation`, `suites/workspace`, `suites/shell`!)
- Modify: `plugins/dsh-compat/src/dsh-types.ts` (align types with real DSH contracts — remove old simplified shapes!)
- Modify: `plugins/dsh-compat/src/client-translation.test.ts` & `plugins/dsh-compat/src/compat-shims.test.ts` & `plugins/dsh-compat/src/host-contracts.test.ts` (remove `.dsh-synapse-overlay` brand tests, add `locale`/`theme`/peer/host contract conformance tests!)

- [ ] **Step 1:** Upgrade `client/locale.ts` and `client/theme.ts` to match real upstream snapshot shapes.
- [ ] **Step 2:** Rewire `client/index.ts` onto `SessionRegistry` + `ConversationAssembly` + `WorkspaceSuite` + `FrameAdapter`, deleting all `.dsh-synapse-overlay` hacks and `sessions-bridge.ts` legacy duplication.
- [ ] **Step 3:** Update `dsh-types.ts` and unit tests (`compat-shims.test.ts`, `client-translation.test.ts`, `host-contracts.test.ts`), verifying `dist/client-runtime.js` remains single-file browser ESM with ZERO bare import specifiers!
- [ ] **Step 4:** Verify `pnpm --filter @core/dsh-compat build && pnpm --filter @core/dsh-compat test && pnpm --filter @core/dsh-compat typecheck && pnpm check:boundaries`.

---

## Wave D: P6 — Multi-Plugin E2E Matrix, Independent Audit, Packaging & Live Acceptance

### Task D1: P6 — Multi-Plugin E2E Matrix & Full Synapse Prompt-Submission Regression

**Files:**
- Modify: `tests/e2e/dsh-synapse.e2e.test.ts` (add E2E test **actually typing and submitting a prompt inside `dsh-synapse`**, proving `retain -> ready -> binding.session.prompt()` works end-to-end with ZERO `Cannot read properties of undefined (reading 'session')` error and delivers the human message to Heph Work's thread!)
- Modify: `tests/e2e/dsh-compat-a-lite-and-discover.e2e.test.ts` (expand multi-plugin verification matrix: standalone Slot plugin, Settings/Locale/Theme plugin, Host HTTP plugin, `dshmarket`-like readonly loader write rejection, Remote/Gateway negative unsupported rejection — verifying ZERO plugin-name runtime branches and honest Discover `unsupported`/`unverified` classification!)

- [ ] **Step 1:** Update `tests/e2e/dsh-synapse.e2e.test.ts` to test real in-map prompt submission + streaming live reply + logical fork + return to chat.
- [ ] **Step 2:** Update `tests/e2e/dsh-compat-a-lite-and-discover.e2e.test.ts` to cover all 6 multi-plugin matrix archetypes + negative unsupported rejection.
- [ ] **Step 3:** Run full workspace verification: `pnpm lint && pnpm typecheck && pnpm check:boundaries && pnpm check:ui && pnpm test && pnpm build && pnpm test:e2e`.

### Task D2: Independent `@Codex CLI` Audit + Final Packaging & Live Acceptance
- Dispatch a fresh independent `@Codex CLI` auditor to verify every P0–P6 requirement, Red Line #1, Guardrail G1, and all negative conformance tests.
- Rebuild `pnpm package:mac`, install `/Applications/Heph Work.app` (never touching `Heph Work Legacy.app` or `~/.heph-work`), and run live `ego-browser` acceptance testing real prompt submission inside `dsh-synapse`, Discover honesty, and zero console errors.
- Organize clean commits and push to `heph-ie/heph-work`.
