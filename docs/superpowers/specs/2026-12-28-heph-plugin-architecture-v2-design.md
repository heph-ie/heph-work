# Heph Work 插件化架构 v2 设计稿

**日期**：2026-12-28  
**状态**：待评审  
**范围**：`@heph/plugin-sdk`、`@heph/kernel`、`@heph/daemon`、`@core/workbench-ui`、`profiles/*.cordis.patch.yml`，以及垂直功能插件拆分路线图（Wave 0–Wave 3）。

---

## 1. 背景与核心设计理念

Heph Work 的定位是 **ACP-First Cordis 插件化多 Agent 协作底座**。当前已完成主题插件与基础 Native Hybrid 插件闭环，但日常工作台核心能力（终端 PTY、Git Diff、文件树与预览、外部编辑器打开、Skills 扫描、会话导入、用户 MCP 管理）仍硬编码在 `@heph/daemon`、`@core/acp-runtime`、`@core/worktree` 与 `@core/workbench-ui` 中，带来四个结构问题：

1. **包体与原生依赖臃肿**：`@pierre/diffs` + `shiki` 占用了 Web 静态产物 **78%（11.70 MB / 424 chunks）**；`@lydell/node-pty` 强绑定在 `@core/acp-runtime` 上，即便 `headless` 模式也无法剥离原生 PTY 编译。
2. **内置功能与外部插件走双轨**：`ResizableInspector` 硬编码了 `diff` / `files` / `subagent`，插件 `inspectorTab` 在关闭内置抽屉时落入另一套独立 DOM 轨条；跨模块联动依赖 `window.CustomEvent`（`heph:open-workspace-file`、`heph:insert-composer-quote`）和 `main.tsx` 未类型化的 `config` 逃生通道。
3. **权限边界未真正执行**：`heph-plugin.json#permissions` 仅在清单解析期校验，运行时 Host 插件仍收到带完整 `ctx.store` 与 `ctx.homeDir` 的原始 Cordis `scope`。
4. **Profile 编排空置**：`profiles/{desktop,web,headless}.cordis.patch.yml` 均为 `plugins: {}`，内建能力无法按运行形态裁剪，第三方插件也无法无缝替换官方内置视图。

### 指导原则

1. **容器只管布局与路由，业务能力一律插件化**：外壳只拥有布局容器、URI 路由与优先级注册表，不知道“终端”“Diff”“文件预览”等具体业务。
2. **「拆成插件」≠「默认没有」**：官方垂直插件通过 `profiles/{desktop,web,headless}.cordis.patch.yml` 声明式组装——桌面版与 Web 版开箱即用，`headless` 版零 UI/PTY 负担。
3. **同一套公开 API，支持 `extension > builtin > fallback` 接管**：官方内建插件以 `priority: "builtin"` 注册；第三方插件以 `priority: "extension"` 注册同名 `kind` 或匹配更具体的 `heph://` URI `patterns` 即可无缝替换官方体验，卸载后自动恢复官方内建版。
4. **粗细适中的垂直全栈插件**：不拆成上百个碎片包，而是按完整业务能力（Host + Client 成对）划分为 8–10 个垂直插件包；核心安全红线（Worktree 隔离、`PathWriteLock`、5MB Checkpoint、ACP 会话与 `hostToolsPolicy`、Channel Lead、DecisionGate）留在底座不可绕过。

---

## 2. 分层边界

### Tier 0 — 底座硬核心（不可禁用）
- **核心包**：`@heph/protocol`、`@heph/store`、`@heph/kernel`、`@heph/daemon`（Bearer 鉴权、WS 事件流、附件上传 `POST /api/attachments`、`ctx.mcpRegistry` 缝、插件生命周期管理）、`@heph/plugin-sdk`、`@heph/ui`。
- **核心协作基线插件**：
  - `@core/worktree`：**仅保留** Worktree 生命周期、`PathWriteLock`、5MB/`.gitignore` Checkpoint 与安全回滚，并暴露受控写锁缝。
  - `@core/acp-runtime`：**仅保留** ACP 会话执行、逻辑 Fork、Preset 路由与 `hostToolsPolicy`（**移出 `PtyHost` 与 `@lydell/node-pty`**）。
  - `@core/channel-bus`：DM/Channel+Thread 账本、Lead 非空不变量、`@接力` 防注入护栏、协作 MCP、DecisionGate。
- **前端极简骨架（`@core/workbench-ui`）**：`WorkbenchShell`、左侧 `Sidebar`、主对话（`ChannelThreadView` / `TurnStream` / `ChatComposer` / `SubagentDrawer` / `PendingApprovalDock` / `NeedsYouInbox`）、纯容器化 `ResizableInspector`、底部抽屉容器、`Cmd+K` 命令面板容器、系统设置与插件管理器。

### Tier 1 — 官方内建垂直插件（仓库 `plugins/` 内，按 Profile 组装）

| 插件 ID | 仓库路径 | 覆盖能力 | `desktop` | `web` | `headless` |
| --- | --- | --- | :---: | :---: | :---: |
| `heph.terminal` | `plugins/terminal` | `PtyHost`、`pty.*` RPC、`WS /api/pty`、`BottomTerminalDrawer`（`@xterm/xterm`）、`Ctrl+\`` / `Mod+J`、`/terminal` | 开 | 开 | 关 |
| `heph.skills` | `plugins/skills` | `skills.list` 扫描（工作区与用户目录 `SKILL.md`） | 开 | 开 | 关 |
| `heph.git-diff` | `plugins/git-diff` | `worktree.{diff,stage,unstage,discard,commit,push,merge}` RPC、`@pierre/diffs` + `shiki` 审阅 Tab（-78% 核心 Web 体积）、`/diff` | 开 | 开 | 关 |
| `heph.files` | `plugins/files` | `workspace.{listDir,listFiles,readFile}`、`GET /api/workspace-file`（支持 Range 流式传输）、目录树 + 多标签预览 + `filePreviewer` 子扩展缝（承接 PDF / HTML / Markdown / 图片） | 开 | 开 | 关 |
| `heph.open-in` | `plugins/open-in` | `workspace.{listExternalApps,openIn}`、向侧栏项目菜单 / Files / Diff 注入外部应用打开入口 | 开 | 关 | 关 |
| `heph.mcp-manager` | `plugins/mcp-manager` | 用户级 MCP Server CRUD + `ctx.storage` 持久化 + 插件页 MCP Tab | 开 | 开 | 关 |
| `heph.notifications` | `plugins/notifications` | 纯 Client 插件，订阅 `/api/events` 发送系统通知与 WebAudio 提示音 | 开 | 开 | 关 |

### Tier 2 — 可选 / 商店插件（`heph-ie/heph-plugins` 独立仓库）
- `heph.session-import`（Claude Code / Codex 等 CLI 历史会话导入）
- `heph.browser`（右侧栏内置沙箱网页预览：Electron `<webview>` / Web `<iframe>`）
- 主题包（`heph.github-vscode-theme` 等）与科研/算力业务插件（Next-Hephaestus Compute、Zotero、实验追踪等）。

---

## 3. SDK v1.1 核心契约设计

### 3.1 清单升级（`heph-plugin.json`）
保持 `apiVersion: 1` 向后兼容，新增两个可选字段：
- `styles?: string[]`：相对于插件根目录的 CSS 文件路径数组（禁止 `..`），由 `withClient()` 自动通过 `/api/client-plugins/<id>/` 托管并在客户端加载插件前注入 `<link rel="stylesheet">`，插件卸载时移除。
- `permissions` 新增 `"ws"`（声明插件需注册 WebSocket 路由，例如 `heph.terminal` 的 `/api/pty`）。

### 3.2 Host SDK v1.1（`@heph/plugin-sdk/host`）
1. **流式 HTTP 响应**：扩展 `HttpRouteResponse`，支持 `stream?: AsyncIterable<Uint8Array>` 与 `filePath?: string`（带可选 `range` 支持 `206 Partial Content`，供大文件与未来 PDF 预览使用）。
2. **受控核心领域 RPC**（供无 `ctx.store` 的 SDK 插件调用）：
   - `workspace.resolveRoot({ workspaceId, threadId? }) -> { rootPath, workspaceId, threadId?, worktreeId? }`（只读、经过路径规范化校验）。
   - `worktree.withWriteLock`（核心插件内部或后续 Wave 2 提供给 `heph.git-diff` 的串行写锁入口）。
3. **运行时权限裁剪与隔离**：
   - `packages/kernel/src/context.ts` 对非 `CORE_PLUGIN_IDS` 的 SDK 插件不再直接传入裸 Cordis `scope`，而是构造一个封装代理 `HephHostContext`：
     - **完全屏蔽** `store`、`homeDir`、内部服务引用；
     - 按 `manifest.permissions` 校验：`http` 权限放行 HTTP 路由、`ws` 权限放行 WS 升级、`rpc` 放行 `ctx.rpc.register`、`commands` 放行 `ctx.commands.register`、`mcp` 放行 `ctx.mcpRegistry`、`artifacts` 放行 `ctx.artifacts`、`gates` 放行 `ctx.gates`、`storage` 放行 `ctx.storage`；越权调用直接抛出明确错误 `Permission "<perm>" required by plugin "<id>"`。
     - 只读 `ctx.rpc.dispatch` 与 `ctx.logger` / `ctx.reportHealth` / `ctx.clientPlugins`（当清单含 `client` 时）默认可用。

### 3.3 Client SDK v1.1（`@heph/plugin-sdk/client`）

#### A. 统一右侧栏容器与 `heph://` URI 认领注册表
取代 `InspectorState` 闭集与两套割裂渲染：

```ts
export type ResourcePriority = "extension" | "builtin" | "fallback"

export interface InspectorTabSpec extends LabeledSlot {
  /** 逻辑类型，例如 "diff"、"files"、"subagent"、"preview-pdf" */
  kind?: string
  title: string
  /** 是否在左侧 Tab 切换期间通过 React Activity 保活 */
  keepAlive?: boolean
  /** 为 true 时隐藏容器默认 46px 标题栏，由插件自绘 46px 顶栏（并保留右上角 chrome 占位） */
  customHeader?: boolean
  /** 资源 URI 匹配模式（如 "heph://file/**"、"*.md"、"heph://diff/**"） */
  patterns?: readonly string[]
  /** 接管优先级：extension > builtin > fallback；未填默认 "extension" */
  priority?: ResourcePriority
  /** 细粒度否决函数 */
  canOpen?: (uri: string) => boolean
  /** 控制何时在右侧竖栏显示图标（默认始终显示） */
  isVisible?: (snapshot: ReadonlyWorkbenchSnapshot) => boolean
  /** 动态运行红点 */
  hasDot?: (snapshot: ReadonlyWorkbenchSnapshot) => boolean
  /** 渲染正文；params 为 openTab/openResource 传入的导航参数 */
  mount: (container: HTMLElement, params?: Record<string, unknown>) => void | (() => void)
}
```

- **解析规则（`resolveResource(uri, preferredKind?)`）**：
  1. 若指定 `preferredKind`，优先匹配 `spec.kind === preferredKind` 且通过 `canOpen(uri)` 的最高 `priority` 实现（`extension > builtin > fallback`）；
  2. 否则筛选 `patterns` 命中且通过 `canOpen(uri)` 的候选，依次按 `priority` 档位 → 命中 pattern 长度降序 → 注册顺序取胜者；
  3. 同一 `kind` 允许同时存在 `builtin` 与 `extension` 实现，`extension` 生效；插件卸载时自动回退至 `builtin`。

#### B. 新增客户端 Slot 种类（扩充 `UiSlotRegistry`）
- `bottomPanel`：`{ id, order?, title, defaultHeight?, minHeight?, maxHeight?, keepAlive?, visibleWhen?: "thread" | "always", mount }` — 承载底部可调高抽屉（如 `heph.terminal`）。
- `rightEdgeAction`：`{ id, order?, title, iconMount, getActive?, isVisible?, onClick }` — 承载右上角持久工具栏图标（如 `[>_]` 终端切换）。
- `projectMenuItem`：`{ id, order?, getItems(ctx: { workspaceId, threadId?, rootPath }) }` — 向左侧栏项目 `...` 菜单注入操作（如 `Open in...`）。
- `command`：`{ id, order?, label, description?, shortcut?, keywords?, when?, run }` — 注册进 `Cmd+K` 命令面板。
- `keybinding`：`{ id, chord, when?: "always" | "thread", allowInInput?, run }` — 全局快捷键注册（如 `Control+\``、`Mod+j`）。
- `slashCommand`：`{ id, name, description, usage?, run(input: { args, workspaceId, channelId, threadId }) }` — 客户端斜杠命令（如 `/terminal`、`/diff`）。

#### C. 补齐 `HephClientContext` 公共服务（终结未类型化 `config` 偷渡）
- **扩展 `ReadonlyWorkbenchSnapshot`**：新增 `activeThread`（含 `id`/`title`/`repoPath`/`worktreeId`）、`activeWorktreePath: string | null`、`agents`、`preferences`（含 `monoFontSize`/`terminalShell`/`density`）、`activeTerminalTheme`（22 色 xterm 主题对象）、`daemon`（`{ state, url }`）。
- **新增标准能力对象**：
  - `ctx.inspector`：`{ openTab(tabIdOrKind, params?), openResource(uri, params?), close(), getState(), subscribe(listener) }`
  - `ctx.bottomPanel`：`{ open(panelId, params?), toggle(panelId, params?), close(), isOpen(panelId?), subscribe(listener) }`
  - `ctx.actions`：`{ register(name, handler), invoke(name, payload?) }`（内置注册 `composer.insertText`、`workspace.openFile`、`diff.open`，替代裸 `window.CustomEvent`）
  - `ctx.ws`：`{ open(path: string, query?: Record<string, string>): WebSocket }`（自动附带 `["bearer", token]` 子协议鉴权）
  - `ctx.resourceUrl(path: string): string`（自动拼接 daemon 基址与鉴权参数）
  - `ctx.events`：`{ subscribe(listener: (event: StoreDomainEvent) => void): () => void }`
  - `ctx.toast`：`{ show(input: { title: string; description?: string; tone?: "info" | "done" | "warn" | "fail" }): void }`
  - `ctx.nav`：`{ openThread(channelId, threadId?), openStart(), openSettings(page?) }`
- **Client Runtime 收口**：非内置插件不再收到 `config.stores` 或原始 `config.client`，只通过 `HephClientContext` 交互。

---

## 4. Profile 声明式组装

启用 `profiles/*.cordis.patch.yml`：
- `profiles/desktop.cordis.patch.yml`：启用全部 Tier 1 桌面内建插件（Wave 1 先加入 `heph.terminal`、`heph.skills`；Wave 2/3 依次加入 `heph.git-diff`、`heph.files`、`heph.open-in`）。
- `profiles/web.cordis.patch.yml`：同上，但不含仅桌面的 `heph.open-in`。
- `profiles/headless.cordis.patch.yml`：保持 `plugins: {}`（仅跑核心基线 `CORE_PLUGIN_IDS`）。
- `apps/desktop/scripts/package-mac.mjs` 打包 `plugins/*` 时同步复制 `heph-plugin.json`，确保打包后的 Electron `.app` 通过 `profiles/desktop.cordis.patch.yml` 完整加载全部内建插件。

---

## 5. 分波次实施路线图

- **Plan 1（本轮落地）：Wave 0（SDK v1.1 + 统一 Inspector/URI 注册表 + 权限收口）+ Wave 1（首批标杆插件 `heph.terminal` 与 `heph.skills`）**
  - 彻底将 `PtyHost` 与 `@lydell/node-pty` 从 `@core/acp-runtime` 剥离到 `plugins/terminal`；将 `skills-scan.ts` 从 `@heph/daemon` 剥离到 `plugins/skills`。
  - 端到端跑通 `heph-plugin.json`（Host + Client + CSS + WS + BottomPanel + RightEdgeAction + Keybinding + SlashCommand）+ Profile 组装 + macOS `.app` 打包与全量 E2E。
- **Plan 2（下一轮）：Wave 2 — 拆出 `plugins/git-diff`（`heph.git-diff`）**
  - 把 `@pierre/diffs` + `shiki` + `git-actions`/`diff` 迁入独立插件，核心 Web 产物缩减 **78%**；验证 `extension` 接管 `builtin` Diff 视图。
- **Plan 3（再下一轮）：Wave 3 — 拆出 `plugins/files`（`heph.files`）+ `plugins/open-in`（`heph.open-in`）+ `filePreviewer`（PDF / HTML / Live Web）**
  - 以 `heph://file/**` + `heph://url/**` 为统一资源入口，零侵入落地富文件与内置浏览器预览。
