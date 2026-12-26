# Draft-First Start Page & Settings Role Library Implementation Plan

> **For agentic workers:** Executed via parallel `@Codex CLI` workers with strictly disjoint file ownership across 3 waves, followed by independent code review and full verification.

**Goal:** Replace modal-first thread/project creation with a draft-first, single-default-agent **Start Page** (clean monochrome × T3code extreme minimalism) and relocate the global role library into `Settings → Role Library`.

**Architecture:**
- Add `{ kind: "start"; workspaceId?: string }` and `{ kind: "settings-roles" }` routes and `defaultAgentPresetId` preference.
- Extend `ChatComposer` with an optional draft-submission mode (local staged `File` attachments + footer worktree toggle + custom lead/team selector) and mount it inside a centered, minimal `StartPageView` that lazily creates `AgentProfile`(s), `Channel`, `Thread`, optional `Worktree`, uploads staged files, and dispatches `message.send` only on first submit.
- Simplify `CreateProjectModal` to 1-step folder picking, simplify `OnboardingView` to folder + single default CLI, move global `AgentTemplate` CRUD into `SettingsRolesView` under `Settings → Agents`, remove top-level `Agents` from the main sidebar, and delete obsolete `CreateThreadModal.tsx`.

**Tech Stack:** React 19, TypeScript strict (`NodeNext`), Tailwind CSS v4, Vitest, Biome.

**Spec:** `docs/superpowers/specs/2026-12-26-start-page-and-settings-roles-design.md`

## Global Constraints
- Strictly follow `AGENTS.md` red lines (zero `@core/dsh-compat` imports, `Channel.leadAgentId NOT NULL`, CJK IME Enter guards on every text input, monochrome × 18-color Morandi tokens, bilingual `zh-CN` / `en` only).
- NEVER touch `/Users/terenceliu/.heph-work`, legacy `:3090`, or merge/push `main`.
- Biome: 2-space indent, no semicolons, 80-char width; TypeScript `strict`, `noUnusedLocals`, `noUnusedParameters`.

## Review Focus
1. Navigating to Start Page and leaving without sending creates ZERO DB rows (no ghost channels/threads/agents).
2. Retrying after a partial failure during first-send materialization reuses already-created agent/channel/thread without duplicates and preserves typed draft + staged files.
3. Non-Git folder with Worktree toggle enabled degrades gracefully to shared checkout without losing the message.
4. Staged image/file attachments on Start Page upload only after `thread.create` succeeds, and revoke `objectURL` cleanly on removal/unmount.
5. Choosing a default CLI in `Settings → ACP Agents` propagates immediately to Start Page default selection across existing and newly imported projects.

---

## Wave 1: Shared Foundation (Routes, Preferences, Helpers, i18n)
- `plugins/workbench-ui/src/routes.ts`: add `{ kind: "start"; workspaceId?: string }` and `{ kind: "settings-roles" }`.
- `plugins/workbench-ui/src/lib/preferences.ts`: add `defaultAgentPresetId: string` (default `""`).
- `plugins/workbench-ui/src/lib/project-helpers.ts`: update `resolveActiveWorkspaceId` for `kind === "start"`, add `DEFAULT_PRESET_PRIORITY`, `resolveDefaultPresetId`, and `deriveConversationTitle`.
- `plugins/workbench-ui/src/i18n/en.ts` & `zh-CN.ts`: add bilingual strings for Start Page, default CLI badge/toggle, Settings Role Library, and Worktree toggle.

## Wave 2: 3 Parallel `@Codex CLI` Workers (100% Disjoint Files)
- **Worker 2A (Start Page + Draft Composer)**:
  - `plugins/workbench-ui/src/components/ChatComposer.tsx`
  - `plugins/workbench-ui/src/views/StartPageView.tsx` (new)
- **Worker 2B (Settings Default CLI + Role Library)**:
  - `plugins/workbench-ui/src/views/SettingsAcpAgentsView.tsx`
  - `plugins/workbench-ui/src/views/SettingsRolesView.tsx` (new)
- **Worker 2C (One-Step New Project + Simplified Onboarding)**:
  - `plugins/workbench-ui/src/components/CreateProjectModal.tsx`
  - `plugins/workbench-ui/src/views/OnboardingView.tsx`

## Wave 3: Shell Wiring, Cleanup & Test Reconciliation (`@Codex CLI`)
- `plugins/workbench-ui/src/components/Sidebar.tsx`: add `nav-new-conversation`, remove top-level `nav-agents`, add `nav-settings-roles` under `Settings → Agents`, route project `+` directly to `{ kind: "start", workspaceId }`.
- `plugins/workbench-ui/src/views/WorkbenchShell.tsx`: mount `StartPageView` for `{ kind: "start" }`, mount `SettingsRolesView` for `{ kind: "settings-roles" }` and legacy `{ kind: "agents" }`, land workspaces with 0 conversations on `{ kind: "start", workspaceId }`, remove `CreateThreadModal`.
- Delete `plugins/workbench-ui/src/components/CreateThreadModal.tsx` and unused `plugins/workbench-ui/src/views/AgentsRosterView.tsx` (if fully replaced by `SettingsRolesView.tsx`).
- Update & add comprehensive tests in `plugins/workbench-ui/src/workbench-ui.test.tsx`.

## Wave 4: Independent Review, Verification, Commit & Preview Restart
- Review diffs across all waves against the 5 Review Focus items.
- Run `pnpm exec biome check plugins/workbench-ui/src/`, `pnpm --filter @core/workbench-ui typecheck`, `pnpm check:boundaries`, `pnpm --filter @core/workbench-ui build`, `pnpm exec vitest run plugins/workbench-ui/src/workbench-ui.test.tsx`.
- Commit cleanly on `feat/screens-and-personas` and restart `:8787`.
