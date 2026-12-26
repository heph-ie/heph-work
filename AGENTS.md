# AGENTS.md

This file provides guidance to Code Agents working in the **Heph Work** repository (`heph-ie/heph-work`).

> **仓库定位**：从零自研的 **ACP-First Cordis 插件化多 Agent 协作底座**。
>
> 完整设计稿与分阶段计划见：
> - 架构与产品设计：`docs/superpowers/specs/2026-12-24-heph-work-v2-design.md`
> - 视觉交互样稿：`docs/superpowers/specs/heph-work-ui-preview.html`
> - 分阶段实现计划：`docs/superpowers/plans/2026-12-24-heph-work-v2-implementation-plan.md`

---

## 技术栈基线

- **语言与包管理**：TypeScript（strict，ESM `NodeNext`）+ `pnpm` Monorepo
- **运行时**：Node.js `>= 22.19.0`（本地持久化直接使用内置 `node:sqlite` `DatabaseSync`，开启 `WAL` 与 `foreign_keys`）
- **插件微内核**：前后端双端 `cordis` + 分层 `cordis.patch.yml`（内置 `desktop` / `web` / `headless` 三套 Profile）
- **桌面壳**：Electron 薄壳（拉起/附着后台常驻 Core Daemon，关闭或刷新窗口不断任务；不选 Tauri）
- **ACP 执行**：基于官方 `@agentclientprotocol/sdk` 的通用 ACP 客户端 + 外部 CLI 预设（Claude Code / Codex / OpenCode / Pi / Antigravity），非 ACP 纯 PTY 仅作辅助终端
- **前端**：React 19 + Vite + Tailwind CSS v4 + `@xterm/xterm`
- **国际化**：仅支持 `zh-CN` 与 `en` 双语
- **代码检查与测试**：Vitest（单元/集成）、Playwright（E2E）、Biome（格式化与 Lint）

---

## 仓库目录规划

```text
packages/
  protocol/       # @heph/protocol — 领域实体、事件、ACP 能力声明、RPC/WS 契约
  store/          # @heph/store    — node:sqlite 事件溯源存储、Orchestrator、分车道 EffectWorker
  kernel/         # @heph/kernel   — Host Cordis 内核、patch 加载器、5 个标准扩展缝
  daemon/         # @heph/daemon   — HTTP/WS 守护进程（heph-workd）、Bearer Token 鉴权、CLI
plugins/
  worktree/       # @core/worktree     — Git Worktree 生命周期、写锁、5MB 过滤 Checkpoint、Unified Diff
  acp-runtime/    # @core/acp-runtime  — 通用 ACP 客户端、预设、统一逻辑 Fork、辅助 Shell PTY
  channel-bus/    # @core/channel-bus  — DM & Channel+Thread 账本、路由、@接力、协同 MCP、Needs you
  workbench-ui/   # @core/workbench-ui — 浏览器 Cordis、纯净黑白灰 × 18 色莫兰迪工作台 UI
  dsh-compat/     # @core/dsh-compat   — 独立隔离的 DSH Host/Client 兼容垫片（验收标杆 dsh-synapse）
apps/
  desktop/        # Electron 薄桌面壳
profiles/         # desktop / web / headless cordis.patch.yml
assets/reference/ # 从旧版保留的官方 Agent 品牌 SVG 图标参考（Task 12 迁移入 workbench-ui）
```

---

## 常用检查与测试命令（任务完成后必跑）

```bash
pnpm lint                 # Biome 格式化与静态检查
pnpm typecheck            # 全 workspace 严格 TypeScript 检查
pnpm check:boundaries     # 校验核心包与非兼容插件零依赖 @core/dsh-compat / @deepseek-ai/*
pnpm test                 # Vitest 全量单测与集成测试
pnpm build                # 构建全部包与 Web UI 静态资源
pnpm test:e2e             # Playwright 端到端测试（含 dsh-synapse 黄金验收用例）
```

---

## 架构红线（违反即视为失败）

1. **DSH 兼容层严格隔离**：`packages/*` 以及 `@core/acp-runtime`、`@core/worktree`、`@core/channel-bus`、`@core/workbench-ui` 绝不允许直接引用 `@core/dsh-compat` 或 `@deepseek-ai/*`；所有 DSH 适配必须隔离在可拔插的 `@core/dsh-compat` 内。
2. **Channel Lead 非空不变量**：每个 `Channel` 必须拥有非空 `leadAgentId`（SQLite `NOT NULL` + 命令校验）；无 `@Name` 消息一律默认路由给该 Channel 的 Lead Agent。
3. **多 Writer 严格写隔离**：
   - 同条消息同时 `@多名 writer` 时，必须自动为每位并发 writer 派生独立子 Thread + 独立 Git Worktree，绝不允许共享可写工作目录；
   - 非 Git 目录通过 `PathWriteLock` 严格串行写锁保护；
   - `readonly` 成员在 ACP 权限层自动拒绝写文件与破坏性命令。
4. **防注入与防死循环护栏**：
   - 房间增量上下文必须包裹在 `<quoted_room_history>` 栅栏内并转义正文中的闭合标签，绝不允许 Agent 发言伪装人类指令或解决 `DecisionGate`；
   - `@Name` 自动接力前必须先剥离 Markdown 代码块与行内代码，强制执行 `handedOff` 幂等标记、`maxAutoHops = 5`、Peer Handoff 去重，以及人类 Stop 推进 `stoppedThroughSequence` 链式截断。
5. **ACP 与 Worktree 生产护栏（吸收自旧版 `codeg`）**：
   - `TurnComplete` 后存在活跃后台子任务时走 Turn-End Hold，不立即杀 CLI 连接；
   - 空闲 ACP 进程默认 3 分钟自动回收（无待决 Gate 且前端无 keepalive）；
   - 保留 `hostToolsPolicy` 配置项，避免强行接管 `fs`/`terminal` 绕过 CLI 自带沙箱；
   - 图片附件走独立上传端点 + 服务端 Prompt Hydration，不直接内联大 base64 进 RPC JSON；
   - Git Checkpoint 严格遵守 `.gitignore` 并跳过 `> 5MB` 大文件；删除 Worktree 时先收敛 DB 归并 Thread 再清磁盘。
6. **UI 视觉与输入纪律**：
   - 严格遵循 **90% 纯净黑白灰骨架 + `0.5px` 发丝影 + 18 色莫兰迪语义色板**，Agent 统一使用官方品牌 SVG 图标（`assets/reference/agent-icon.tsx` → `AgentIcon.tsx`）；
   - 字体固定 `Inter` + `JetBrains Mono`，浅/深双主题跟随系统；
   - 所有文本输入框必须拦截 CJK IME 选字回车（`isComposing || keyCode === 229 || key === "Process"`）。
7. **单人本地优先边界**：v1 严格单人 + Bearer Token 鉴权 + 单窗口单 Daemon 切换 + 可选 URL/Token 直连远程 Daemon；Daemon 托管进程，UI/Electron 重启不断任务；Host 插件增删重启 Daemon 生效。

---

## 代码风格

- **Biome**：2 空格缩进、无分号、80 字符行宽
- **TypeScript**：`strict: true`、`noUnusedLocals: true`、`noUnusedParameters: true`
- **事件溯源纪律**：命令校验与状态/outbox 写入在单次同步 SQLite 事务内完成，**严禁在数据库事务内执行任何外部 I/O**；控制车道（`Stop`/审批）与耗时车道（ACP/Worktree）严格隔离。

---

## 工程原则

1. **不保留向后兼容**：不写旧版 `codeg`/Tauri 迁移脚本和回退方案，过时代码直接删。
2. **极简主义**：选满足当前需求的最简清晰实现，绝不搞“预防性抽象”；UI 上只保留必要信息与控件，不要在界面上写大段功能说明。
3. **别造轮子**：优先用成熟的、有人维护的第三方库（`cordis`、`@agentclientprotocol/sdk`、`zod`、`@xterm/xterm` 等）。
4. **架构要有远见**：绝不接受“先凑合，以后再说”的临时屎山；科研与算力业务（Next-Hephaestus Compute、Zotero、实验追踪等）一律作为二期插件挂载到 5 个标准扩展缝上，绝不硬编码进底座。
5. **抄作业**：沿用已被 `orca`、`t3code`、`dsh` 与 `codeg` 验证过的模式，别从零发明。
6. **并行推进**：多用 subagent 和 worktree 并行完成可独立拆分的包与任务。
