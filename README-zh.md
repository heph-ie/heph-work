<div align="center">

<img src="public/icon.svg" alt="Heph Work Logo" width="96" height="96" />

# Heph Work

**面向本地与远程编程智能体的 ACP-First、Cordis 插件微内核多 Agent 协作工作台。**

[English](README.md) | 简体中文

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19-339933?logo=node.js&logoColor=white)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict%20ESM-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![ACP & MCP](https://img.shields.io/badge/ACP%20%26%20MCP-Ready-7C3AED)](#acp-first-多-agent-编排)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/heph-ie/heph-work?style=flat)](https://github.com/heph-ie/heph-work)

</div>

---

Heph Work 通过解耦的 **Core Daemon ↔ Web / Electron** 架构编排外部 CLI 编程智能体（Claude Code、Codex、OpenCode、Pi、Google Antigravity 以及自定义 ACP Agent）——兼顾单人默认秒开的极简体验与 Lead 路由的多 Agent 委派、Git Worktree 写隔离以及统一人工审批收件箱。

> [!NOTE]
> 本仓库目前处于快速迭代期，接口与配置可能发生破坏性变更。

## 核心特性

### ACP-First 多 Agent 编排

- **通用 ACP 运行时**：基于官方 `@agentclientprotocol/sdk`，内置 5 大主流 CLI 预设（`claude-code`、`codex`、`opencode`、`pi`、`antigravity`）及自定义 ACP CLI，支持一键安装/诊断、原生配置文件编辑以及后台子任务 Turn-End Hold 保活。
- **草稿优先 Start Page**：一步导入项目目录或点击新建对话，自动以单个默认 Agent 秒开——无需预先填表组队。仅在发出首条消息时才落库创建对话，并支持在起始页或对话中随时切人、拉队友。
- **Lead 路由协作与 `heph-collab` MCP**：每个对话由唯一的 Lead Agent 统筹，通过受限子 Agent 委派（`delegate_task`、`task_status`、`send_to_task`、`cancel_task`）、结构化上下文交接与 `<quoted_room_history>` 栅栏安全协同。
- **统一逻辑 Fork 与原生 Fork**：支持从任意已完成轮次分叉出嵌套子线程（优先原生 ACP Fork，自动降级为逻辑历史水合），完成后可一键合并回主线。

### Worktree 写隔离与审批安全

- **多 Writer 严格写隔离**：并发写作者自动派生独立子线程与独立 Git Worktree；非 Git 目录通过规范路径 `PathWriteLock` 串行保护，并在磁盘清理重放前校验路径归属权防止误删。
- **4 档统一权限策略**：将 `readonly`、`ask`、`accept_edits`、`full_access` 映射至各家 CLI 原生权限模式，只读 Agent 在 ACP 层自动拦截写文件与破坏性命令。
- **固定审批 Dock 与子 Agent 递归冒泡**：待处理权限与子任务提问固定停靠在输入框上方（支持多层子 Agent 递归冒泡与一键打开 `SubagentDrawer` 查看上下文）；解决后卡片立即退场，审计记录作为轻量 `ApprovalChip` 沉淀至对应轮次的折叠工具流中。
- **安全 Checkpoint、Unified Diff 与级联 Stop**：遵守 `.gitignore` 并跳过 `> 5MB` 大文件；人类一键 Stop 原子推进 `stoppedThroughSequence`、取消待决门控并级联中止活跃子任务。

### 解耦守护进程与插件微内核

- **后台常驻守护进程（`heph-workd`）**：统一托管 ACP 会话、`node:sqlite`（WAL）事件溯源存储、分车道 `EffectWorkerPool` 及 Bearer Token 鉴权的 HTTP/WS 服务；刷新或关闭浏览器/桌面窗口绝不中断正在运行的任务。
- **类型化 Lifecycle Reducer**：核心执行状态机（`DelegatedTask`、`AcpConnection`、`Outbox` 及前端关键状态机）采用穷尽式纯 TypeScript Reducer 与代际归属校验，避免竞态与幽灵状态。
- **双端 `cordis` 微内核**：内置 `desktop` / `web` / `headless` 三套分层 `cordis.patch.yml` Profile 与 5 个标准扩展缝，科研/算力等二期业务以插件挂载而不侵入底座。
- **严格隔离的 DSH 兼容层（`@core/dsh-compat`）**：可拔插运行 DSH 生态插件（以 `liangmianya/dsh-synapse` 为 E2E 验收标杆），通过 `pnpm check:boundaries` 保证核心包零依赖泄漏。

### 纯净莫兰迪工作台体验

- **纯净黑白灰骨架 × 18 色莫兰迪**：`0.5px` 发丝边框、`Inter` + `JetBrains Mono`、浅/深色跟随系统、`zh-CN / en` 双语以及全输入框 CJK IME 选字回车保护。
- **自适应交互布局**：可拖拽缩放的自适应侧边栏、可调阅读宽度的贴底防抢滚轮对话流、右侧 Diff / Activity / Team / Subagent 抽屉，以及底部多标签保活 PTY 终端（`@xterm/xterm`）。
- **4 组完整 Settings 与全局角色库**：覆盖外观、对话/终端、通知、ACP 引擎管理与原生 JSON/TOML 配置编辑、全局可复用角色库（Personas）、权限护栏、插件/MCP 及 Daemon 日志与存储管理。

---

## 快速开始

### 环境要求

- **Node.js `>= 22.19.0`**（直接使用内置 `node:sqlite`）
- **`pnpm`**
- 至少安装一个兼容 ACP 的外部 CLI（如 Claude Code、Codex、OpenCode、Pi 或 Antigravity）

### 1. 拉取并从源码构建

```bash
git clone git@github.com:heph-ie/heph-work.git
cd heph-work
pnpm install
pnpm build
```

### 2. 启动守护进程（`heph-workd`）

在 `profiles/` 下内置了 3 套开箱即用的运行配置：

| Profile    | 适用场景                     | 说明                                                           |
| ---------- | ---------------------------- | -------------------------------------------------------------- |
| `desktop`  | 本地工作站 / Electron 桌面壳 | 完整本地工作台，内置 Web UI 与核心插件                         |
| `web`      | 本机或局域网浏览器访问       | 提供静态 `workbench-ui` 与完整 HTTP/WS API                     |
| `headless` | 远程服务器 / 无界面托管      | 仅挂载核心后端插件（`worktree`、`acp-runtime`、`channel-bus`） |

```bash
# 本地启动在 8787 端口（数据与 Token 默认存储在 ~/.heph）
node packages/daemon/dist/cli.js --profile desktop --port 8787

# 监听局域网（0.0.0.0）并使用独立数据目录隔离
node packages/daemon/dist/cli.js \
  --profile web \
  --host 0.0.0.0 \
  --port 8787 \
  --home ~/.heph-custom
```

首次启动时，`heph-workd` 会自动生成并持久化 Bearer Token 至 `<home>/daemon.token`，并打印监听地址。

### 3. 打开工作台

读取 Token 并在浏览器中打开工作台：

```bash
TOKEN=$(cat ~/.heph/daemon.token)
echo "http://127.0.0.1:8787/?token=${TOKEN}"
```

1. 完成 2 步极简引导：选择首个项目目录并确认你的默认单人 ACP CLI。
2. 直接在 **Start Page** 输入任务开聊——需要时可在输入框内随时切换 Agent、添加队友或开启 Git Worktree 隔离。
3. 在 **Settings → ACP Agents** 与 **Settings → 角色库** 中管理更多 CLI 引擎、原生配置文件与全局角色模板，或通过 Daemon 切换器直连远程 `heph-workd`。

### 4. 管理插件与检查配置

```bash
# 查看指定 Profile 合并后的完整 Cordis 配置树
node packages/daemon/dist/cli.js --dump-config --profile desktop

# 安装或卸载 Host 插件（重启 heph-workd 后生效）
node packages/daemon/dist/cli.js plugin add <package-or-path>
node packages/daemon/dist/cli.js plugin remove <plugin-id>
```

---

## 架构概览

```text
浏览器 / Electron 薄桌面壳（@core/workbench-ui + 浏览器端 Cordis）
          │  HTTP RPC + WebSocket 事件流 + 辅助 PTY WS（Bearer 鉴权）
          ▼
Core Daemon（heph-workd：@heph/daemon + @heph/kernel Host Cordis）
  ├── @heph/protocol     领域实体、事件契约、类型化 LifecycleReducer
  ├── @heph/store        node:sqlite (WAL) 事件溯源存储 + 分车道 EffectWorkerPool
  ├── @core/acp-runtime  通用 ACP 客户端、CLI 预设、逻辑 Fork、辅助 Shell PTY
  ├── @core/worktree     Git Worktree、路径写锁、5MB Checkpoint、Unified Diff
  ├── @core/channel-bus  消息路由、子 Agent 委派、heph-collab MCP、审批门控
  └── @core/dsh-compat   严格隔离的 DSH Host/Client 插件兼容垫片
```

### Monorepo 目录结构

```text
packages/
  protocol/       # @heph/protocol — 领域实体、事件、RPC/WS 契约与 LifecycleReducer
  store/          # @heph/store    — node:sqlite WAL 事件溯源存储、Orchestrator、EffectWorker
  kernel/         # @heph/kernel   — Host Cordis 内核、cordis.patch.yml 加载器、5 扩展缝
  daemon/         # @heph/daemon   — HTTP/WS 守护进程（heph-workd）、Bearer 鉴权、CLI
plugins/
  worktree/       # @core/worktree     — Git Worktree 生命周期、路径写锁、Checkpoint、Diff
  acp-runtime/    # @core/acp-runtime  — 通用 ACP 客户端、CLI 预设、逻辑 Fork、辅助 Shell PTY
  channel-bus/    # @core/channel-bus  — DM & Channel+Thread 路由、委派、协同 MCP、Needs you
  workbench-ui/   # @core/workbench-ui — React 19 + 浏览器端 Cordis 纯净莫兰迪工作台 UI
  dsh-compat/     # @core/dsh-compat   — 隔离的 DSH 兼容垫片（验收标杆 dsh-synapse）
apps/
  desktop/        # @heph/desktop      — 附着后台常驻 Core Daemon 的 Electron 薄壳
profiles/         # 内置 desktop / web / headless cordis.patch.yml Profile
tests/e2e/        # Playwright 端到端验收测试套件（含 dsh-synapse）
```

---

## 开发与验证

```bash
# Biome 格式化与静态检查
pnpm lint

# 全 workspace 严格 TypeScript 类型检查
pnpm typecheck

# 架构边界红线校验（@core/dsh-compat 零反向依赖）
pnpm check:boundaries

# 运行全量 Vitest 单元与集成测试
pnpm test

# 构建全部包与内置 Vite Web UI
pnpm build

# 打包 macOS 桌面应用（.app 与 .dmg，Bundle ID: ie.heph.heph-work）
pnpm package:mac

# 运行 Playwright 端到端测试（含 dsh-synapse 黄金验收）
pnpm test:e2e
```

## 文档

- [工程开发规范（`AGENTS.md`）](AGENTS.md)
- [架构与产品设计稿（v2）](docs/superpowers/specs/2026-12-24-heph-work-v2-design.md)
- [草稿 Start Page 与设置角色库设计](docs/superpowers/specs/2026-12-26-start-page-and-settings-roles-design.md)
- [统一线程与头像堆叠设计](docs/superpowers/specs/2026-12-26-unified-threads-avatar-stack-design.md)
- [视觉交互样稿（莫兰迪极简风格）](docs/superpowers/specs/heph-work-ui-preview.html)
- [分阶段实现计划](docs/superpowers/plans/2026-12-24-heph-work-v2-implementation-plan.md)

## 致谢

- 内置离线 Agent 肖像采用 [`@dicebear/notionists`](https://www.dicebear.com/styles/notionists/)，同时支持直接上传从 [Notion Faces](https://faces.notion.com) 导出的自定义头像图片。
- 工作台通用 UI 图标采用 [Lucide](https://lucide.dev)。

## 许可证

基于 [Apache License 2.0](LICENSE) 协议开源。
