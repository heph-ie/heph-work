# Chat Stream & Floating Composer Redesign

**Date:** 2026-12-28
**Scope:** `plugins/workbench-ui` (presentation layer only — zero protocol, store, or daemon schema breaks; preserves top-header `ConversationTeamStack` Lead/Agent switching and per-turn Assistant Identity headers).

---

## 1. Intent & Why

Heph Work's current chat transcript (`TurnStream.tsx`) and composer (`ChatComposer.tsx`) suffer from five concrete sources of visual noise:

1. **Fragmented turn anatomy & bottom-to-top teleporting:** A single agent turn stacks up to 7 uncoordinated sections (`AgentAvatar` header with permanent Copy/Token/Status pills → `ThinkingBlock` → `ToolTraceRow` → `ResultCards` → prose → `ArtifactDiffChips` → `ThinkingState` at the very bottom). While streaming, `ThinkingState` duplicates tool activity at the bottom (and hardcodes a `Globe` icon for all local tools); on completion it vanishes from the bottom and reappears at the top as `ThinkingBlock`.
2. **Non-chronological rendering:** All thinking deltas and tool calls are flattened and dumped above the entire prose reply, breaking true execution chronology (`think → read → explain → edit → summarize`).
3. **Header & action clutter:** Every assistant message renders a permanent top-right Copy icon button plus completed status/token pills right beside the agent identity header.
4. **Inconsistent notice/delegation/approval surfaces:** `SystemMessageRow`, `HandoffStrip`, `DelegatedTaskRows`, and `ChildWorktreeCards` mix incompatible radii (`full`, `8px`, `10px`, `12px`) and fills; `PendingApprovalDock` stacks a second `shadow-composer` directly on top of `ChatComposer`.
5. **Form-like composer & width mismatch:** `ChatComposer` jams up to 6 controls into one row (`+`, AccessLevel select, Model select, Thought select, Mode select, Send), bolts a heavy 36px `bg-tray` worktree bar inside the bottom edge, and hardcodes `max-w-[820px]` while `TurnStream` supports user-resized `streamWidth`.

---

## 2. Locked Product Decisions

- **Preserve Assistant Identity headers:** Every assistant turn keeps its `AgentAvatar` + agent display name (and subtle `Lead` / `Subagent` / `Read-only` role label when relevant).
- **Preserve Top-Header Agent Switching:** Switching the active thread agent / Lead stays in `ConversationTeamStack` inside `SheetHeader` (backed by existing `thread.switchAgent` + `buildProviderSwitchHandoff`). Do **not** add an agent switcher to the Composer.
- **Floating Elevated Composer Card:** Adopt AffectUI's calm single-surface floating card feel implemented natively on Heph Work's `@heph/ui` tokens (90% pure monochrome + `0.5px` hairline + 18 Morandi semantic tokens + `Inter` / `JetBrains Mono`; no external AffectUI inline-style copy-paste).
- **Design Discipline:** Sentence-case labels, CJK IME composition guards on all inputs, explicit CSS transition properties (`prefers-reduced-motion` respected), light/dark parity, `zh-CN` + `en` bilingual parity.

---

## 3. Detailed Design

### 3.1 Chronological Turn Segments & Unified `WorkLog`

- **Pure Segment Projector (`plugins/workbench-ui/src/lib/turn-segments.ts`):**
  - Orders `TurnEvent[]` by `sequence` and partitions each turn into chronological segments:
    - `activity`: contiguous `thinking` / `tool_call` / `tool_result` events (with consecutive read-only explore calls like file reads/greps/globs coalesced into compact sub-groups such as `Read 3 files` while retaining individual expandable items).
    - `prose`: contiguous `text_delta` chunks (or settled `message.body` for turns without streamed text deltas).
    - `error`: turn error events.
  - Maps tool names accurately to semantic icon kinds (`file`, `terminal`, `search`, `edit`, `web`, `mcp`, `tool`) — eliminating the hardcoded `Globe` icon on local commands/files.
  - Extracts any viewed image artifacts/results from collapsed tool groups so they remain visible as a quiet compact thumbnail strip directly below the collapsed `WorkLog` row.
- **Unified `WorkLog` Component (`plugins/workbench-ui/src/components/WorkLog.tsx`):**
  - Replaces separate `ThinkingBlock`, `ToolTraceRow`, and bottom-anchored `ThinkingState` inside turns.
  - **Live frontier state:** Renders at the active chronological position (never teleported to the bottom below prose/errors). Shows the 3×3 Morandi teal pixel matrix + shimmer status + live `tabular-nums` elapsed seconds + accurate tool-kind icon for the active step.
  - **Settled state (in-place auto-fold):** When the turn settles, the row morphs in-place into a single borderless quiet trigger (`Worked 14s · 4 steps ▸` or `Thought 4s ▸`) with zero layout jump. If the user manually opened thinking/tools while running, that disclosure stays open on settlement.
  - **Expanded state:** Clean left hairline rail (`border-l border-hairline pl-3 ml-1.5`) with uniform `12.5px` muted rows, expandable individual tool inputs/outputs, inline `ApprovalChip`, and muted Morandi rose tint (`text-status-fail-fg`) on failed tool calls (reserving red alert boxes strictly for fatal turn errors).

### 3.2 Message Identity, Actions & Human Bubbles

- **Assistant Turn Header:** Keeps `AgentAvatar (md)` + `14px font-semibold` agent name + muted role label (only when meaningful: `Lead` in multi-agent channels, `Subagent`, or `Read-only`). Removes top-right Copy button, `TokenUsageChip`, and redundant completed `StatusBadge` from the header.
- **Quiet Footer Action Row (below prose):**
  - Left-aligned flush with prose (`-ml-1.5 mt-1 flex items-center gap-1.5 text-[11.5px] text-ink-muted`).
  - Contains: icon-only `Copy` (`Copy` → `Check`), failed-turn `Retry` action (kept clear and reachable), formatted timestamp, and a compact `Coins` token-usage trigger/tooltip (shows input/output tokens cleanly on hover/focus instead of a permanent badge).
  - **Visibility:** Permanently visible on the **latest** assistant turn in the stream; subtle `opacity-0 group-hover/turn:opacity-100 focus-within:opacity-100` on older turns.
- **Human Message Bubbles:**
  - Right-aligned `max-w-[78%] rounded-[14px] bg-bubble px-[15px] py-[10px]`.
  - Auto-fold long human prompts (`> 176px` / `max-h-44`) with a soft bottom alpha mask and `"Show more"` / `"Show less"` toggle.
  - Hover/focus reveals a subtle `Copy` icon + clock timestamp below-right (never permanent chrome).

### 3.3 Unified Notices, Delegation & Tucked Approval Tray

- **Single-Line Hairline Dividers:** `SystemMessageRow`, `HandoffStrip` (fixing `from → to` display), and agent-switch notices converge onto a single quiet divider grammar (`text-[12px] text-ink-muted` with subtle hairline rules or compact disclosure toggle for expandable handoff bundles).
- **Consistent Delegation & Worktree Cards:** `DelegatedTaskRows` and `ChildWorktreeCards` unify on `rounded-[10px] bg-surface shadow-hairline` with crisp `12.5px` density and consistent status dots.
- **Tucked Tray Dock (`PendingApprovalDock` + Running Subagents):**
  - Syncs max-width with `streamWidth` (matching `TurnStream` and `ChatComposer`).
  - Renders as a calm `bg-tray` hairline tray (`rounded-t-[14px] border border-b-0 border-hairline`) visually tucked `-mb-3 pb-4` directly behind the Composer's elevated `rounded-[16px]` top edge — eliminating double `shadow-composer` stacking.
  - Routine permission approvals adopt a compact layout with keyboard hint badges while preserving full command/diff inspection and `Allow once` / `Allow always` / `Deny` actions.

### 3.4 Floating Elevated Card Composer & External Context Strip

- **Floating Card (`ChatComposer.tsx`):**
  - Width tracks `streamWidth` dynamically (same `maxWidth` helper as `TurnStream`, removing hardcoded `max-w-[820px]`).
  - Single elevated surface (`rounded-[16px] bg-surface shadow-composer`, subtle focus outline transition on `--border-strong` / `--focus-ring`, subtle dark-mode inner top highlight).
  - Removes the heavy 36px `bg-tray border-t` worktree bar bolted inside the composer.
- **Decluttered Bottom Toolbar inside the Card:**
  - **Left:** `+` attach button, subtle `AccessLevel` permission selector (compact ghost chip), and plugin `composerAction` slots.
  - **Right:**
    - Single **Model & Options Popover (`ComposerOptionsPopover.tsx`)** replacing the 3 separate `modelSelect` + `thoughtLevelSelect` + `modeSelect` dropdowns! The trigger shows a clean compact summary (e.g. `Claude Sonnet 4 · High` or current model/mode) and opens a structured floating popover with dedicated sections for **Model**, **Thinking effort**, and **Agent mode** (omitting sections unavailable for the active agent).
    - Primary action button (`32×32`, `rounded-full`): `ArrowUp` Send when ready; when the active thread has a running turn and the composer draft is empty, transforms into a crisp **Stop (`Square`)** button wired to `channels.stopTurn` so users can stop without reaching to the top bar; typing while running restores Send (queue/steer).
- **External `ContextStrip` below the Card:**
  - Lightweight bare strip (`px-2 pt-1.5 text-[12px] text-ink-muted`) beneath the floating card displaying the clickable worktree/branch Diff target (or `draftFooterSlot` in Start Page draft mode), keeping the composer card pure and airy.

---

## 4. Verification Plan

- Unit tests: `turn-segments.test.ts`, `ComposerOptionsPopover` tests, updated `workbench-ui.test.tsx` & `discover-and-commands.test.tsx`.
- Full repository checks: `pnpm lint`, `pnpm typecheck`, `pnpm check:boundaries`, `pnpm check:ui`, `pnpm test`, `pnpm build`, `pnpm test:e2e`.
- Live visual screenshot verification (light + dark themes, active streaming + completed turns + expanded WorkLog + floating Composer + ContextStrip + Options Popover) and `/Applications/Heph Work.app` repackaging & reinstall.
