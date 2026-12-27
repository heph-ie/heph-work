# Heph Work · Plan A-Lite（完整能力契约 + 槽位/原语转译层）与原生 Discover 设计稿

- **状态**：待终审（Ready for Approval）
- **日期**：2026-12-27
- **前置基线**：`main@c960d63`（已完成用户级插件安装、`PluginAdapter` 通用接入、`dsh-synapse` 黄金验收与假绿消除）
- **交付模式**：**完整一次性交付**（将客户端转译、全量 Host 业务能力契约、原生 Discover 商店与 Synapse 2 项 P1 优化作为一个完整里程碑协同推进，不做残缺 MVP）

---

## 1. 定位与目标（Why & Intent）

Heph Work 定位为**日常可用的 ACP-First 多 Agent 协作 ADE**，而非仅围绕单一工作流的封闭工具。为了在不放弃 Heph Work 自身架构纯洁性、ACP-First 调度与极简黑白灰莫兰迪视觉系统的前提下，让用户直接复用 DeepSeek Harness（DSH）社区的大量实用插件，本设计确立以下核心定位：

> **Heph Work 独立掌控插件管理（安装/启停/更新/重启）、设计系统（`@heph/ui`）与 ACP 执行底座；通过完全可拔插的 `@core/dsh-compat` 插件，以“版本化能力契约 + 前端槽位/原语转译层”运行经过能力校验的 DSH 社区插件，并通过原生 Discover 商店发现与一键安装社区及自研插件。**

### 1.1 目标（Goals）
1. **原生 Discover 商店（零人肉大名单）**：
   - 在 `Settings → Plugins` 新增原生「发现（Discover）」页，支持可配置社区/自研索引源（默认由 `PluginAdapter` 注入 `awesome-dsh-plugin` 社区索引，支持用户添加自定义源 URL）；
   - **按需自动预检为主、极小已实测认证徽章为辅**：点击详情或安装前，守护进程按需拉取目标包 `package.json`（npm registry / GitHub raw，1–3 KB 并缓存）执行兼容检查，自动得出「兼容 / 部分兼容 / 不兼容 + 缺失能力」；
   - **允许试装未验证插件**：优先通过 `npm:<pkg>`（默认 `--ignore-scripts`）安装；若激活失败，保留在「已安装」列表中并准确报红（含原因）与一键卸载，绝不悄悄回滚或假绿。
2. **完整客户端转译层（全部隔离在 `@core/dsh-compat`）**：
   - 支持单文件 DSH `factory(require)` 协议与 11 项平台基线 Module ID（含 `/client` 后缀别名）；
   - 与 `workbench-ui` 共享**同一个 React 19 单例**（杜绝双 React 实例 Hooks 崩溃）；
   - 完整实现 `locale`、`theme`、**10 个核心 Slot 转译**、**9 必需 + 4 可选 `@heph/ui` 封装原语**、**19 种语义图标（38 个新旧导出名）**与 **32 个 `--dsw-*` CSS Token 映射**。
3. **完整 Host 业务能力契约与通用内核扩展缝**：
   - 新增通用内核扩展缝 `ctx.commands`（斜杠命令注册与执行，接入 `ChatComposer` `/` 菜单）与通用结果 Renderer（按 `command` / `tool` / `artifact` 分发）；
   - 在 `@core/dsh-compat` 内完整桥接 **9 项 Host 服务**：`webServer`、`sessions`、`settings`、`commands`、只读 `loader`、`skills`、`tools`（受限且经 ACP 能力协商）、`mcpManager`、`actionCards`（映射到 `DecisionGate` 人类审批）；
   - 修复当前装载缺口：动态解析 `exports["./client"]`、支持纯前端/无 `dsh.bundle.patch` 的 DSH 插件、远程 Daemon Bearer `resourceUrl()` 加载、以及通过独立 Node ESM loader hook 提供离线 clean-room Host peer（零 `@deepseek-ai/*` 运行时依赖）。
4. **一次性收尾 Synapse 实测的 2 个 P1**：
   - **助手流式消息聚合**：将同一轮连续 `text_delta`（及连续 `thinking`）按边界聚合成单条完整消息写入 `session.jsonl.zstd`，并自动重建磁盘旧版未聚合日志；
   - **消除 macOS 地图双顶栏**：在保持 Heph Work `54px` macOS 顶栏几何不变的前提下，通过通用 `overlay` `chromeMode: "shared-compact"` 隐藏底层对话工具栏。

### 1.2 非目标与反目标（Non-Goals & Anti-Goals）
以下能力明确写入架构约束，**坚决不做**：
- **不兼容 DSH 私有写入型配置模型**：不读写 `~/.dsh/profiles/.../cordis.patch.yml`（`insert:` 结构），不维护第二套 DSH Profile 状态。
- **不运行原版 `dshmarket` 的 Host 管理路径**：不桥接 `spawn("dsh plugin ...")`、`desktopPnpm`、`HotTree` 热重载或 `SIGTERM` 守护进程自重启（`dshmarket` 仅作为高复杂度前端 UI/Slot 兼容验收样本，插件市场与装卸能力由 Heph Work 原生 Discover + `PluginManager` 提供）。
- **不 1:1 复刻 DSH 全部 70+ 前端原语与未实现模块（如 `ui-dockkit`、异步 Chunk）**：未支持的必需模块/能力明确报错拒绝激活，绝不静默假绿或白屏。
- **不允许插件破坏核心红线**：不允许插件替换 ACP 推理循环、绕过 Worktree 写隔离 / `readonly` 权限 / `DecisionGate` 审批，也不允许第三方插件接管全局主题样式。
- **不把能力白名单误当执行沙箱**：同进程 Node Host 插件仍共享进程权限，本设计严格区分“能力兼容预检”与“来源安全信任”（默认 `--ignore-scripts` + 显式来源展示；OS 级进程沙箱归入后续独立安全专题）。

---

## 2. 备选方案对比与已选路线（Approaches）

| 方案 | 核心做法 | 主要权衡 | 结论 |
|---|---|---|---|
| **完整 Plan A** | 尝试 1:1 翻译 DSH 客户端与 Host 全套运行时（含 `ctx.loader` 写路径、`dshmarket` 原版装卸、`HotTree`） | 工程量极高（18–30+ 人周），被迫长期跟随 DSH `0.1→0.4-alpha` 的私有 Boot/YAML/重启语义，严重拖垮核心演进 | 放弃 |
| **Plan A-Lite + 原生 Discover（已选，全量一体交付）** | 前端在 `@core/dsh-compat` 内做 React 19 单例共享 + 10 个核心 Slot / 13 原语 / 19 图标 / 32 Token 转译；Host 桥接 9 项业务能力；插件市场与装卸由 Heph 原生 Discover + `PluginManager` 掌控 | 既覆盖绝大多数实用 DSH 社区插件（独立 Web、React 槽位、斜杠命令、Skill/MCP/Tool、Action Cards、IM/远程连接器），又将维护面锁在版本化契约内，保持核心架构与 UI 独立 | **采用** |
| **Plan B（纯原生 Discover，不做 React 槽位）** | 只支持独立 Web/iframe 与纯后端插件，完全放弃 DSH React 槽位插件 | 工程量最小，但所有使用 DSH `slots` 绘制设置页/侧栏/聊天卡片的社区插件均无法运行，难以支撑“日常 ADE 广泛复用 DSH 生态”目标 | 放弃 |

---

## 3. 架构红线与模块边界（Constraints）

严格遵守 `AGENTS.md` 架构红线 #1：
```text
packages/protocol · packages/kernel · packages/daemon · packages/ui
                           ▲
                           │ 仅通用扩展缝、命令/插件目录契约与只读前端运行时
                           │
                  plugins/workbench-ui
                           ▲
                           │ 零 DSH / @core/dsh-compat / @deepseek-ai/* 引用
                           │
                   plugins/dsh-compat  ◄── 唯一存放 DSH 专属契约、Slot/原语转译、ESM Peer Hook 与兼容检查的位置
                           ▲
                           │
                 第三方 DSH 社区插件
```
- **清零遗留注释引用**：同步清理 `plugins/workbench-ui/src/client-kernel.ts`（第 78、167–168 行）与 `plugins/workbench-ui/src/routes.ts`（第 3 行）中的 DSH / `@core/dsh-compat` 注释，实现字面级零引用。
- **工程纪律**：禁止在 SQLite 事务内执行外部 I/O（设置持久化、目录拉取、日志重建均在事务外）；全部新增文本输入拦截 CJK IME（`isComposing || keyCode === 229 || key === "Process"`）；全量双语 `zh-CN` / `en`；UI 严守 `@heph/ui`（`rawSelect: 0`、`modalBackdrop: 0`）。

---

## 4. 详细设计

### 4.1 通用内核与 Daemon 扩展（`packages/kernel` + `packages/daemon`，100% DSH 无关）

1. **通用斜杠命令扩展缝 `ctx.commands`**（`packages/kernel/src/seams.ts` + `packages/daemon/src/server.ts`）：
   - 在 `HostContext` 新增 `ctx.commands`（Cordis `CommandRegistryService`，所有注册走可逆 `ctx.effect`）：
     ```ts
     export interface CommandSpec {
       name: string                  // 不含前导 '/'，如 "find-plugin"
       description: string
       usage?: string
       pluginId?: string
       handler(input: {
         args: string
         channelId?: string
         threadId?: string
         workspaceId?: string
       }): Promise<CommandExecutionResult> | CommandExecutionResult
     }
     export interface CommandExecutionResult {
       ok: boolean
       text?: string                 // 纯文本降级展示
       card?: { kind: "command"; name: string; payload: unknown }
       error?: string
     }
     ```
   - Daemon 暴露通用 RPC：`commands.list` 与 `commands.execute`。
   - **前端接线（架构师决策）**：`ChatComposer` 的 `/` 菜单自动合并 `commands.list` 返回的插件命令；当用户选择或输入已注册的 `/command ...` 提交时，不走 `channels.postHumanMessage`（避免把本地插件命令误发给大模型），而是调用 `commands.execute`，若返回 `card` 则通过通用 `MessageRendererSpec` 渲染（或在无自定义卡片时展示结构化文本结果/Toast）。

2. **通用 `PluginAdapter` 扩展与原生 Discover 服务**（`packages/daemon/src/plugin-resolver.ts` + `packages/daemon/src/discover.ts` + `packages/daemon/src/server.ts`）：
   - 扩展 `PluginAdapter` 通用接口（均为可选方法，核心零 DSH 硬编码）：
     ```ts
     export interface CatalogSourceSpec {
       id: string
       name: string
       url: string
       bundled?: boolean
     }
     export interface PluginCompatibilityAssessment {
       level: "supported" | "partial" | "unsupported" | "unverified"
       verified?: boolean
       reason?: string
       missingCapabilities?: string[]
       recommendedSpec?: string
     }
     export interface PluginAdapter {
       id: string
       component: Component
       canAdoptPlugin: (pluginDir: string) => boolean
       defaultCatalogSources?: () => CatalogSourceSpec[]
       inspectCatalogEntry?: (entry: RawCatalogEntry) => PluginCompatibilityAssessment | undefined
       inspectManifest?: (manifest: Record<string, unknown>, context?: { dir?: string }) => PluginCompatibilityAssessment | undefined
       registerRuntimeHooks?: () => void
     }
     ```
   - **默认目录源注入（架构师决策）**：`packages/daemon` 不硬编码任何 DSH URL；默认社区源（如 `https://awesome-dsh-plugin.com/plugins.json`）由 `@core/dsh-compat` 的 `defaultCatalogSources()` 贡献，用户自定义源持久化在 `<homeDir>/plugin-sources.json`。
   - **按需 manifest 预检与缓存**：
     - `plugin.discover` 拉取并归一化各源目录（磁盘缓存 `<homeDir>/cache/plugin-catalog.json`，默认 TTL 1 小时，支持 `refresh: true` 强制刷新与离线降级）；每条先由 `inspectCatalogEntry` 给出初始评估（已实测认证表标记 `verified: true`，其余未检项标 `unverified`）；
     - `plugin.inspectRemote` 在用户点开详情或点击安装前，按需从 npm registry（`https://registry.npmjs.org/<pkg>/latest`）或 GitHub raw 拉取 1–3 KB `package.json`（缓存于 `<homeDir>/cache/plugin-manifests/`），交给所有 adapter 的 `inspectManifest()` 产出准确兼容诊断与缺失能力列表。
   - **安全与稳健安装策略**（`packages/kernel/src/plugin-manager.ts`）：
     - `npm:<pkg>` 安装默认附加 `--ignore-scripts`（架构师决策：防止未知社区包在安装阶段执行 postinstall 脚本）；
     - Discover 安装优先选用 `npm:<pkg>@<version>`；对于用户主动试装的未验证/不兼容插件，**安装保留条目但不假绿**——重启 Daemon 后若激活失败，在「已安装」页准确标红并附带缺失能力/缺失构建产物说明，用户可一键移除。

---

### 4.2 Workbench 通用平台扩展（`plugins/workbench-ui`，100% DSH 无关）

1. **只读 `frontendRuntime` 与主题/语言状态交付**（`plugins/workbench-ui/src/main.tsx`）：
   - `loadClientPlugins()` 传给客户端插件 `apply(ctx, config)` 的对象扩展为：
     ```ts
     export interface ClientFrontendRuntime {
       readonly react: typeof import("react")
       readonly jsxRuntime: typeof import("react/jsx-runtime")
       readonly reactDOM: typeof import("react-dom")
       readonly reactDOMClient: typeof import("react-dom/client")
       readonly ui: typeof import("@heph/ui")
     }
     ```
   - 同时传入 `localeStore`（`"zh-CN" | "en"` 只读 `Store`）、`themeStore`（`"light" | "dark"` 只读 `Store`）与 `resourceUrl: (path: string) => string`（代理 `client.resourceUrl`），不向 `window` 暴露全局 React。

2. **扩展缝 `ctx.ui` 5 项通用增强**（`client-kernel.ts`、`WorkbenchShell.tsx`、`Sidebar.tsx`、`ChatComposer.tsx`、`TurnStream.tsx`、`SettingsPluginsView.tsx`）：
   - **动态标题与自定义图标**：`SettingsPanelSpec`、`SidebarItemSpec`、`InspectorTabSpec` 增加可选 `iconMount?: UiMount`、`getLabel?: () => string`；`SidebarItemSpec` 支持 `mainViewId?: string` 或 `onSelect?: () => void`，点击时安全切到主区视图而非向 `document.body` 裸挂载。
   - **通用 `overlay` 槽位与 `shared-compact` 顶栏（解决 Synapse P1 #2）**：
     - 新增 `OverlaySpec`：`{ id, order?, chromeMode?: "shared-compact" | "full-bleed", active?: Store<boolean>, mount: UiMount }`，同时支持客户端通过 `shellLayout.setChromeMode("default" | "shared-compact")` 声明覆盖层顶栏模式。
     - **macOS `54px` 几何保持不变（架构师决策）**：维持 Heph Work 现有 `8px + 46px = 54px` 顶栏高度（保护 `desktop-shell` 与 `dsh-synapse` 已有 E2E 不回归）；当 `chromeMode === "shared-compact"` 激活时，`WorkbenchShell` / `SheetHeader` / `RightEdgeChrome` 自动隐藏对话专属控件（项目名/线程标题、成员头像堆、Fork/Stop/更多菜单、底部终端、右侧 Inspector 按钮），仅保留 **macOS 红绿灯 + 主侧边栏折叠按钮 + 右上角设置齿轮**，彻底消除双顶栏。
   - **Settings 独立插件分区**：`Settings` 左侧导航渲染通过 `ctx.ui.register("settingsPanel", ...)` 注册的独立分区项（支持排序与 `iconMount`）。
   - **消费 `ComposerActionSpec`**：在 `ChatComposer` 上部工具栏渲染已注册的插件快捷操作按钮，并将 `commands.list` 接入 `/` 命令补全菜单。
   - **通用结果 Renderer**：扩展 `MessageRendererSpec` 支持 `{ match: { kind: "command" | "tool" | "artifact", name: string } | { agentId: string } }`，供聊天流渲染命令/工具结果卡片与只读节点扩展。

3. **Settings → Plugins 原生 Discover 页**：
   - `SettingsPluginsView` 顶部标签扩为：`[ 已安装 | 发现 | MCP 服务 | ACP CLI ]`（中英文双语）；
   - 「发现」页提供：搜索框（CJK IME 防护）、「仅显示兼容插件」筛选开关、分类筛选、索引源管理弹窗（刷新/增删自定义源 URL）、卡片列表（`@heph/ui` `SurfaceCard` + `StatusBadge`，展示版本、来源、已认证/兼容/未验证/不兼容徽章与缺失能力说明、详情抽屉按需触发 `plugin.inspectRemote`、一键安装与重启提示）。

---

### 4.3 `@core/dsh-compat` 完整模块化架构

浏览器侧经独立打包器（esbuild / tsdown）构建为单一无 bare specifier 的 ESM 文件 `dist/client-runtime.js`（维持 Guardrail G1，且从 `frontendRuntime` 复用 React 19 单例，不重复打入 React）：

```text
plugins/dsh-compat/src/
  capabilities/
    catalog.ts          # 版本化能力支持表（11 Module ID、10 Slot、13 原语、19 图标、32 Token、9 Host 服务）
    inspect.ts          # manifest / package.json 静态检查 + 极小已实测认证表（如 dsh-synapse）
    compatibility.ts    # 统一兼容性判定与双语可读诊断文案
  client/
    index.ts            # clientRuntimeComponent 入口
    module-loader.ts    # window.__ModuleLoader__ + factory(require) + <style data-plugin> 清理
    module-registry.ts  # 11 项基线 Module ID 解析（+ /client 后缀别名）
    locale.ts           # ctx.locale (LocaleRuntime) ↔ localeStore
    theme.ts            # ctx.theme (只读，无 setTheme) ↔ themeStore + data-ds-dark-theme
    slots.ts            # ctx.slots (inject/register/priority/order/ownerProps/cleanup) → ctx.ui
    primitives.tsx      # 9 必需 + 4 可选原语适配器（基于 frontendRuntime.ui + 独立 Portal Root）
    icons.tsx           # 19 语义图标（38 新旧拼法，基于 lucide-react + Proxy 安全兜底）
    tokens.css          # 32 个 --dsw-* CSS 变量 → Heph 黑白灰/莫兰迪 Token 映射
    sessions-bridge.ts  # sessions / workspaces / uiWorkspace / uiConversation / layout + Synapse 顶栏模式同步
  host/
    index.ts            # DshCompatPlugin + canAdoptPlugin + defaultCatalogSources + inspectManifest
    esm-peer-hook.ts    # Node module.register() 作用域钩子：为外部 DSH 插件提供离线 clean-room peer
    peers/              # clean-room @deepseek-ai/cordis, @deepseek-ai/schemastery, @deepseek-ai/dsh-settings
    sessions-shim.ts    # 含助手 text_delta/thinking 边界聚合 + 旧日志自动重建（Synapse P1 #1）
    webserver-shim.ts   # HTTP 路由桥接 + 动态 exports["./client"] 静态资产路由
    settings-shim.ts    # ctx.settings 命名空间 JSON 持久化（事务外 I/O）
    commands-shim.ts    # ctx.commands → kernel ctx.commands
    loader-readonly.ts  # ctx.loader 只读运行清单（显式拒绝写入/自重启）
    skills-shim.ts      # ctx.skills.registerProvider → ACP 能力协商注入
    tools-shim.ts       # ctx.tools.register → 受限工具桥接（严守 Worktree/readonly/Gate）
    mcp-shim.ts         # ctx.mcpManager → kernel ctx.mcp
    action-cards-shim.ts # ctx.actionCards → kernel ctx.gates (DecisionGate 人类审批)
```

#### 关键工程决策（已按最佳实践定稿，审阅时可覆写）
1. **离线 Clean-Room Host Peers（无 `@deepseek-ai/*` npm 依赖）**：
   - `@core/dsh-compat` 通过 `PluginAdapter.registerRuntimeHooks()` 注册作用域限定在已接管 DSH 插件目录的 Node ESM 解析钩子（`node:module` `register()`），将外部插件 `import` 的 `@deepseek-ai/cordis`、`@deepseek-ai/schemastery`、`@deepseek-ai/dsh-settings` 重定向至 `plugins/dsh-compat/dist/host/peers/` 下的轻量 clean-room shim。
   - **收益**：不污染 `<homeDir>/plugins/` 磁盘符号链接、离线 CI 100% 可跑、彻底规避 npm optional peer 缺失问题。
2. **放宽 Manifest 接管规则（支持纯前端 / 无 patch DSH 插件）**：
   - `manifest-loader.ts` 不再强制要求每个 DSH 插件同时具备 `dsh.bundle.patch` 与 host `main`：只要 `package.json` 声明 `dsh` 对象，即可按实际情况装载纯 Host、纯 Client（`exports["./client"]` / `dsh.client.entry`）或 Host+Client 双端插件；仍严格拒绝声明了 `main` 但磁盘缺失构建产物的源码包。
3. **助手流式消息聚合与旧日志迁移（Synapse P1 #1）**：
   - `host/sessions-shim.ts` 按 `turnId` 状态机缓存连续 `text_delta`（并独立聚合连续 `thinking`），在命中边界事件（`tool_call`、`tool_result`、`turn.completed`、`turn.failed` 或新消息）时写出**单条**完整 `ASSISTANT_MESSAGE` 到 `session.jsonl.zstd` 并广播 `session/event`，`inheritedCut()` 与 `fork(atSeq)` 基于聚合后的稳定 `seq` 映射计算；
   - 流式生成期间，Synapse 实时预览继续由前端 `uiConversation.binding(id).target('chat')`（`synapse:live-reply`）实时推送，两者互不冲突；
   - 在 `session.jsonl.zstd` 首行 header 中写入格式版本标记（如 `hephLogVersion: 2`），启动回填时检测到旧版无版本标记的碎片日志自动重建，让已有历史对话立即生效。
4. **客户端加载鉴权与样式清理**：
   - `client/index.ts` 加载插件脚本一律经 `config.resourceUrl(spec.scriptUrl)` 附加远程 Daemon 地址与 Bearer 参数；
   - `module-loader.ts` 记录每个插件执行时新增的 `<style data-plugin>` 标签，Fiber 销毁时全量移除，避免热重载或卸载残留样式。
5. **ACP-First 与权限红线守卫**：
   - `skills-shim.ts` / `tools-shim.ts` 注册的 Skill 与受限工具仅对声明支持相应能力的 ACP Agent 暴露，且写操作/破坏性命令一律经过 Heph Work 既有的 `readonly` 拦截、Worktree 写隔离与 `DecisionGate` 审批；
   - `action-cards-shim.ts` 的任何可执行动作必须映射为人类可见可批的 `DecisionGate`，严禁插件绕过人类审批自动执行。

---

## 5. 实施波次与验收标准（Implementation Waves & Acceptance）

虽为全量一体交付，为便于并行开发与逐层验证，按依赖顺序分为 4 个连贯推进波次（Wave 1→4 连续交付，不拆成半成品发布）：

- **Wave 1（通用底座 + 装载与 Synapse P1）**：
  - `packages/kernel` + `packages/daemon`：`ctx.commands`、`PluginAdapter` 扩展、Discover 目录与按需 manifest 预检 RPC、`npm --ignore-scripts`；
  - `plugins/workbench-ui`：`frontendRuntime`、5 项 `ctx.ui` 通用增强（含 `shared-compact` 顶栏与 `/` 命令集成）、清零 3 处 DSH 注释、Settings → Plugins 原生「发现」页；
  - `plugins/dsh-compat/src/host/`：流式消息聚合 + 旧日志自动重建、`exports["./client"]` 动态解析、放宽纯前端/无 patch 接管、ESM Peer Hook。
- **Wave 2（`@core/dsh-compat` 客户端转译核心）**：
  - `module-loader`（`factory(require)` + React 19 单例 + 样式清理）、`module-registry`（11 基线模块）、`locale`、`theme`、`tokens.css`（32 `--dsw-*` 映射）、`icons.tsx`（19 语义 / 38 别名）、`primitives.tsx`（9 必需 + 4 可选 `@heph/ui` 原语 + 独立 Portal Root）、`slots.ts`（10 个 Slot 转译与 `priority`/`order` 裁决）。
- **Wave 3（`@core/dsh-compat` 全量 Host 业务契约）**：
  - `settings-shim`、`commands-shim`、`loader-readonly`、`skills-shim`、`tools-shim`、`mcp-shim`、`action-cards-shim` 与 `capabilities/` 版本化检查矩阵。
- **Wave 4（端到端验证、打包与实机 Computer Use 复测）**：
  - 离线确定性 E2E 夹具（覆盖 10 个 Slot、React 19 Hooks/Portal、斜杠命令 + `commandview`、Skill/Tool/MCP/ActionCard、Discover 搜/预检/装/报红卸载）；
  - 可选缓存 `dshmarket 1.89.1` 客户端 `client/client.js` 在受控只读 Stub Host 下的真实挂载验证（不运行其破坏性 Host 写路径）；
  - 真实 `dsh-synapse` 黄金用例 + macOS 打包安装 + Computer Use 实测验证（确认无流式碎片、无双顶栏、Discover 正常可用）。

### 验收硬指标
1. `pnpm lint`、`pnpm typecheck`、`pnpm check:boundaries`（0 违规且核心/非兼容插件零 DSH 注释）、`pnpm check:ui`（`rawSelect: 0`、`modalBackdrop: 0`）全绿；
2. 全量单测与 Playwright E2E（含 `desktop-shell`、`dsh-synapse`、`plugin-install-proof` 及新增 Discover + React-Slot + Host-Contracts E2E）100% 通过；
3. 实机 macOS `Heph Work.app` Computer Use 验证通过：
   - Synapse 详情消息完整无碎片、macOS 地图无双顶栏、红绿灯/侧栏/会话同步无回归；
   - 原生 Discover 页可搜索、按需预检兼容状态、一键安装与失败准确报红；
   - React 槽位插件共享 React 19 单例、浅深主题同步、无控制台双 React 报错。

---

## 6. 留给实现阶段自主决定的细节（Left to the Builder）
- `plugins/dsh-compat/dist/client-runtime.js` 选用 esbuild 还是 tsdown 构建（满足单文件无 bare specifier 且外部复用 `frontendRuntime` 即可）；
- Discover 目录缓存与 manifest 缓存的具体过期策略与并发限流数；
- `Menu` 原语内部子菜单与键盘焦点管理实现细节；
- 各 Wave 内部并行拆分子任务与测试夹具文件排布。

---

## 附录 A：DSH 精确兼容契约表（供 Builder 直接规划）

### A.1 客户端 11 项基线 Module ID（含去 `/client` 后缀别名）
| Module ID | 处理方式 |
|---|---|
| `react` | 透传 `frontendRuntime.react`（React 19 单例） |
| `react/jsx-runtime` | 透传 `frontendRuntime.jsxRuntime` |
| `react-dom` | 透传 `frontendRuntime.reactDOM` |
| `react-dom/client` | 透传 `frontendRuntime.reactDOMClient` |
| `@deepseek-ai/cordis` | 受限客户端 Cordis 兼容子集 |
| `zod` | 兼容版 Zod 导出 |
| `@tanstack/react-virtual` | 共享 `frontendRuntime.react` 的虚拟列表（若打包或按需提供） |
| `@deepseek-ai/dsh-client-store` | `Store` / `useStore` 适配器 |
| `@deepseek-ai/dsh-client-ui-slots` | Slot 辅助与类型导出 |
| `@deepseek-ai/dsh-client-ui-primitives` | `@heph/ui` 原语 + 19 语义图标适配器 |
| `@deepseek-ai/dsh-client-ui-dockkit` | **显式不支持**（抛出结构化不兼容诊断） |

### A.2 客户端 10 个支持 Slot 与映射关系
| DSH Slot | `SlotKind` | 映射到 Heph Work `ctx.ui` / 行为 |
|---|---|---|
| `settings.section` | `list` | `ctx.ui.register("settingsPanel", ...)`（独立 Settings 左侧导航项，传入 `{ t, preferredSubsectionId, renderFactorySlot }`） |
| `settings.section.icon` | `keyed` | 关联同 `id` 的 `settingsPanel.iconMount` |
| `sidebar.panellist` | `list` | `ctx.ui.register("sidebarItem", ...)`（`slots.ts` 内完成 `priority`/`order` 裁决，点击联动 `nav.setMainView`） |
| `main` | `keyed` | `ctx.ui.register("mainView", ...)` |
| `shell.overlay` | `list` | `ctx.ui.register("overlay", ...)`（独立容器 + Portal Root + `chromeMode`） |
| `sidebar.right.pane.tab` | `list` | `ctx.ui.register("inspectorTab", ...)` |
| `conversation.chat.commandview` | `keyed` | `ctx.ui.register("messageRenderer", { match: { kind: "command", name: key } })` |
| `tool.call.toolview` | `keyed` | `ctx.ui.register("messageRenderer", { match: { kind: "tool", name: key } })` |
| `conversation.input.dock` | `list` | `ctx.ui.register("composerAction", ...)` |
| `conversation.chat.node` | `list`/`keyed` | `ctx.ui.register("messageRenderer", ...)`（受限只读扩展节点） |

### A.3 13 个 UI 原语（9 必需 + 4 可选）与 `@heph/ui` 映射
- **必需（9）**：`Menu`（基于 `DropdownMenu` 增强子菜单/多选/footer/受控/独立 Portal）、`DisclosureRow`（基于 `SettingsRow` + 折叠）、`Tooltip`（`@heph/ui` `Tooltip`）、`Toast`（桥接 `Toaster`）、`Button`（`@heph/ui` `Button`）、`Input`（`@heph/ui` `Input` + IME）、`Pill`（`StatusBadge`/胶囊按钮）、`StateDot`（状态圆点）、`Modal`（基于 `@heph/ui` `Dialog` + 独立 Portal Root）。
- **可选（4）**：`Tag`、`Switch`（`@heph/ui` `Switch`）、`Checkbox`、`MenuItemButton`。

### A.4 19 种语义图标（38 个导出别名 → `lucide-react`）
同时导出新版 `*Regular` 与旧版尺寸后缀名（`*14` / `*16`），未知图标通过 `Proxy` 告警并降级为空占位：
- `IconCheckOutline{Regular,16}` → `Check`
- `IconChevron{Down,Left,Right,Up}Outline{Regular,14}` → `Chevron{Down,Left,Right,Up}`
- `IconCloseOutline{Regular,16}` → `X`
- `IconCodeOutline{Regular,16}` → `Code`
- `IconCopyOutline{Regular,16}` → `Copy`
- `IconCordisPluginOutline{Regular,14}` → `Puzzle`
- `IconDownloadOutline{Regular,16}` → `Download`
- `IconFolderOpen{Regular,16}` → `FolderOpen`
- `IconFullscreenOutline{Regular,16}` → `Maximize`
- `IconLinkOutline{Regular,14}` → `Link`
- `IconLoadingOutline{Regular,16}` → `LoaderCircle`（带旋转）
- `IconQuestionOutline{Regular,14}` → `CircleHelp`
- `IconRefreshOutline{Regular,14}` → `RefreshCw`
- `IconSearchOutline{Regular,16}` → `Search`
- `IconSparkle{Regular,16}` → `Sparkle`
- `IconWarningOutline{Regular,16}` → `TriangleAlert`

### A.5 32 个 `--dsw-*` CSS Token 映射（作用于 `[data-compat-surface]` 与 Portal Root）
- **背景（6）**：`--dsw-alias-bg-base` / `bg-layer-1` / `bg-layer-2` / `bg-layer-3` / `bg-module-platform` / `bg-overlay` → `--bg-canvas` / `--bg-surface` / `--bg-tray` / `--bg-elevated` / `--bg-backdrop`
- **边框（4）**：`--dsw-alias-border-l1` ~ `l4` → `--border-hairline` / `--border-subtle` / `--border-strong`
- **品牌/交互（4）**：`--dsw-alias-brand-primary` / `button-primary-fill` / `interactive-bg-hover` / `link` → `--m-violet` / `--ink-primary` / `--bg-hover` / `--m-slate`
- **文字（5）**：`--dsw-alias-label-primary` / `label-primary-foreground` / `label-secondary` / `label-tertiary` / `label-dimmed` → `--ink-primary` / `--bg-surface` / `--ink-secondary` / `--ink-muted` / `--ink-faint`
- **设置卡片（2）**：`--dsw-alias-settings-card-fill` / `settings-card-stroke` → `--bg-surface` / `--border-hairline`
- **状态色（6）**：`--dsw-alias-state-business-primary` / `error-primary` / `success-primary` / `success-tertiary` / `warn-primary` / `warn-tertiary` → 莫兰迪语义色板（`--m-slate` / `--m-rose` / `--m-moss` / `--m-ochre` 及低透明底色）
- **圆角与阴影（5）**：`--dsw-radius-{sm,md,lg,xl}` + `--dsw-shadow-lv1` → `--r-{sm,md,lg,xl}` + `--shadow-hairline`

### A.6 客户端核心 Context 服务与 Host 9 项服务
- **Client `moduleCtx`**：`effect`、`inject`、`on`、`locale`（`register`/`bind`/`getLocale`/`getSnapshot`/`subscribe`/`resolveText`）、`theme`（只读 `getSnapshot`/`subscribe` + `theme/change`）、`slots`（`inject`/`register`/`entries`/`entriesOfSlot`/`subscribe`）、`sessions`、`workspaces`、`uiWorkspace`、`uiConversation`、`layout`（`toggleSidebar`/`panelInfo`/`selectPanel`）、`settings`（经 RPC 读写本插件命名空间配置）。
- **Host 服务（9）**：`webServer`、`sessions`、`settings`、`commands`、只读 `loader`（`entries()`）、`skills`（`registerProvider`）、`tools`（受限 `register`）、`mcpManager`（桥接 `ctx.mcp`）、`actionCards`（桥接 `ctx.gates`）。
