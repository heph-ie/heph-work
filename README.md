<div align="center">

<img src="public/icon.svg" alt="Heph Work Logo" width="96" height="96" />

# Heph Work

**An ACP-first, plugin-microkernel multi-agent workbench for local and remote coding agents.**

English | [简体中文](README-zh.md)

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933?logo=node.js&logoColor=white)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict%20ESM-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![ACP & MCP](https://img.shields.io/badge/ACP%20%26%20MCP-Ready-7C3AED)](#acp-first-multi-agent-orchestration)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/heph-ie/heph-work?style=flat)](https://github.com/heph-ie/heph-work)

</div>

---

Heph Work orchestrates external CLI coding agents (Claude Code, Codex, OpenCode, Pi, Google Antigravity, and custom ACP agents) inside a decoupled **Core Daemon ↔ Web / Electron** workbench — combining zero-friction single-agent starts with Lead-routed multi-agent delegation, Git Worktree write isolation, and a unified human decision inbox.

> [!NOTE]
> This repository is iterating rapidly, so expect potential breaking changes.

## Key Features

### ACP-First Multi-Agent Orchestration

- **Universal ACP Runtime**: Speaks the official `@agentclientprotocol/sdk` protocol across built-in presets (`claude-code`, `codex`, `opencode`, `pi`, `antigravity`) and user-defined ACP CLIs, with native config inspection/editing, diagnostics, and Turn-End Hold for background sub-tasks.
- **Draft-First Start Page**: Open a new conversation or import a project folder in one step with a single default agent — no upfront team-building modal required. Conversations persist only on first send, and teammates can be added inline before or during a thread.
- **Lead-Routed Collaboration & `heph-collab` MCP**: Every conversation has a non-null Lead Agent that coordinates teammates through bounded subagent delegation (`delegate_task`, `task_status`, `send_to_task`, `cancel_task`), structured context handoffs, and quoted `<quoted_room_history>` fences.
- **Unified Logical & Native Fork**: Branch any completed turn into a nested fork thread with full history hydration or native ACP session fork fallback, then merge changes back cleanly.

### Worktree Isolation & Decision Safety

- **Strict Multi-Writer Isolation**: Concurrent writers automatically receive isolated subagent threads and dedicated Git Worktrees; non-Git repositories are serialized through a canonical-path `PathWriteLock`. Cleanup validates canonical-path ownership before removing directories.
- **Unified 4-Tier Permission Policy**: Maps `readonly`, `ask`, `accept_edits`, and `full_access` cleanly across provider-native modes while automatically denying writes and destructive commands for read-only agents.
- **Fixed Approval Dock & Subagent Bubbling**: Pending permissions and delegated questions pin to a non-scrolling dock above the composer (with recursive bubbling from nested subagents and one-click `SubagentDrawer` inspection). Resolved approvals disappear immediately and record lightweight `ApprovalChip` audit badges inside each turn's collapsible tool trace.
- **Safe Checkpoints, Unified Diff & Cascading Stop**: `.gitignore`-aware Git checkpoints skip files `> 5 MB`; human Stop atomically advances `stoppedThroughSequence`, cancels pending gates, and cascades through active delegated children.

### Decoupled Daemon & Plugin Microkernel

- **Background Core Daemon (`heph-workd`)**: Hosts all ACP sessions, SQLite WAL event-sourced storage (`node:sqlite`), laned `EffectWorkerPool`, and HTTP/WS RPC behind Bearer token auth. Refreshing or closing the browser or Electron window never interrupts running turns.
- **Typed Lifecycle Reducers**: Core execution lifecycles (`DelegatedTask`, `AcpConnection`, `Outbox`, and UI state machines) use exhaustive pure TypeScript reducers with generation-based stale-callback rejection.
- **Dual-Side `cordis` Microkernel**: Layered `cordis.patch.yml` profiles (`desktop`, `web`, `headless`) and 5 standard extension seams let domain plugins mount cleanly without touching the core.
- **Isolated DSH Compatibility (`@core/dsh-compat`)**: Pluggable compatibility shim for running DSH ecosystem plugins (verified end-to-end against `liangmianya/dsh-synapse`) with zero core dependency leakage enforced by `pnpm check:boundaries`.

### Clean Monochrome & Morandi Workbench

- **Monochrome Skeleton × 18-Color Morandi Palette**: Hairline `0.5px` borders, `Inter` + `JetBrains Mono`, system Light/Dark themes, bilingual `en` / `zh-CN`, and full CJK IME Enter guards on every input.
- **Adaptive Workspace Layout**: Resizable sidebar (auto-collapsing avatar stacks when narrow), drag-adjustable reading width with stick-to-bottom streaming scroll, right-hand Diff / Activity / Team / Subagent inspector, and a keep-alive multi-tab bottom PTY terminal (`@xterm/xterm`).
- **4-Group Settings & Global Role Library**: Manage appearance, chat/terminal defaults, notifications, ACP engine installation/diagnostics/native JSON & TOML configs, global reusable Role Library personas, guardrails, plugins/MCP, and daemon logs/storage.

---

## Quick Start

### Prerequisites

- **Node.js `>= 22.19.0`** (uses built-in `node:sqlite`)
- **`pnpm`**
- At least one installed ACP-compatible CLI (e.g., Claude Code, Codex, OpenCode, Pi, or Antigravity)

### 1. Install & Build from Source

```bash
git clone git@github.com:heph-ie/heph-work.git
cd heph-work
pnpm install
pnpm build
```

### 2. Start the Core Daemon (`heph-workd`)

Choose one of the bundled profiles under `profiles/`:

| Profile    | Target Environment                 | Description                                                               |
| ---------- | ---------------------------------- | ------------------------------------------------------------------------- |
| `desktop`  | Local workstation / Electron shell | Full local workbench with bundled Web UI and core plugins                 |
| `web`      | Local or LAN browser access        | Browser-accessible daemon serving the static `workbench-ui` build         |
| `headless` | Remote server / API-only host      | Core plugins (`worktree`, `acp-runtime`, `channel-bus`) without static UI |

```bash
# Local workbench on port 8787 (persists data & token under ~/.heph)
node packages/daemon/dist/cli.js --profile desktop --port 8787

# Bind to LAN (0.0.0.0) with an isolated home directory
node packages/daemon/dist/cli.js \
  --profile web \
  --host 0.0.0.0 \
  --port 8787 \
  --home ~/.heph-custom
```

On first start, `heph-workd` generates and persists a Bearer token at `<home>/daemon.token` and prints the listen URL.

### 3. Open the Workbench

Read your token and open the workbench URL in your browser:

```bash
TOKEN=$(cat ~/.heph/daemon.token)
echo "http://127.0.0.1:8787/?token=${TOKEN}"
```

1. Complete the 2-step onboarding: pick your first project directory and confirm your default ACP CLI.
2. Start typing immediately on the **Start Page** — switch agents, add teammates, or toggle Git Worktree isolation inline whenever needed.
3. Configure additional ACP CLIs, native config files, or reusable personas under **Settings → ACP Agents** and **Settings → Role Library**, or point the UI at any remote `heph-workd` via the Daemon Switcher.

### 4. Manage Plugins & Inspect Resolved Config

```bash
# Inspect the merged Cordis patch tree for a profile
node packages/daemon/dist/cli.js --dump-config --profile desktop

# Add or remove a host plugin (takes effect after restarting heph-workd)
node packages/daemon/dist/cli.js plugin add <package-or-path>
node packages/daemon/dist/cli.js plugin remove <plugin-id>
```

---

## Architecture

```text
Browser / Electron Thin Shell (@core/workbench-ui + Client Cordis)
          │  HTTP RPC + WebSocket Events + Auxiliary PTY WS (Bearer Auth)
          ▼
Core Daemon (heph-workd: @heph/daemon + @heph/kernel Host Cordis)
  ├── @heph/protocol     Canonical schemas, events, typed LifecycleReducers
  ├── @heph/store        node:sqlite (WAL) event-sourced store + laned EffectWorkerPool
  ├── @core/acp-runtime  Universal ACP client, presets, logical fork, Shell PTY
  ├── @core/worktree     Git Worktrees, PathWriteLock, 5MB checkpoints, Unified Diff
  ├── @core/channel-bus  Routing, subagent delegation, heph-collab MCP, DecisionGates
  └── @core/dsh-compat   Strictly isolated DSH Host/Client plugin compatibility shim
```

### Monorepo Layout

```text
packages/
  protocol/       # @heph/protocol — domain entities, events, RPC/WS schemas, LifecycleReducers
  store/          # @heph/store    — node:sqlite WAL event-sourced store, Orchestrator, EffectWorker
  kernel/         # @heph/kernel   — Host Cordis runtime, cordis.patch.yml loader, 5 extension seams
  daemon/         # @heph/daemon   — HTTP/WS daemon (heph-workd), Bearer auth, CLI
plugins/
  worktree/       # @core/worktree     — Git Worktree lifecycle, PathWriteLock, checkpoints, Diff
  acp-runtime/    # @core/acp-runtime  — generic ACP client, CLI presets, logical fork, Shell PTY
  channel-bus/    # @core/channel-bus  — DM & Channel+Thread routing, delegation, collab MCP, Needs you
  workbench-ui/   # @core/workbench-ui — React 19 + Client Cordis monochrome × Morandi workbench UI
  dsh-compat/     # @core/dsh-compat   — isolated DSH compatibility shim (verified with dsh-synapse)
apps/
  desktop/        # @heph/desktop      — Electron thin shell attaching to the detached Core Daemon
profiles/         # Built-in desktop / web / headless cordis.patch.yml profiles
tests/e2e/        # Playwright end-to-end acceptance suite (including dsh-synapse)
```

---

## Development

```bash
# Biome formatting and lint check
pnpm lint

# Strict TypeScript type-check across all workspaces
pnpm typecheck

# Verify zero architectural boundary leakage (@core/dsh-compat isolation)
pnpm check:boundaries

# Run full Vitest unit & integration test suite
pnpm test

# Build all packages and the embedded Vite Web UI
pnpm build

# Package macOS desktop app (.app & .dmg, Bundle ID: ie.heph.heph-work)
pnpm package:mac

# Run Playwright end-to-end tests (includes dsh-synapse golden acceptance)
pnpm test:e2e
```

## Documentation

- [Engineering Guide (`AGENTS.md`)](AGENTS.md)
- [Architecture & Product Spec (v2)](docs/superpowers/specs/2026-12-24-heph-work-v2-design.md)
- [Start Page & Settings Role Library Spec](docs/superpowers/specs/2026-12-26-start-page-and-settings-roles-design.md)
- [Unified Threads & Avatar Stack Spec](docs/superpowers/specs/2026-12-26-unified-threads-avatar-stack-design.md)
- [Interactive UI Preview (Morandi Clean)](docs/superpowers/specs/heph-work-ui-preview.html)
- [Phased Implementation Plan](docs/superpowers/plans/2026-12-24-heph-work-v2-implementation-plan.md)

## Acknowledgements

- Built-in offline agent portraits use [`@dicebear/notionists`](https://www.dicebear.com/styles/notionists/), and custom avatar uploads also work seamlessly with portraits exported from [Notion Faces](https://faces.notion.com).
- UI iconography is powered by [Lucide](https://lucide.dev).

## License

Released under the [Apache License 2.0](LICENSE).
