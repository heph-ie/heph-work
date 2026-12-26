# Unified Threads, Avatar Stacks & Resizable Sidebar Design

Date: 2026-12-26  
Branch: `feat/screens-and-personas`

## 1. Intent & Why

Remove the redundant separation between a hardcoded `✦ Main` channel row, separate 1v1 DM rows, and a project-level agent list. Each Project supports multiple peer conversations (threads/rooms), where every conversation is represented directly by its participating **1 or N agents** (overlapping Avatar Stack) + title, `Fork` branches nest cleanly beneath their parent conversation (aligned with `dsh-synapse` DAG semantics), and `+` directly opens a lightweight Add Agent flow without detouring through the right-side Team panel.

## 2. Core Decisions (User-Approved Direction)

1. **Unified Conversation Model (Zero DB Rewrite)**
   - Every non-archived `Channel` under a `Workspace` renders as a top-level conversation row (removing the special `✦ Main` icon/privilege and separate DM block).
   - `channel.memberAgentIds.length === 1` displays a single avatar; `>= 2` displays an overlapping horizontal Avatar Stack (Lead first with subtle Morandi violet accent).
   - `Fork` threads (`relationshipToParent === "fork"`) render indented directly beneath their parent conversation (`↳ Fork · ...`) as first-class visible branches.
   - Delegated subagents (`relationshipToParent === "subagent"`) remain hidden from the sidebar (`side` mechanism -> inline card + `SubagentDrawer`).
   - Creating a new conversation via the Project row's `+` button opens a unified **New Conversation** modal: select **1 or more agents** (first selected defaults to Lead, toggleable) + optional title + optional isolated Git worktree — unifying former `Task` and `DM` creation into one flow.

2. **Resizable Left Sidebar (Adaptive Width)**
   - Drag handle on the right edge of the Sidebar (`col-resize`, `rAF` DOM-direct resize with zero React re-renders during drag, single `localStorage` commit on `mouseup`, double-click resets to default `260px`).
   - Bounds: **min `200px`**, **default `260px`**, **max `420px`** (matching the right Inspector's resizable behavior).
   - **Adaptive Conversation Row**:
     - **Default / Wide (`>= 236px`)**: Displays the conversation title alongside its normal overlapping **Avatar Stack** (up to 3–4 compact `20px` circles + `+N` overflow) + hover `···` menu.
     - **Compact (`< 236px`, near min `200px`)**: Gracefully collapses the row's avatar stack into a crisp **`···`** trigger; clicking opens the unified lightweight popover where the user can see/select agents (switch Lead / inspect / open DM), **Add agent**, Rename, or Delete — zero truncation gore or overlap.

3. **Direct `+` Add Agent Popover (Header + Sidebar)**
   - The active conversation's top header features the full-size `26px` overlapping **Avatar Stack + circular `+`** button (replacing the separate `Lead [name ▾]` dropdown).
   - Clicking **`+`** opens a lightweight **Quick Add Agent** popover directly in place:
     1. One-click add any other active agent from the current project not yet in this conversation;
     2. Pull from the global agent template library;
     3. `+ New agent` quick inline creation (name + provider + optional permission policy) that creates the agent and immediately adds it to the current conversation (`channel.addMember`).
   - Clicking any avatar in the header stack opens a compact member popover: `Set as Lead`, `Change access policy`, `Edit in Team panel`, or `Remove from conversation` (disabled if only 1 member or Lead without reassigning).

## 3. Approaches Considered

- **Approach A (Chosen)**: Unify `Channel` rows as peer conversations with adaptive Avatar Stacks, resizable left sidebar (`200–420px`, default `260px`, `< 236px` collapses to `···`), nested `Fork` rows, and direct `+` Add Agent popover in the header + sidebar menu. Zero schema rewrite; preserves `dsh-synapse` DAG & `Channel.leadAgentId NOT NULL` red line.
- **Approach B (Rejected)**: Replace `✦ Main` with a single project-level `[avatars][+]` row. Rejected because it breaks multi-thread projects and creates click-target ambiguity between opening the group thread vs opening a 1v1 DM.

## 4. Non-Goals & Guardrails

- Keep `Channel.leadAgentId NOT NULL` and `memberAgentIds.length >= 1` invariants intact (every conversation always has a Lead; removing a Lead requires reassigning first or auto-reassignment).
- Add `channel.removeMember` / `channel.rename` / `channel.delete` RPCs only if missing on daemon/store; keep single-transaction SQLite event sourcing intact.
- Preserve all 7 `AGENTS.md` red lines (strict `@core/dsh-compat` isolation, multi-writer worktree isolation, monochrome × 18-color Morandi, `zh-CN`/`en` bilingual, CJK IME guard).
