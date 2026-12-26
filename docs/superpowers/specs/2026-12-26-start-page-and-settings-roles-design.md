# Draft-First Start Page & Settings Role Library Design

> **Status**: Draft awaiting user approval  
> **Date**: 2026-12-26  
> **Branch**: `feat/screens-and-personas`

---

## 1. Intent & Why

Creating a new conversation or importing a project currently forces users through modal forms (`CreateThreadModal`, `CreateProjectModal`, and multi-persona `OnboardingView`) to name a thread and assemble a team of agents before they can type a single prompt. Most of the time, users just want to open a folder or start a task immediately with one default agent and invite teammates only when needed.

At the same time, agent configuration is split across three surfaces: a top-level `Agents` page in the main sidebar, `Settings → ACP Agents`, and the per-conversation `+` team popover. Consolidating global role templates into `Settings` beside `ACP Agents` simplifies the main sidebar and unifies all configuration ("underlying engines" + "reusable personas") in one place.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Draft-first Start Page** (`{ kind: "start"; workspaceId?: string }`): clicking `+ New conversation` (global or per-project) lands directly on a centered, zero-modal start canvas styled with **clean monochrome hairline** craft and **T3code-level extreme minimalism**.
- **Single default agent out of the box**: every Start Page auto-selects one default Lead agent (from the user's preferred default CLI in `Settings → ACP Agents`, or the project's existing lead / first probed available CLI). Users can switch agents, pick a global role template, add teammates (`+`), or toggle Git Worktree isolation inline before sending.
- **Lazy persistence on first send**: no empty "ghost" channels or threads are created until the user actually sends their first message.
- **One-step New Project**: importing/creating a project asks only for a folder path (and editable project name), then lands directly on that project's Start Page.
- **Settings Role Library (`settings-roles`)**: move the global role template library into `Settings → Agents → Role Library` (right next to `ACP Agents`), remove the low-frequency top-level `Agents` entry from the main sidebar, and leave the core `agent_templates` store ready for future domain persona-pack plugins.

### Non-Goals
- No SQLite schema or daemon RPC breaking changes (`Channel.leadAgentId NOT NULL` remains strictly enforced because persistence happens on first send with a concrete Lead agent).
- No prompt suggestion chips, starter templates, or promotional tips below the Start Page composer.
- No separate scratch/virtual filesystem outside real user project folders.

### Anti-Goals
- Creating empty DB rows when a user opens the Start Page and navigates away without sending.
- Duplicating `ChatComposer` into a separate stripped-down textarea (the Start Page must retain full attachment upload/drop, `@file`, `/slash`, permission selector, model/thought selector, and CJK IME guard).

---

## 3. Approaches Considered

| Approach | Summary | Trade-off | Verdict |
| :--- | :--- | :--- | :--- |
| **A (Selected)** | Draft-first Start Page (single default agent, lazy persist on send) + 1-step New Project + move Global Role Library into `Settings → Role Library` and remove top-level `Agents` nav | Requires updating `Sidebar`, `CreateProjectModal`, `OnboardingView`, and existing tests that navigated via `nav-agents` | **Chosen** — eliminates upfront modal friction and keeps the main sidebar strictly focused on active work (`Needs you`, `Tasks`, `Projects`) |
| **B** | Same draft-first Start Page + 1-step New Project, but keep top-level `Agents` in main sidebar | Keeps 1-click access to prompt editing at the cost of splitting agent settings across main nav and `Settings` | Rejected — global role templates are configuration, not daily workspace navigation |

---

## 4. Visual Layout (Monochrome Hairline × T3code Minimalism)

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ Sidebar (260px)     │ Quiet 46px SheetHeader (no clutter)               │
│                     │                                                   │
│ [+ New conversation]│                                                   │
│ Needs you           │                  ┌───────────────────┐            │
│ Tasks               │                  │  📁 test  ▾       │            │  ← Project switcher
│                     │                  └───────────────────┘            │
│ Projects       1  + │                                                   │
│ ▾ test              │            What are we working on?                │  ← Crisp headline
│   Main         [☺]  │                                                   │
│                     │  ┌─────────────────────────────────────────────┐  │
│                     │  │ Ask anything, or @mention a teammate...     │  │
│                     │  │                                             │  │  ← Unified Composer
│                     │  │ +  🛡 Ask approval ▾  [Model ▾] [High ▾]    │  │     hairline shadow
│                     │  │                           [☺ claude ▾] [↑]  │  │  ← Single default agent
│                     │  ├─────────────────────────────────────────────┤  │     (switch / + team)
│                     │  │ 📁 test   [⎇ Worktree: Off]   Connected ACP │  │  ← Inline worktree toggle
│                     │  └─────────────────────────────────────────────┘  │
│                     │                                                   │
│                     │            (Pure whitespace — nothing below)      │
└─────────────────────┴───────────────────────────────────────────────────┘
```

- Follows `AGENTS.md` Red Line #6: 90% neutral monochrome skeleton (`bg-canvas` / `bg-surface` / `bg-subtle`), `0.5px` hairlines, `shadow-composer`, `Inter` + `JetBrains Mono`, system Light/Dark, official brand SVG badges, and CJK IME Enter guards.

---

## 5. Detailed Behavior & Architecture

### 5.1 Routes & Navigation
- Add to `MainRoute` ([routes.ts](file:///Users/terenceliu/Downloads/development/codeg/.worktrees/screens-and-personas/plugins/workbench-ui/src/routes.ts)):
  - `{ kind: "start"; workspaceId?: string }`
  - `{ kind: "settings-roles" }`
- Keep `{ kind: "agents" }` accepted only as a compatibility alias that renders/redirects to `settings-roles` (so any external plugin or shortcut never breaks), while removing `nav-agents` from the main sidebar.
- Update `isSettingsRoute` in [project-helpers.ts](file:///Users/terenceliu/Downloads/development/codeg/.worktrees/screens-and-personas/plugins/workbench-ui/src/lib/project-helpers.ts) to include `"settings-roles"`.
- Main Sidebar top section:
  - Compact `+ New conversation` button (`data-testid="nav-new-conversation"`) → navigates to `{ kind: "start", workspaceId: activeWorkspaceId }`.
  - `Needs you` + `Tasks`.
  - `Projects` tree: each project's `+` action navigates directly to `{ kind: "start", workspaceId: ws.id }` (removing `CreateThreadModal.tsx`).

### 5.2 Default Single Agent Resolution
- Add `defaultAgentPresetId: string` (default `""`, meaning auto-select first available probed CLI in order `claude-code`, `codex`, `antigravity`, `opencode`, `pi`) to `DevicePreferences` ([preferences.ts](file:///Users/terenceliu/Downloads/development/codeg/.worktrees/screens-and-personas/plugins/workbench-ui/src/lib/preferences.ts)).
- In [SettingsAcpAgentsView.tsx](file:///Users/terenceliu/Downloads/development/codeg/.worktrees/screens-and-personas/plugins/workbench-ui/src/views/SettingsAcpAgentsView.tsx), allow marking any enabled ACP agent as the default single agent (`设为默认` / `Default`).
- On the Start Page for `workspaceId`:
  1. If the workspace already has active `AgentProfile`s: default to the one matching `defaultAgentPresetId`, otherwise the workspace's lead or first active agent.
  2. If the workspace has no active `AgentProfile`s yet (newly imported project): pre-select a virtual starter agent backed by `defaultAgentPresetId` (or first available probed CLI, fallback `"claude-code"`).
- Clicking the Agent chip on the Start Page opens a compact popover where the user can:
  - Pick a different single Lead agent (existing workspace agent, global role template, or any enabled ACP CLI).
  - Optionally toggle additional teammates (`+` checkboxes) to start a multi-agent conversation directly without leaving the Start Page.

### 5.3 Atomic First-Send Materialization (`StartPageView.tsx`)
When the user submits their first message on the Start Page:
1. Ensure every selected agent exists as a persisted `AgentProfile` in `workspaceId` (create via `agent.create` if it came from a virtual CLI preset or a global `AgentTemplate` clone; write chosen model/thought/access preferences via `writeAgentSessionPrefs`).
2. Derive a concise title from the first message (first non-empty line, markdown stripped, max ~36 chars; fallback to Lead agent name if attachment-only).
3. Create `Channel` (`kind: selectedAgents.length === 1 ? "dm" : "channel"`, `name: derivedTitle`, `leadAgentId`, `memberAgentIds`) and starter `Thread` (`title: derivedTitle`).
4. If the inline `Worktree` toggle is enabled, create a worktree via `worktree.create` (gracefully falling back to shared checkout with a non-blocking notice on non-Git folders).
5. Upload any staged local draft `File` attachments via `POST /api/attachments` against the newly created `thread.id`, send the message via `message.send` (with uploaded attachment artifact IDs and `@mention` IDs), update stores, and `navigate` seamlessly to `{ kind: channel.kind, channelId: channel.id, threadId: thread.id }`.
6. **Failure resilience**: store in-progress created entities in a ref so retrying after a transient failure never creates duplicate agents/channels/threads, and restore the user's draft text/attachments on error.

### 5.4 One-Step New Project & Simplified Onboarding
- **New Project ([CreateProjectModal.tsx](file:///Users/terenceliu/Downloads/development/codeg/.worktrees/screens-and-personas/plugins/workbench-ui/src/components/CreateProjectModal.tsx))**: remove template checkboxes and starter-agent fields. Show only `DirectoryPicker` + auto-filled `Project name` (editable) + `Create`. Submitting calls `workspace.create` and immediately navigates to `{ kind: "start", workspaceId: ws.id }`.
- **Onboarding ([OnboardingView.tsx](file:///Users/terenceliu/Downloads/development/codeg/.worktrees/screens-and-personas/plugins/workbench-ui/src/views/OnboardingView.tsx))**: simplify to choosing the first project folder + confirming the auto-detected default ACP CLI (saves `defaultAgentPresetId` and creates `Workspace`), then lands directly on `{ kind: "start", workspaceId: ws.id }`.

### 5.5 Settings → Role Library (`settings-roles`)
- Add `Role Library` / `角色库` (`data-testid="nav-settings-roles"`) under `Settings → Agents` in [Sidebar.tsx](file:///Users/terenceliu/Downloads/development/codeg/.worktrees/screens-and-personas/plugins/workbench-ui/src/components/Sidebar.tsx), directly between `ACP Agents` and `Permissions`.
- Render a clean `SettingsRolesView` (refactored from global template CRUD in `AgentsRosterView.tsx`) supporting creating, editing, and deleting global `AgentTemplate` personas (name, avatar, system prompt, bound ACP CLI, default permission level, CLI options probe).
- Core `agent_templates` remains in `@heph/store`; future plugins can register read-only/cloneable domain persona packs into this library without duplicating UI or storage.

---

## 6. Calls Made by Designer (for User Confirmation)
- **Auto-title on first send**: use the first line of the first prompt (capped at ~36 chars) as the conversation title so the sidebar row immediately reflects the task instead of generic agent names; users can still rename it anytime (including to `Main` / `main`).
- **Delete `CreateThreadModal.tsx`**: per repository minimalism (Principle #1), remove the obsolete modal instead of keeping dead code.
- **Attachments on Start Page**: stage dropped/pasted `File` blobs locally (with instant `objectURL` image preview) until first send, then upload via `POST /api/attachments` with the newly created `thread.id` right before `message.send` — zero orphan files if a draft is abandoned.

---

## 7. Verification Criteria
- Clicking `+ New conversation` (top button or per-project `+`) opens Start Page with zero DB writes; navigating away leaves no ghost rows.
- Importing a new project takes one step (folder pick) and lands on Start Page with the single default agent ready.
- Sending the first message materializes agent (if needed) + channel + thread (+ optional worktree), dispatches the prompt, and transitions cleanly into the live conversation view.
- `Settings → Role Library` supports full global template CRUD; `Settings → ACP Agents` supports setting the global default CLI; main sidebar no longer shows top-level `Agents`.
- `pnpm lint`, `pnpm typecheck`, `pnpm check:boundaries`, `pnpm build`, and full Vitest suite pass.
