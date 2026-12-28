# Wave 2: Extract `heph.git-diff` Plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Extract Git Diff & Delivery (`worktree.{diff,stage,unstage,discard,commit,push,merge}` RPCs + `DiffDrawer`/`RichDiff`/`ChangedFilesTree` powered by `@pierre/diffs` + `shiki` + `/diff` slash command) into bundled native hybrid plugin `plugins/git-diff` (`heph.git-diff`), removing `@pierre/diffs` (~11.7 MB / 424 Vite chunks, ~78% of built web assets) from `@core/workbench-ui` while preserving `@core/worktree` core isolation invariants (`PathWriteLock`, worktree lifecycle, 5MB/`.gitignore` checkpoints & rollback) and 100% visual/functional parity.

**Architecture:** Move `PathWriteLock` to a shared `ctx.locks` kernel seam (`withWriteLock(path, owner, fn)`) consumed by both `@core/worktree` (core agent writer serialization) and sandboxed `heph.git-diff` (mutating git delivery serialization, guarded by `"locks"` or `"rpc"` permission). `heph.git-diff` registers its `kind: "diff"`, `priority: "builtin"`, `patterns: ["heph://diff/**"]` inspector tab in the unified `ResizableInspector`, which deduplicates rail tabs by `kind` so any `extension`-priority diff plugin seamlessly takes over the `diff` rail slot and falls back to `heph.git-diff` on unmount.

**Tech Stack:** TypeScript (strict, ESM `NodeNext`), pnpm workspace, Cordis, Zod, React 19, Vite, `@pierre/diffs`, Vitest, Playwright, Biome.

**Spec:** `docs/superpowers/specs/2026-12-28-heph-plugin-architecture-v2-design.md`

## Global Constraints

- `pnpm check:boundaries`: 0 violations (`packages/*` never imports `plugins/*` or `apps/*`; `packages/plugin-sdk` never imports `@heph/store` or `@heph/daemon`).
- `pnpm check:ui`: `rawSelect: 0`, `modalBackdrop: 0`.
- `pnpm lint`: Biome 2-space indent, no semicolons, 80-char line width; `pnpm typecheck`: 0 errors.
- CJK IME guard on inline diff comment input (`isComposing || keyCode === 229 || key === "Process"`).
- AGENTS.md Red Line #3 & #5: Worktree isolation, `PathWriteLock` serialization, 5MB/`.gitignore` checkpoints, `worktree.{create,remove,status,revertCheckpoint}` MUST stay in `@core/worktree`.
- No competitor brand mentions in code, comments, or tests.

## Review Focus

1. **Shared write-lock serialization across `@core/worktree` and `heph.git-diff`:** A mutating `worktree.discard` / `worktree.commit` dispatched through `heph.git-diff` MUST serialize on the exact same `PathWriteLock` queue as an active writer turn holding `worktree.acquireWriteLock(path, turnId)`. -> Covered by Task 1 & Task 3 tests.
2. **Core Web UI bundle slimming verification:** After extraction, `plugins/workbench-ui/package.json` has zero `@pierre/diffs` dependency and `plugins/workbench-ui/dist/web/assets/` contains zero `RichDiff` / `highlights` / `shiki` chunks (dropping from ~15 MB / 465 files to ~3.0 MB / ~40 files). -> Covered by Task 4 verification.
3. **`extension > builtin` takeover on `kind: "diff"` in the right rail:** When a third-party `extension` plugin registers `kind: "diff"`, `ResizableInspector`'s right rail shows ONE `diff` icon (no duplicate icons), routes `/diff` & `openTab("diff")` to the extension, and falls back to `heph.git-diff` when the extension is disposed. -> Covered by Task 2 & Task 5 tests.
4. **Headless profile isolation:** `heph-workd --profile headless` mounts `@core/worktree` (`worktree.create`/`remove`/`status`/`revertCheckpoint`) without `heph.git-diff` (`worktree.diff`/`discard`/`commit`/`push`/`merge` unregistered). -> Covered by Task 5 tests.
5. **Packaged macOS `.app` runtime parity:** `apps/desktop/release/Heph Work.app/Contents/Resources/runtime/plugins/git-diff/` contains `heph-plugin.json`, `dist/host.js`, `dist/client.js`, `dist/client.css`, and `dist/assets/` shiki chunks, and Diff renders syntax-highlighted diffs in light & dark mode with zero console errors. -> Covered by Task 6 verification.

---

### Task 1: Expose Shared `ctx.locks` (`PathWriteLock`) Seam in `@heph/plugin-sdk` & `@heph/kernel`

**Files:**
- Modify: `packages/plugin-sdk/src/schema.ts`, `packages/plugin-sdk/schemas/heph-plugin.v1.schema.json` (add `"locks"` permission)
- Modify: `packages/plugin-sdk/src/host.ts` (add `locks: { withWriteLock<T>(targetPath: string, ownerId: string, fn: () => Promise<T> | T): Promise<T> }` on `HephHostContext`)
- Create: `packages/kernel/src/write-lock.ts` (move pure 53-line `PathWriteLock` from `plugins/worktree/src/write-lock.ts`)
- Modify: `packages/kernel/src/seams.ts`, `packages/kernel/src/context.ts`, `packages/kernel/src/index.ts`, `packages/kernel/src/kernel.test.ts` (provide `ctx.locks` service on `HostContext` and guard `locks.withWriteLock` behind `"locks"` permission in `createSandboxedHostContext`)
- Modify: `plugins/worktree/src/write-lock.ts` (re-export `PathWriteLock` from `@heph/kernel`), `plugins/worktree/src/worktree-manager.ts`, `plugins/worktree/src/index.ts` (pass shared `ctx.locks` into `WorktreeManager` so core turns and plugins share one FIFO lock queue)

### Task 2: Deduplicate `ResizableInspector` Rail Tabs by `kind` & Register `"workspace.openFile"` Action

**Files:**
- Modify: `plugins/workbench-ui/src/components/ResizableInspector.tsx` (remove hardcoded `diff` tab/render branch; deduplicate plugin `inspectorTab`s by `kind` using `extension > builtin > fallback` winner, keeping `data-testid={`inspector-rail-${tab.kind ?? tab.id}`}` and respecting `order` so `diff` stays first; support `openTab("diff", params)` seamlessly)
- Modify: `plugins/workbench-ui/src/views/WorkbenchShell.tsx` (register `"workspace.openFile"` on `ui.actions` calling `openResource("heph://file/...")` -> fallback built-in Files; route `RightEdgeChrome`, `ChannelThreadView`, `TurnStream`, `DelegatedTaskRows`, `ChildWorktreeCards`, `NeedsYouInbox`, `SubagentDrawer`, `ChatComposer` diff triggers through `ui.inspector.openTab("diff", ...)` with clean fallback if no diff plugin is mounted)
- Modify: `plugins/workbench-ui/src/components/RightEdgeChrome.tsx`, `plugins/workbench-ui/src/routes.ts`, `plugins/workbench-ui/src/app-context.tsx`, `plugins/workbench-ui/src/views/ChannelThreadView.tsx`, `plugins/workbench-ui/src/components/ChatComposer.tsx`, `plugins/workbench-ui/src/components/TurnStream.tsx`, `plugins/workbench-ui/src/components/DelegatedTaskRows.tsx`, `plugins/workbench-ui/src/components/ChildWorktreeCards.tsx`, `plugins/workbench-ui/src/components/NeedsYouInbox.tsx`, `plugins/workbench-ui/src/components/SubagentDrawer.tsx`
- Test: `plugins/workbench-ui/src/views/discover-and-commands.test.tsx` (pin `kind: "diff"` rail deduplication and `extension` -> `builtin` takeover & fallback)

### Task 3: Create `plugins/git-diff` (`heph.git-diff`) Host + Client Hybrid Plugin & Clean `@core/worktree`

**Files:**
- Create: `plugins/git-diff/{package.json,tsconfig.json,tsconfig.build.json,vite.config.ts,heph-plugin.json}` (`id: "heph.git-diff"`, `kind: "hybrid"`, `host: "dist/host.js"`, `client: "dist/client.js"`, `styles: ["dist/client.css"]`, `permissions: ["rpc", "locks", "ui"]`)
- Create: `plugins/git-diff/src/{git-exec.ts,git-actions.ts,diff.ts,host.ts,host.test.ts}` (register `worktree.diff`, `worktree.stage`, `worktree.unstage`, `worktree.discard`, `worktree.commit`, `worktree.push`, `worktree.merge`, using `ctx.locks.withWriteLock` for mutations and resilient scratch temp dir for `worktree.diff`)
- Create: `plugins/git-diff/src/{client.tsx,DiffDrawer.tsx,RichDiff.tsx,ChangedFilesTree.tsx,diff.css,DiffDrawer.test.tsx,diff-dom.test-support.ts}` (moved & adapted to pure `HephClientContext`: `ctx.ui.register("inspectorTab", { id: "heph.git-diff/diff", kind: "diff", priority: "builtin", order: 10, patterns: ["heph://diff/**"], ... })`, `slashCommand` `/diff`, `command` `panel:diff`, `ctx.rpc.call`, `ctx.actions.invoke("workspace.openFile" | "composer.insertText")`, `ctx.toast.show`, reactive `snapshot.appearance`)
- Modify: `plugins/worktree/src/{index.ts,git-actions.ts,worktree-manager.ts,checkpoint.ts,worktree.test.ts}` (remove `worktree.{diff,stage,unstage,discard,commit,push,merge}` RPCs from `@core/worktree`; keep `worktree.{create,remove,status,revertCheckpoint}`, `requireRoot`, `status`, `checkpoint.ts`, `WorktreeManager`)
- Delete: `plugins/worktree/src/diff.ts`

### Task 4: Remove Hardcoded Diff Components & `@pierre/diffs` from `@core/workbench-ui`

**Files:**
- Delete: `plugins/workbench-ui/src/components/{DiffDrawer.tsx,RichDiff.tsx,ChangedFilesTree.tsx,DiffDrawer.test.tsx,diff-dom.test-support.ts}`
- Modify: `plugins/workbench-ui/package.json` (remove `@pierre/diffs`), `plugins/workbench-ui/src/workbench-ui.test.tsx` (reconcile diff assertions against plugin registration / `openTab("diff")`)
- Run `pnpm install` + `pnpm --filter @core/workbench-ui build` and verify `dist/web/assets/` shrinks by ~75–80% with zero `RichDiff`/`highlights`/`shiki` chunks!

### Task 5: Wire `profiles/{desktop,web}.cordis.patch.yml` & Full Verification

**Files:**
- Modify: `profiles/desktop.cordis.patch.yml`, `profiles/web.cordis.patch.yml` (add `heph.git-diff: { enabled: true }`)
- Modify: `packages/daemon/src/daemon.test.ts` (extend profile isolation test: `headless` excludes `heph.git-diff`, `web`/`desktop` mount `heph.git-diff` with `worktree.diff` RPC and client entry + `styles`)
- Verify all 7 full repo checks (`pnpm lint`, `pnpm typecheck`, `pnpm check:boundaries`, `pnpm check:ui`, `pnpm test`, `pnpm build`, `pnpm test:e2e`) + `pnpm package:mac`!

### Task 6: Independent Review, Visual Verification & Desktop Reinstall

- Independent read-only `@Codex CLI` audit covering Review Focus #1–#5.
- Live light + dark Playwright screenshot check verifying `@pierre/diffs` syntax highlighting, Unified/Split toggle, inline comments, and `Open in Files` with zero console errors.
- Reinstall `/Applications/Heph Work.app` cleanly with `env -u TMPDIR` (never touching `Heph Work Legacy.app`).
