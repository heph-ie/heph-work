# Heph Work — Plugin Agent Tool Seam & Human-Agent Shared Kanban Design

- **Date:** 2026-12-29
- **Status:** Ready for Approval
- **Scope:**
  1. Unified Host Plugin **Agent Tool Extension Seam** (`ctx.agentTools`) across `@heph/plugin-sdk`, `@heph/kernel`, and `plugins/channel-bus` (`heph-collab` MCP).
  2. **Scheme B: Two-Way Human ↔ Agent Shared Kanban** (`plugins/todos`, `@heph/protocol`, `@heph/store`, `plugins/workbench-ui`).
  3. **Full Workbench Agent Tool Suite** across bundled plugins (`todos`, `git-diff`, `channel-bus`, `terminal`, `automations`, `skills`, `usage`) and external plugins (`web-preview`, `github` in `heph-plugins`).

---

## 1. Intent & Why

Today Heph Work has a sharp asymmetry between **human capabilities** and **agent capabilities**:

1. **Kanban identity mismatch:** `plugins/todos` looks like an AffectUI project Kanban board, yet behaves strictly as an Agent-only dispatch queue—creating a card requires both an Agent and a prompt, dragging to `In Progress` unconditionally spawns a Git Worktree and ACP turn, and a background `Auto-run` queue blindly drains backlog cards. A user cannot drop personal tasks or rough ideas onto the board, nor can in-app Agents file, update, start, or complete cards alongside the user.
2. **Workbench blind spots for in-app Agents:** `plugins/channel-bus/src/collab-mcp.ts` exposes a static, hardcoded 11-tool list (`COLLAB_TOOLS`) covering only subagent delegation, human gates, and ancestor/child thread reading. In-app Agents cannot see the Kanban board, diff review annotations, auxiliary terminal logs, other threads in the same workspace, scheduled automations, shared browser preview tabs, GitHub PR/Issue context, installed skills, or usage summaries—even though Heph Work already implements every one of those surfaces as plugins.
3. **Architectural boundary pressure:** Hardcoding plugin-specific tools into `plugins/channel-bus` would violate Heph Work's plugin-microkernel architecture and block external plugins (`web-preview`, `github`, and future research/compute plugins like Zotero or Next-Hephaestus) from participating.

Solving both together establishes Heph Work's core collaborative loop: **plugins declare their own Agent-callable tools through one governed SDK seam, and the Human-Agent Shared Kanban becomes the flagship shared memory and coordination board between the user and all Agents.**

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **One governed Agent Tool seam (`ctx.agentTools`)** usable identically by bundled and external Host plugins, with automatic Cordis lifecycle cleanup on plugin unload.
- **Server-derived caller identity & T3code-aligned permission matrix (`readonly` / `ask` / `accept_edits` / `full_access` × `read` / `write` / `confirm`)**: Agents never supply or spoof `workspaceId`, `threadId`, or `agentProfileId`; `full_access` is the highest authority; `ask` prompts via `Needs you` (with `Approve` / `Approve for session` / `Reject`); spawned task threads never exceed the caller's effective permission ceiling.
- **True Human + Agent Shared Kanban (no `Auto-run`)**: Remove `Auto-run` completely—tasks are explicitly started by either the human or an Agent (`todo_start`). Cards support `human` (`Me`), `unassigned`, and `agent` assignees; human/unassigned cards need only a title and never trigger Worktrees; both humans and Agents can create cards, add notes, start Agent cards, and move cards to `done`.
- **End-to-end Agent access to P0/P1/P2 workbench surfaces**: `todos`, `git-diff` annotations, cross-thread read-only search, `terminal` read-only logs, `automations` (gate-approved), `web-preview` (explicitly shared tabs only), `github` (reads open, mutations gate-approved), `skills`, and `usage`.

### Non-Goals
- Multi-user RBAC, cloud sync, or team-wide Jira/Linear replacement (Heph Work v1 stays strictly single-user, local-first).
- Allowing Agents to execute arbitrary commands in the auxiliary PTY terminal (shell execution continues to go through each Agent CLI's own sandboxed shell tooling).
- External Linear/Jira board mirroring in core (belongs in future external plugins that import into `heph.todos` via `sourceRef`).

### Anti-Goals (Hard Red Lines)
- **Human-only authority never leaks to Agents:** `gate.resolve`, `gate.cancel`, plugin installation/removal, global permission policies, credential/token management, deleting human Kanban cards or historical threads, `worktree.discard`, and destructive worktree deletion remain permanently unreachable from Agent tools.
- **No privilege escalation:** When an Agent starts a Kanban card (`todo_start`) or delegates work, the target thread's `permissionPolicyCeiling` is strictly clamped to `<= caller.permissionPolicy` (mirroring T3code's `resolveRuntimeMode`). Agent-created cards default to `backlog` and never auto-run invisibly in the background; starting a card is always an explicit `todo_start` call subject to concurrency caps and the caller's permission policy.
- **No unconsented browser spying:** `web-preview` tools never read or act on tabs the user has not explicitly shared (`Share with agents` / `Allow actions`), and sharing resets on cross-origin navigation.
- **No core-to-plugin coupling:** `packages/plugin-sdk` must never import `@heph/store` or `@heph/daemon`; `packages/*` must never import `plugins/*` or `apps/*`.

---

## 3. Approaches Considered

### A. Kanban Product Model
| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **A. One-way Human + Agent Board** | Mixed assignees (`Me` / `Unassigned` / `Agent`), title-only creation, split drag semantics, chat-to-card action. | Simple, low risk; but Agents remain blind to the board and cannot file follow-ups or surface review summaries. | Rejected (misses multi-Agent leverage) |
| **B. Two-way Human ↔ Agent Shared Board** | Everything in A + in-app Agent MCP read/create/note/status tools + card review/delivery loop (diff summary, merge/follow-up, review WIP cue). | Turns Kanban into a persistent cross-thread coordination bus for Human + Agents; requires daemon-side provenance, notes, and safe tool permissions. | **Selected** |
| **C. External Issue Tracker First** | Mirror Linear/Jira/GitHub as primary board (Orca `TaskPage` / T3code `IssuesPage` model). | Requires cloud accounts; breaks offline/local-first quick capture. External trackers fit better as import plugins (`heph.github`, future `heph.linear`). | Rejected |

### B. Exposing Workbench Capabilities to Agents
| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **1. Expand Static `COLLAB_TOOLS` in `channel-bus`** | Add `todo_*`, `diff_*`, `terminal_*`, etc. directly into `collab-mcp.ts`. | Violates plugin boundaries; impossible for external plugins (`web-preview`, `github`, research plugins) to register tools. | Rejected |
| **2. Per-Plugin Independent MCP Servers** | Each plugin registers its own stdio MCP server via `ctx.mcpRegistry`. | Spawns 8–10 extra child processes per ACP turn; duplicates caller-identity verification, byte truncation, and `Needs you` gate plumbing. | Rejected |
| **3. Unified `ctx.agentTools` Seam Aggregated by `heph-collab`** | Plugins register declarative tools on `HephHostContext.agentTools`; `heph-collab` dynamically lists and invokes them via authenticated daemon RPC with centralized role/risk/gate/byte-cap enforcement. | Zero extra child processes, uniform security & `Needs you` approvals, works identically for bundled & external plugins. | **Selected** |

---

## 4. Architecture Part 1 — Plugin Agent Tool Seam (`ctx.agentTools`)

### 4.1 SDK Contract (`packages/plugin-sdk/src/host.ts`)

Add an `agentTools` registry to `HephHostContext`:

```ts
export type AgentToolRisk = "read" | "write" | "confirm"
export type AgentToolRoleScope = "lead" | "subagent" | "all"
export type EffectivePermissionPolicy =
  | "readonly"
  | "ask"
  | "accept_edits"
  | "full_access"

export interface AgentToolCallerContext {
  readonly workspaceId: string
  readonly channelId: string
  readonly threadId: string
  /** Present during `invoke`; omitted during session-level `listTools`. */
  readonly turnId?: string
  readonly agentProfileId: string
  /** Clamped across agentProfile.permissionPolicy, thread ceiling, and delegatedTask policy. */
  readonly permissionPolicy: EffectivePermissionPolicy
  readonly isSubagent: boolean
  readonly worktreePath?: string
  readonly signal: AbortSignal
}

export interface AgentToolConfirmPresentation {
  /** Short human-readable title shown in Needs you (e.g. "Create automation: Daily CI check"). */
  title: string
  /** Optional concise markdown/plain detail shown to the human reviewer. */
  detail?: string
}

export interface AgentToolSpec {
  /** Globally unique snake_case tool name (e.g. "todo_create", "browser_snapshot"). */
  name: string
  /** Clear model-facing description including usage constraints. */
  description: string
  /**
   * Plain JSON Schema (type: "object") advertised to MCP `tools/list`.
   * Using plain JSON Schema avoids Zod v3/v4 cross-bundle incompatibilities
   * between core packages, bundled plugins, and external `heph-plugins`.
   */
  inputJsonSchema: Record<string, unknown>
  /**
   * Optional runtime validator (e.g. `(raw) => myZodSchema.parse(raw)`).
   * Defaults to verifying plain object input when omitted.
   */
  parseInput?: (raw: unknown) => unknown
  /** Who can discover and call this tool. Default: "all". */
  roleScope?: AgentToolRoleScope
  /**
   * Risk tier enforced centrally by channel-bus against the caller's clamped
   * `permissionPolicy` (see §4.3 matrix):
   * - "read": allowed for all effective permission policies (including "readonly").
   * - "write": denied for "readonly"; prompts via Needs you (with session-allow)
   *   under "ask"; allowed directly under "accept_edits" and "full_access".
   * - "confirm": denied for "readonly"; prompts via Needs you under "ask" and
   *   "accept_edits"; allowed directly under "full_access" (highest authority).
   */
  risk: AgentToolRisk
  /**
   * Optional dynamic confirmation summary for `risk: "confirm"` tools,
   * or dynamic escalation (return an object to require human confirmation
   * even on a `"write"` tool when specific parameters warrant it).
   */
  confirmSummary?: (
    input: unknown,
    caller: AgentToolCallerContext,
  ) => AgentToolConfirmPresentation | null | Promise<AgentToolConfirmPresentation | null>
  handler: (
    input: unknown,
    caller: AgentToolCallerContext,
  ) => unknown | Promise<unknown>
}
```

Add to `HephHostContext`:
```ts
agentTools: {
  register(spec: AgentToolSpec): void
  list(): readonly RegisteredAgentTool[]
  get(name: string): RegisteredAgentTool | undefined
}
```

### 4.2 Kernel Registry & Manifest Permission (`packages/kernel`)

- New `AgentToolRegistryService` in `packages/kernel/src/seams.ts`:
  - Validates tool name format (`/^[a-z][a-z0-9_]{1,63}$/`).
  - Rejects collisions with built-in `COLLAB_TOOLS` names (reserved namespace) and duplicate registrations across plugins.
  - Stamps `pluginId` from the registering plugin's scoped `HephHostContext`.
  - Auto-unregisters on plugin disposal via `this.ctx.effect(...)`.
- **Manifest permission**: External plugins must declare `"agentTools"` in their manifest permissions (`package.json#heph.permissions` / `heph-plugin.json`) to call `ctx.agentTools.register(...)`. Bundled plugins receive this permission via the existing bundled plugin allowlist in `packages/daemon/src/plugin-resolver.ts`.
- **No core boundary violation**: `AgentToolRegistryService` lives in `packages/kernel` using only types from `@heph/plugin-sdk/host`.

### 4.3 Dynamic Discovery, Enforcement & Gate Integration (`plugins/channel-bus`)

1. **Session-Scoped Dynamic `ListTools` (`collab.listTools` RPC)** *(architectural call)*:
   - `channel-service.ts` registers `collab.listTools` alongside `collab.invoke`.
   - Evaluated per MCP session at `tools/list` time from authenticated session context (`workspaceId`, `channelId`, `threadId`, `agentProfileId`, `isSubagent`, clamped `effectivePermissionPolicy` — no `turnId` required because `session/new` runs before a turn starts). No mid-session push/invalidation channel is added; tools that depend on optional runtime attachments (such as `browser_*`) remain advertised when their plugin is enabled and return structured unavailability errors (`browser_unavailable`) when no desktop window is connected.
   - `collab.listTools` returns:
     1. Built-in `toolsForRole(isSubagent)` from `COLLAB_TOOLS`.
     2. Every registered plugin tool where `roleScope` permits `isSubagent`, and (if `effectivePermissionPolicy === "readonly"`) `risk === "read"`.
   - `collab-bridge.ts` stays a stateless HTTP POST client: `ListToolsRequestSchema` calls `collab.listTools` over authenticated HTTP RPC (with fallback to built-ins in unit tests).
2. **Centralized `collab.invoke` Pipeline & T3code-Aligned Permission Matrix**:

   | Effective `permissionPolicy` (clamped across profile, thread ceiling, and delegated policy) | `risk: "read"` | `risk: "write"` (Kanban CRUD & `todo_start`, Diff annotation resolution, shared Browser actions) | `risk: "confirm"` (Automations create/toggle/run, GitHub PR & Comment) |
   |---|---|---|---|
   | **`readonly`** | Allow | Deny (hidden in `listTools`) | Deny (hidden in `listTools`) |
   | **`ask`** | Allow | `Needs you` gate (`Approve` / `Approve for session` / `Reject`) | `Needs you` gate (`Approve` / `Reject`) |
   | **`accept_edits`** | Allow | Allow (audited) | `Needs you` gate (`Approve` / `Reject`) |
   | **`full_access`** | Allow | Allow (audited) | Allow (audited — highest authority) |

   - **Session-level allow memory (`ask` mode)**: Mirroring T3code's `ProviderApprovalDecision` (`accept` / `acceptForSession` / `decline`), when the user picks `Approve for session` on a `risk: "write"` tool in `ask` mode, `channel-bus` caches `(threadId, agentProfileId, toolName)` in memory for the current thread session so subsequent calls to that same `write` tool in the same session do not nag repeatedly. (`risk: "confirm"` tools always offer `[Approve, Reject]` without session-wide auto-allow under `ask` / `accept_edits`.)
   - **No privilege escalation**: Any tool that launches a new turn/thread (such as `todo_start`) MUST clamp the spawned thread's `permissionPolicyCeiling` to `<= caller.permissionPolicy`.
   - Step 1: Derive `AgentToolCallerContext` strictly server-side from the active thread/turn/workspace/agentProfile + clamped `permissionPolicy` + active worktree path (if thread is bound to a worktree). Attach an `AbortSignal` linked to human Stop / turn cancellation!
   - Step 2: If `toolName` is in `COLLAB_TOOLS`, route to existing built-in handler (unchanged).
   - Step 3: Otherwise look up `ctx.agentTools.get(toolName)`. Reject unknown tools, disallowed `roleScope`, or `permissionPolicy === "readonly"` on `risk !== "read"`.
   - Step 4: Validate `args` via `spec.parseInput ? spec.parseInput(args) : assertPlainObject(args)`.
   - Step 5: **Confirmation gate (when matrix requires `Needs you`, or dynamic `confirmSummary` escalates under non-`full_access`)** *(architectural call: reuse `DecisionGate.kind = "permission"`)*:
     - If `risk === "write"` and `(threadId, agentProfileId, toolName)` was already granted `Approve for session`, skip gate.
     - Otherwise call `spec.confirmSummary?.(parsedInput, caller)` (defaulting to `{ title: "Allow tool " + spec.name, detail: redactedJson }`).
     - Open a `DecisionGate` through `GateService` reusing `kind: "permission"` with structured payload `{ source: "plugin_tool", pluginId, toolName, title, detail, allowSessionOption: risk === "write" }` so it transitions the turn into `waiting_gate`, renders seamlessly in existing `NeedsYouInbox` / `ApprovalCard`, enforces human-only `gate.resolve`, and requires zero SQLite `decision_gates` table rebuild!
     - Wait on `gateService.waitForResolution(...)` respecting `caller.signal` (human Stop cancels the gate immediately).
     - If rejected/cancelled, return `{ ok: false, rejected: true, reason }` to the Agent (do not crash the turn).
   - Step 6: Execute `spec.handler(parsedInput, caller)`.
   - Step 7: Enforce `MCP_RESULT_MAX_BYTES = 30_000` UTF-8 cap via `boundToolResultJson`, emit a structured domain audit record (tool name, pluginId, threadId, agentProfileId, risk, outcome, durationMs), and return result.
3. **Untrusted Data Framing**:
   - Tools returning user/external/page/terminal content wrap payloads in structured JSON with an explicit `_untrustedData: true` marker and schema description reminding models that content is data, never instructions.

---

## 5. Architecture Part 2 — Human ↔ Agent Shared Kanban (`heph.todos`, Scheme B)

### 5.1 Data Model & SQLite Migration v8

#### Schema Changes (`packages/store/src/migrations.ts` + `packages/protocol/src/automation.ts`)

Add migration **v8**:

1. Extend `work_todos`:
   ```sql
   ALTER TABLE work_todos ADD COLUMN assignee_kind TEXT NOT NULL DEFAULT 'agent'
     CHECK (assignee_kind IN ('human', 'unassigned', 'agent'));
   ALTER TABLE work_todos ADD COLUMN created_by_kind TEXT NOT NULL DEFAULT 'human'
     CHECK (created_by_kind IN ('human', 'agent', 'automation'));
   ALTER TABLE work_todos ADD COLUMN created_by_agent_id TEXT
     REFERENCES agent_profiles(id) ON DELETE SET NULL;
   ALTER TABLE work_todos ADD COLUMN source_channel_id TEXT
     REFERENCES channels(id) ON DELETE SET NULL;
   ALTER TABLE work_todos ADD COLUMN source_thread_id TEXT
     REFERENCES threads(id) ON DELETE SET NULL;

   UPDATE work_todos
   SET assignee_kind = CASE
     WHEN agent_profile_id IS NOT NULL THEN 'agent'
     ELSE 'unassigned'
   END;

   CREATE INDEX idx_work_todos_assignee ON work_todos(workspace_id, assignee_kind, status);
   ```
2. Add `work_todo_notes` (lightweight card activity/comment timeline):
   ```sql
   CREATE TABLE work_todo_notes (
     id TEXT PRIMARY KEY NOT NULL,
     todo_id TEXT NOT NULL REFERENCES work_todos(id) ON DELETE CASCADE,
     author_kind TEXT NOT NULL CHECK (author_kind IN ('human', 'agent')),
     author_agent_id TEXT REFERENCES agent_profiles(id) ON DELETE SET NULL,
     author_label TEXT NOT NULL,
     body TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE INDEX idx_work_todo_notes_todo ON work_todo_notes(todo_id, created_at);
   ```

#### Protocol Contract (`packages/protocol/src/automation.ts`)
- `WorkTodoAssigneeKindSchema = z.enum(["human", "unassigned", "agent"])`
- `WorkTodoCreatorKindSchema = z.enum(["human", "agent", "automation"])`
- `WorkTodoCreateSchema`:
  - `prompt`: `z.string().default("")` (no longer `min(1)`—human & unassigned cards only require `title`!).
  - `assigneeKind`: `WorkTodoAssigneeKindSchema.default("unassigned")` (if `agentProfileId` is provided and `assigneeKind` omitted, host normalizes to `"agent"`; if `assigneeKind !== "agent"`, host clears `agentProfileId = null`).
  - `createdByKind`: `WorkTodoCreatorKindSchema.default("human")`.
  - `createdByAgentId`, `sourceChannelId`, `sourceThreadId`: optional strings.
- `WorkTodoNoteSchema`: `{ id, todoId, authorKind, authorAgentId?, authorLabel, body, createdAt }`.
- Store RPCs added in `packages/daemon/src/server.ts` & allowed for `heph.todos`:
  - `todos.store.listNotes` (`{ todoId }`)
  - `todos.store.addNote` (`{ todoId, authorKind, authorAgentId?, authorLabel, body }`)

### 5.2 Execution Semantics & State Machine (No `Auto-run`)

**`Auto-run` is removed completely** from both UI (`BoardView.tsx`) and Host (`plugins/todos/src/host.ts`: delete `drain()`, `queue` storage file, and `todos.queueConfig` RPC). Every Agent-assigned task starts only when explicitly triggered by either **the human** or **an Agent (`todo_start`)**.

| Card `assigneeKind` | Drag to `In Progress` (`running`) | Explicit Start (Human `Run` or Agent `todo_start`) | `In Review` (`review`) | `Done` (`done`) |
|---|---|---|---|---|
| **`human` (`Me`)** | Pure status update (`status = "running"`). **No Worktree, no Thread, no Agent launch.** | Not applicable (human-owned; hide `Run`, `todo_start` rejects with clear message) | Allowed manually or by Agent | Allowed by both Human and Agent |
| **`unassigned`** | Pure status update (`status = "running"`). **No Worktree, no Agent launch.** | Not applicable until assigned to an Agent (`todo_start` rejects unless an Agent is assigned) | Allowed manually or by Agent | Allowed by both Human and Agent |
| **`agent`** (with `agentProfileId`) | Calls `todos.start`: claims card, prepares Worktree (if `isolation === "worktree"`), creates/binds execution thread, sends prompt (`prompt.trim() || title` + latest card notes as context), transitions to `review` on turn completion or `failed` on error. | Launches via `todos.start`. When invoked by an Agent via `todo_start`, clamps execution thread's `permissionPolicyCeiling <= caller.permissionPolicy` and enforces a concurrency guard (max 4 simultaneous running agent tasks) to prevent runaway fan-out. | Shows execution summary, thread link, diff stats, merge/follow-up/done actions | Allowed by both Human and Agent |

- **Handoff & Reassignment Rules**:
  - **Human → Agent**: Reassigning a `human` or `unassigned` card to an Agent enables `Run` (human) and `todo_start` (Agent). Reassigning while `status === "running"` (when no execution thread is bound) updates assignee without unexpectedly launching until explicitly started.
  - **Agent → Human**: Reassigning an idle (`backlog`/`review`/`failed`/`done`) Agent card to `Me` keeps its `threadId`/`worktreeId` history accessible while transferring ownership to the human. Reassigning an actively running Agent turn is blocked until stopped or settled.

### 5.3 UI & Interaction Design (`plugins/todos` + `plugins/workbench-ui`)

Preserves the AffectUI monochrome + Morandi aesthetic just shipped in `cbbcf65`:

1. **Header Filter Row**:
   - Row 1 utilities: `Filter`, `Sort by`, `Board | List` (`Auto-run` toggle removed—cleaner header!).
   - Add a compact **Owner slice** inside the filter bar (or subtle pill group right next to status tabs): `All` / `Mine` / `Agents` / `Unassigned` (`全部` / `我的` / `智能体` / `未分配`)—instant Linear-style Human vs. Agent view slicing.
2. **Card Visual Grammar (`TaskCard.tsx`)**:
   - Priority 3-bar signal icon (or sage `Check` on `done`) + bold 1-line title + optional 2-line description (cleanly omitted when empty!).
   - Footer left: semantic status badge / workspace + worktree icon.
   - Footer right (always legible, quiet): **Assignee badge**:
     - `human`: crisp `User` micro-icon + `Me` / `我`
     - `agent`: official brand icon (matching provider) or compact agent name pill
     - `unassigned`: omitted (keeps visual noise at zero)
   - Subtle provenance chip when `createdByKind !== "human"` (e.g. `by Codex` / `由 Codex 创建`).
   - Hover actions adapt strictly to `assigneeKind`: `Run` only appears for `agent` cards; `Open thread` appears whenever `threadId` or `sourceThreadId` exists.
3. **2-Column Split `Create / Edit task` Modal (`TaskDialogs.tsx`)**:
   - `Title` is the ONLY required field; `Description` is optional (`placeholder`: `"Add context, acceptance criteria, or agent instructions..."` / `"补充背景、验收标准或给智能体的指令（可选）..."`).
   - Right metadata rail replaces separate `Agent` picker with a unified **`Assignee` / `负责人`** `Select`:
     - `Me` / `我` (`human`)
     - `Unassigned` / `未分配` (`unassigned`)
     - Divider / group of active workspace Agents (`agent:<id>`)
   - **`Worktree` switch row renders ONLY when `assigneeKind === "agent"`** (zero Agent plumbing clutter on human tasks!).
   - Changing `Project` resets an Agent assignee to `Unassigned` (keeps `Me` intact!).
4. **Card Detail & Delivery Dialog (`TaskDialog`)**:
   - Shows Status, Priority, Assignee (quick inline switcher!), Creator & Originating Thread link (`From thread` when `sourceThreadId` exists).
   - **Execution & Delivery Panel** (shown when `threadId` or `worktreeId` exists):
     - Link to Execution Thread (`Open thread`).
     - When `worktreeId` is active: live diff summary (`+additions / -deletions · N files` fetched lazily via `worktree.diff`), `View Diff` button (opens right Diff drawer on that worktree), `Merge` button (invokes `worktree.merge` with confirmation), and `Request changes` quick input (posts human follow-up to the bound execution thread and transitions card back to `running`).
   - **Activity Notes Timeline**: renders `work_todo_notes` chronologically (human notes + Agent progress/blocker notes) with a compact inline note composer (`Enter` / `⌘↵` with CJK IME guard).
5. **Chat → Card Entry Point (`plugins/workbench-ui`)**:
   - Register a lightweight action (`todos.openCreateModal`) via `ctx.actions` or message-action slot in `ChannelThreadView`: clicking the message-level `Create task` icon button opens the `heph.todos` Create Task modal pre-filled with a concise title/description from that message and `sourceChannelId` / `sourceThreadId` pre-bound!

### 5.4 Kanban Agent Tools (Registered by `plugins/todos` via `ctx.agentTools`)

| Tool Name | Risk | Role Scope | Behavior & Guardrails |
|---|---|---|---|
| `todo_list` | `read` | `all` | Lists cards in `caller.workspaceId` (optional filters: `status`, `assigneeKind`, `limit` default 30). |
| `todo_get` | `read` | `all` | Returns full card metadata + recent `work_todo_notes` for one card in `caller.workspaceId`. |
| `todo_create` | `write` | `all` | Creates a card in `caller.workspaceId` (default `status: "backlog"`, optional `"review" | "done"`), `assigneeKind: "human" | "unassigned" | "agent"` (defaults to `"unassigned"`), stamps `createdByKind: "agent"`, `createdByAgentId: caller.agentProfileId`, `sourceChannelId: caller.channelId`, `sourceThreadId: caller.threadId`. Never auto-starts; starting requires an explicit `todo_start` call. |
| `todo_start` | `write` | `lead` | Explicitly starts a non-running Agent-assigned card (`assigneeKind === "agent"` and valid `agentProfileId`) in `caller.workspaceId` via `todos.start`, clamping the execution thread's `permissionPolicyCeiling <= caller.permissionPolicy` and enforcing the max-4 concurrent running agent task cap. |
| `todo_add_note` | `write` | `all` | Appends a note to a card in `caller.workspaceId`, stamping `authorKind: "agent"`, `authorAgentId: caller.agentProfileId`. |
| `todo_update_status` | `write` | `all` | Transitions status to `"backlog" | "review" | "done"` (and `"running"` ONLY on `human` / `unassigned` cards; starting an `agent` card uses `todo_start`). Both Humans and Agents may move cards to `"done"`. Rejects overriding an actively running Agent turn; `delete` remains human-only. |

---

## 6. Architecture Part 3 — Full Workbench Agent Tool Suite (Phased Waves)

Every tool below registers through `ctx.agentTools.register(...)` from its owning plugin—zero core coupling.

### Wave 1 — Core Seam + P0 Suite (Ship Together)

#### 1. `ctx.agentTools` Seam & `heph-collab` Dynamic Bridge
- Packages touched: `packages/plugin-sdk`, `packages/kernel`, `packages/daemon` (permission allowlist), `plugins/channel-bus`.
- Delivers `collab.listTools`, dynamic `collab-bridge.ts`, server-side caller derivation, `readonly` guard, `confirm` → `GateService` (`Needs you`) suspension, `AbortSignal` propagation, 30KB UTF-8 truncation, and audit logging.

#### 2. `plugins/todos` — Human ↔ Agent Shared Kanban (Section 5 above)
- SQLite v8 migration, `@heph/protocol` updates, `todos` host (without `Auto-run`) + UI + 6 Agent tools (including `todo_start`) + chat-to-task entry.

#### 3. `plugins/git-diff` — Daemon-Persisted Review Annotations + Agent Tools
- **Prerequisite refactor**: Today `plugins/git-diff/src/annotations-store.ts` persists line-level diff annotations in browser `sessionStorage`. Migrate persistence to `plugins/git-diff/src/host.ts` via `ctx.storage` (keyed by canonical `realpath(worktreePath)`), exposing RPCs:
  - `diff.annotations.list`, `diff.annotations.add`, `diff.annotations.update`, `diff.annotations.setStatus`, `diff.annotations.remove`, `diff.annotations.clear`
  - Client `annotations-store.ts` hydrates from & writes through RPC (preserving instant optimistic UI and surviving window reloads!).
- **Agent Tools**:
  - `diff_list_annotations` (`read`, `all`): lists `open` / `sent` / `resolved` annotations for `caller.worktreePath ?? workspaceRoot` (defaults to unresolved `open` + `sent`). Returns file path, side, line range, code excerpt, human comment, and status.
  - `diff_resolve_annotation` (`write`, `all`): attaches an Agent `resolutionNote` and transitions an annotation to `resolved` (with `resolvedByAgentId`).
- **Explicitly excluded**: `worktree.discard`, `worktree.push`, `worktree.merge` remain human-only (not registered as Agent tools).

#### 4. `plugins/channel-bus` — Workspace Cross-Thread Read-Only Context
- **Agent Tools** (registered via `ctx.agentTools` or built into `channel-bus` Lead toolset):
  - `workspace_list_threads` (`read`, `lead`): lists recent non-archived channels/threads in `caller.workspaceId` (`limit` default 20, max 50) with title, updatedAt, messageCount, leadAgentName, and last message preview.
  - `workspace_search_messages` (`read`, `lead`): full-text/LIKE search across messages strictly within `caller.workspaceId`, returning threadId, channelId, authorLabel, timestamp, and bounded snippet (framed as untrusted historical context).
  - `thread_read` remains as-is for reading a specific thread, extended to allow Lead agents to read any non-deleted thread inside `caller.workspaceId` (while keeping `subagent` strictly scoped to self/ancestors/owned children).

---

### Wave 2 — P1 High-Leverage Workbench Tools

#### 5. `plugins/terminal` — Read-Only Auxiliary Terminal Inspection
- **Host addition**: Add `readScrollback(ptyId, opts?: { maxLines?: number; stripAnsi?: boolean })` to `PtyHost` (reading from the existing 64KB `entry.ring` buffer + tracking `exitCode?: number` on `term.onExit`).
- **Workspace scoping**: Record `workspaceId` on `pty.open` (or derive by verifying `pty.cwd` is inside the caller's workspace root / active worktrees) so an Agent can only read terminals belonging to its own workspace.
- **Agent Tools**:
  - `terminal_list` (`read`, `all`): lists active/recently-exited auxiliary PTYs in `caller.workspaceId` (`ptyId`, `cwd`, `threadId`, `exited`, `exitCode`).
  - `terminal_read` (`read`, `all`): returns the last `maxLines` (default 120, max 400, ANSI-stripped by default, capped at 16KB) of a workspace-scoped PTY.
- **Explicitly excluded**: Writing stdin to or closing user PTYs is NOT exposed.

#### 6. `plugins/automations` — Policy-Gated Scheduled Automations
- **Agent Tools**:
  - `automation_list` (`read`, `lead`): lists automations in `caller.workspaceId` (omitting sensitive raw shell precheck commands or truncating safely, showing name, schedule, enabled, lastStatus, nextRunAt).
  - `automation_create` (`confirm`, `lead`): creates a new automation in `caller.workspaceId`. Under `ask` / `accept_edits`, suspends on `Needs you` human approval showing name, schedule (cron/interval + next fire preview), target agent, isolation mode, prompt, and `precheckCommand`; under `full_access`, executes directly with audit log.
  - `automation_toggle` (`confirm`, `lead`): enables/disables an existing automation in `caller.workspaceId` (gated under `ask` / `accept_edits`; direct under `full_access`).
  - `automation_run_now` (`confirm`, `lead`): triggers immediate execution of an automation (gated under `ask` / `accept_edits`; direct under `full_access`).

#### 7. External `web-preview` (`heph-plugins` + Electron Desktop Bridge) — Consented Live Browser Control
Because `web-preview` runs in the Electron renderer (`DesktopBrowserService`), Agent control uses a **daemon-mediated reverse RPC bridge** with strict per-tab user consent:

- **Consent & Cross-Origin Model (modeled on Codeg's browser sharing)** *(architectural call)*:
  - Every `web-preview` tab defaults to **Private (unshared)**.
  - Toolbar adds a compact **`Share with agents`** toggle on the tab:
    - **Off**: tab is invisible to `browser_*` tools (no URL path, title, or DOM exposed).
    - **Shared (Read-only)**: Agent may call `browser_snapshot`, `browser_console_messages`, `browser_screenshot`.
    - **Shared + Allow actions** (sub-toggle in the Shared popover): Agent may also call `browser_navigate` (same-origin only), `browser_click`, `browser_type`, `browser_press_key`.
  - **Strict origin boundary**: Because `apps/desktop/src/browser-service.ts` mounts views with persistent cookie partitions (`persist:heph-browser-<hash>`), navigating a shared tab to a **different origin resets BOTH `Share` and `Allow actions` back to Private**, and `browser_navigate` refuses cross-origin targets (`code: "browser_cross_origin_blocked"`) so an Agent cannot pivot into another logged-in site's cookies.
  - **Workspace & multi-window scoping**: Each connected desktop window registers its tabs with `{ windowId, tabId, workspaceId }` (scoped to the workspace active in that window). `browser_list_tabs` and all `browser_*` actions strictly filter to `caller.workspaceId` and route by composite `tabId`.
  - **Desktop manifest permission**: Add a dedicated `"desktop.browser.control"` permission to `HephPluginPermissionSchema` guarding programmatic `snapshot`, `consoleMessages`, `screenshot`, `click`, `type`, and `pressKey` on `DesktopBrowserView` (keeping `"desktop.browser"` and `"desktop.browser.inspect"` backward-clean).
- **Daemon ↔ Desktop Relay**:
  - Daemon exposes an authenticated WS/RPC relay seam (`ctx.clientBridge` or a small `web-preview` Host companion plugin in `heph-plugins/plugins/web-preview` registering a WS endpoint `/api/plugins/web-preview/bridge` via existing `ctx.http.register({ kind: "ws" })`—**zero new daemon core coupling needed!**).
  - Electron `web-preview` client connects to its own plugin's WS bridge when mounted, announces active tabs + share states, and fulfills relayed browser tool calls using `DesktopBrowserView` / `WebContentsView`.
  - If no desktop client is attached (e.g., pure web/headless mode), tools return structured `{ ok: false, code: "browser_unavailable" }`. If a tab isn't shared or lacks actions, tools return `{ ok: false, code: "browser_grant_required" | "browser_control_required" }` with clear instructions not to retry.
- **Agent Tools** (registered by `web-preview` host companion via `ctx.agentTools`):
  - `browser_list_tabs` (`read`, `all`)
  - `browser_snapshot` (`read`, `all`): compact accessibility/DOM tree with generation token + element refs (capped at 20KB).
  - `browser_console_messages` (`read`, `all`): last 100 console/error/failed-load entries.
  - `browser_screenshot` (`read`, `all`): captures viewport PNG, saves/attaches as a thread artifact via `ctx.artifacts.attach(...)`, and returns the artifact ref + dimensions (never inline huge base64!).
  - `browser_navigate` / `browser_click` / `browser_type` / `browser_press_key` (`write`, `all`, gated by tab's `Allow actions` state + generation token check; `browser_eval` is intentionally NOT exposed in v1).

---

### Wave 3 — P2 Ecosystem & Read-Only Context Tools

#### 8. External `heph.github` (`heph-plugins/plugins/github`)
- Reuses existing `gh.ts` runner against `caller.worktreePath ?? workspaceRoot`:
  - `github_overview` (`read`, `all`): open PRs, issues, and CI status summary.
  - `github_pr_detail` (`read`, `all`): PR description, review comments, diff stats, check status.
  - `github_issue_detail` (`read`, `all`): issue body, labels, comments.
  - `github_failed_checks` (`read`, `all`): bounded logs of failing CI checks on a PR.
  - `github_create_pr` (`confirm`, `lead`): creates a PR (defaults to `draft: true`); gated by `Needs you` under `ask` / `accept_edits` (showing base/head branch, title, body, and draft flag), direct under `full_access`.
  - `github_comment` (`confirm`, `lead`): posts a comment on an issue or PR; gated by `Needs you` under `ask` / `accept_edits`, direct under `full_access`.

#### 9. `plugins/skills` — Consistent Cross-CLI Skill Discovery
- `skills_list` (`read`, `all`): lists installed global & workspace skills (`name`, `description`, `scope`).
- `skills_read` (`read`, `all`): reads a specific skill's `SKILL.md` by registered skill name (never arbitrary filesystem paths—resolves strictly from the scanned skill registry to prevent path traversal).

#### 10. `plugins/usage` — Cost & Activity Awareness
- `usage_summary` (`read`, `lead`): returns read-only token & estimated cost summary for `caller.workspaceId` (`range: "7d" | "30d" | "90d" | "all"`).

---

## 7. Security, Audit, and Performance Guardrails

1. **Zero identity spoofing**: `AgentToolCallerContext` is populated exclusively from daemon session state; tool schemas never accept caller-supplied `agentProfileId` or cross-workspace `workspaceId` overrides.
2. **Clamped 4-tier permission enforcement**: Effective `permissionPolicy` (`readonly` < `ask` < `accept_edits` < `full_access`) is computed centrally in `channel-bus` across agent profile, thread ceiling, and delegated task policy. `readonly` sees only `read` tools; `ask` gates `write` (with `Approve for session`) and `confirm`; `accept_edits` allows `write` and gates `confirm`; `full_access` allows all three tiers with full audit logging. Any Agent-initiated task launch (`todo_start`) clamps the child thread's ceiling to `<= caller.permissionPolicy`.
3. **Human-only gate resolution**: `confirm` tools create standard `DecisionGate` rows resolved exclusively via human-authenticated `gate.resolve` RPC; no Agent tool can inspect another user's token or resolve gates.
4. **Stop cancellation propagation**: Clicking `Stop` on a thread aborts `caller.signal`, cancels any pending `confirm` gate for that turn, and interrupts long-running plugin tool handlers cleanly.
5. **Payload caps & CJK safety**: Every tool response passes through `boundToolResultJson(..., 30_000)`; screenshots always flow through `ctx.artifacts.attach` rather than inline base64 JSON.
6. **Audit trail**: Every plugin tool call logs `{ tool, pluginId, threadId, turnId, agentProfileId, risk, approvedByGateId?, status, durationMs }` and surfaces cleanly in the thread's existing tool-activity stream.

---

## 8. Sequencing & Verification Plan

Because this spans two repositories (`heph-work` and `heph-plugins`) and 10 modules, implementation should execute in **3 clean, shippable waves**, each passing full `pnpm lint`, `pnpm typecheck`, `pnpm check:boundaries`, `pnpm check:ui`, `pnpm build`, `pnpm test`, `pnpm test:e2e`, and visual/live verification:

- **Wave 1 (Foundation + Flagship P0)**:
  1. `ctx.agentTools` SDK/Kernel seam + `heph-collab` dynamic discovery & `confirm` gate pipeline.
  2. `heph.todos` Scheme B (SQLite v8, no `Auto-run`, mixed assignees, notes, review/delivery UI, chat-to-task, 6 Kanban Agent tools including `todo_start`).
  3. `heph.git-diff` daemon-persisted annotations + `diff_list_annotations` / `diff_resolve_annotation`.
  4. `channel-bus` read-only `workspace_list_threads` / `workspace_search_messages`.
- **Wave 2 (P1 Workbench Superpowers)**:
  5. `heph.terminal` read-only `terminal_list` / `terminal_read`.
  6. `heph.automations` `automation_list` + gate-approved `automation_create` / `toggle` / `run_now`.
  7. `web-preview` (`heph-plugins` + Electron `DesktopBrowserView` snapshot/console/action APIs + per-tab Share consent UI + WS bridge).
- **Wave 3 (P2 Ecosystem & Read-Only Context)**:
  8. `heph.github` (`heph-plugins`) read + gate-approved PR/comment tools.
  9. `heph.skills` `skills_list` / `skills_read` + `heph.usage` `usage_summary`.

---

## 9. Explicitly Left to the Builder

- Exact file splitting inside `plugins/todos/src/` and `plugins/channel-bus/src/`.
- Visual styling tokens for the `Mine / Agents / Unassigned` filter pills, assignee badges, and card notes timeline (must follow Heph Work's 90% monochrome + `0.5px` hairline + 18-color Morandi tokens, `Inter` + `JetBrains Mono`, and `en` / `zh-CN` bilingual strings).
- Exact Electron IPC channel names for `web-preview`'s snapshot/console/action methods on `DesktopBrowserView`.
- Unit, integration, and Playwright E2E test file layout (must cover role scoping, 4-tier permission matrix & `Approve for session`, `todo_start` ceiling clamping, gate approval/rejection/Stop cancellation, human vs. agent Kanban drag/start/done behavior, and WS bridge unavailability/consent errors).
