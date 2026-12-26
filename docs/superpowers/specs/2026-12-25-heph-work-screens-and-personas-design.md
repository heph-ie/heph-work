# Heph Work v2：Project-First 团队心智、Notion 双层头像与全屏工作台页面体系 — 设计文档

> **状态**：已完成独立 builder check 复核并收口，待用户批准后制定分阶段实施计划
> **日期**：2026-12-25
> **关联基线**：[2026-12-24-heph-work-v2-design.md](file:///Users/terenceliu/Downloads/development/codeg/docs/superpowers/specs/2026-12-24-heph-work-v2-design.md)

---

## 1. 意图与产品心智（Intent & Mental Model）

在上一版 workbench 完成纯净黑白灰基础壳体与回合生命周期修复后，本轮设计解决**产品信息架构与视觉完整度**两个根本问题：

1. **回归真实工作心智：`1 Project = 1 Folder (Workspace)`**
   - 用户不是围绕抽象的 CLI 引擎列表或手动建 `#channel` 工作，而是像在 `codeg` 里打开一个个 `Folder`（项目目录）一样干活。
   - **单击 Project**：直接进入该项目的团队主协作流（`✦ Main`），随时 `@不同角色` 协同。
   - **展开 Project**：直观看到该项目下的全部会话（Threads）——包括并发 `@多名 writer` 自动派生的独立 Worktree 子任务、手动新开/Logical Fork 的专题 Thread，以及和某位角色的 1v1 会话。
   - **底层零破坏**：继续保留 `Workspace → Channel → Thread → Turn` 事件溯源模型与 `Channel.leadAgentId NOT NULL` 不变量，仅在 UI 层消除强制用户管理 `#channel` 的心智负担，确保 `dsh-synapse` 兼容层顺利延续；仅在侧栏树选择器变更处同步更新对应 UI/E2E 断言。

2. **全局角色库 + 项目级独立 Prompt + Notion 双层头像**
   - 同一个 Project 里可以有多个底层跑同一 ACP 引擎的角色（例如两个都是 `claude-code`，分别是 `Architect` 与 `Reviewer`），每个人都有**独特的名字、职责描述、项目专属 `systemPrompt`、权限策略与 Notion 手绘风头像**。
   - **全局角色库（`agent_templates`）**：跨项目复用固定梦之队模板。
   - **项目独立实例（`agent_profiles`）**：从全局模板拉入项目时**独立拷贝一份快照**；在项目内修改 `systemPrompt`、头像、权限或角色绝不影响全局模板或其他项目。也支持直接新建项目专属角色、或将调好的项目角色一键存回全局库。
   - **双层身份头像（Notion 手绘肖像 + 右下角 ACP 官方品牌角标）**：默认离线内置 CC0 开源 `@dicebear/notionists` 生成黑白手绘肖像 + 8 种柔和莫兰迪底色（贴合 `faces.notion.com` 风格与 90% 黑白灰美学），同时支持直接上传从 `https://faces.notion.com` 导出的 PNG/JPEG/WEBP/SVG 图片；头像右下角统一叠加对应 CLI 的官方品牌 SVG 小角标（`AgentIcon`）。

3. **完整页面体系（9 张核心工作台页面）**
   - 将真正服务于本地多 Agent 协作的 9 张页面收口进 `App Shell Inset` + `< Settings` 二级侧栏骨架，零虚假 KPI、零硬编码科研业务。

---

## 2. 目标、非目标与反目标

### Goals
- 完成 Project-First 可展开侧栏（`Needs you` / `Tasks` / `Agents` / 可展开 `Projects` 树 / 底部 `daemon-chip` + `⚙` + 主题切换）。
- 落地 SQLite `v2` 迁移（`agent_templates` 表 + `agent_profiles` 扩展字段 + 归档语义与局部唯一索引），并完整支持远程 Daemon 事件同步。
- 实现角色 `systemPrompt` 首轮与重建会话时自动注入（带 XML 边界转义），变更 Prompt 时仅重置空闲会话句柄，不中断运行中回合。
- 落地双层 `AgentAvatar` 组件与离线/上传头像端点（含严格安全头），支持 `faces.notion.com` 导出图上传。
- 分 3 个独立可验收里程碑（M1 → M2 → M3）落地全部 9 张工作台页面。

### Non-Goals（明确不做）
- 不引入 `CRM`、`Analytics`、`Billing`、`Teams/SSO`、`Mail`、`Schedule`、`Memory`、`Evals`、`Agent / HQ` 里的虚假费用/收益/Token 折线图。
- 不做假“技能市场”或伪造插件商店；`Plugins & MCP & ACP CLIs` 仅展示真实加载状态与本机 CLI 探测结果。
- 不把科研与算力业务（Zotero、实验追踪、Next-Hephaestus Compute 等）硬编码进底座，继续留给二期插件挂载 5 个标准扩展缝。
- 不删除底层 `channels` 表，不破坏 `Channel.leadAgentId NOT NULL` 与 `@core/dsh-compat` 契约。

### Anti-Goals（红线，沿用 `AGENTS.md`）
- 核心包与非兼容插件绝不引用 `@core/dsh-compat` 或 `@deepseek-ai/*`。
- 多 `writer` 并发写入必须自动派生独立子 Thread + 独立 Git Worktree，绝不共享可写目录。
- `<quoted_room_history>` 栅栏、`maxAutoHops = 5`、`handedOff` 幂等、人类 Stop 截断链、`systemPrompt` 边界转义全部严格保持。
- 严格遵循 **90% 纯净黑白灰 + `0.5px` 发丝影 + 18 色莫兰迪语义色板 + `Inter`/`JetBrains Mono` + 仅 `zh-CN`/`en` 双语 + 所有 `<input>`/`<textarea>` 守卫 CJK IME 回车（`isImeCompositionKey`）**。
- 单人本地优先 + Bearer Token 鉴权，不把敏感环境变量或 `daemon.token` 暴露给 UI。

---

## 3. 架构路线对比与选型

| 方案 | 概述 | 权衡 | 结论 |
| :--- | :--- | :--- | :---: |
| **方案 1（已拍板）：SQLite v2 扩展（全局 `agent_templates` + 项目独立 `agent_profiles`）+ Project-First UI** | 保留 `Workspace → Channel → Thread` 引擎；新增 `agent_templates` 表并扩展 `agent_profiles` 承载 `templateId`、`avatar`、`systemPrompt`、`archivedAt`；UI 以 Project（Folder）为一级导航，展开显示全部 Thread。 | 一次干净的 schema v2 迁移与侧栏/路由重构，支持远程 Daemon 与事件溯源同步，完全保留既有协作护栏与 `dsh-synapse` 兼容层。 | **采用** |
| 方案 2：全局角色库存本地 JSON 文件 | 不建表，写 `~/.heph-work/templates.json`，项目侧仍只改 `agent_profiles`。 | 少一张表，但在远程 Daemon 模式与多端同步下裂成两套真相源，违背事件溯源纪律。 | 放弃 |
| 方案 3：删除 `channels` 表，强绑定 `1 Project = 1 Thread` | 重写 `packages/store`、`channel-bus`、`dsh-compat`。 | 改动面放大 5 倍，且失去未来多专题房扩展弹性。 | 放弃 |

---

## 4. 数据模型、Schema v2 迁移与后端契约

### 4.1 头像与角色类型（`packages/protocol/src/entities.ts`）

```ts
export const MorandiAvatarToneSchema = z.enum([
  "violet",    // #686789 柔和浅底 rgba(104,103,137,0.16)
  "blush",     // #ECCED0 藕粉
  "almond",    // #E8D3C0 杏仁米
  "parchment", // #E5E2B9 羊皮纸
  "teal",      // #789798 矿物青浅底
  "moss",      // #7A8A71 苔绿浅底
  "steel",     // #9FABB9 钢灰蓝浅底
  "greige",    // #BEB1A8 暖灰驼浅底
])
export type MorandiAvatarTone = z.infer<typeof MorandiAvatarToneSchema>

export const AgentAvatarSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("notionists"),
    seed: z.string().min(1).max(120),
    bgTone: MorandiAvatarToneSchema,
  }),
  z.object({
    kind: z.literal("uploaded"),
    avatarId: z.string().regex(/^[a-f0-9]{32}$/),
    mimeType: z.enum(["image/png", "image/jpeg", "image/webp", "image/svg+xml"]),
    bgTone: MorandiAvatarToneSchema.optional(),
  }),
])
export type AgentAvatar = z.infer<typeof AgentAvatarSchema>

export const AgentTemplateSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  providerId: z.string().min(1),
  description: z.string().optional(),
  systemPrompt: z.string().optional(),
  avatar: AgentAvatarSchema.optional(),
  role: AgentRoleSchema,
  permissionPolicy: PermissionPolicySchema,
  hostToolsPolicy: HostToolsPolicySchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type AgentTemplate = z.infer<typeof AgentTemplateSchema>
```

`AgentProfileSchema` 新增可选字段（保持旧数据平滑兼容）：
- `templateId: z.string().min(1).optional()`（仅记录来源，不建立运行时联动）
- `avatar: AgentAvatarSchema.optional()`（缺失时前端确定性回退 `{ kind: "notionists", seed: agent.name, bgTone: hashTone(agent.id) }`）
- `systemPrompt: z.string().optional()`（项目专属职责提示词，独立于全局模板）
- `updatedAt: z.string().optional()`
- `archivedAt: z.string().optional()`

### 4.2 SQLite 迁移 v2（`packages/store/src/migrations.ts`）

因为现有 `agent_profiles` 带有 `UNIQUE (workspace_id, name)`，而归档后允许项目重新添加同名新角色，迁移 v2 使用 `CREATE TABLE agent_profiles_v2` 重建或关闭外键重命名迁移（**必须在 `PRAGMA foreign_keys = OFF` 外部或在无冲突表重建事务内完成，并在提交前校验 `PRAGMA foreign_key_check`**）：

```sql
CREATE TABLE agent_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  provider_id TEXT NOT NULL,
  description TEXT,
  system_prompt TEXT,
  avatar TEXT,
  role TEXT NOT NULL CHECK (role IN ('writer', 'readonly')),
  permission_policy TEXT NOT NULL
    CHECK (permission_policy IN ('ask', 'accept_edits', 'full_access')),
  host_tools_policy TEXT CHECK (host_tools_policy IN ('host', 'agent')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 扩展 agent_profiles：新增 template_id / avatar / system_prompt / updated_at / archived_at
-- 并将原 UNIQUE (workspace_id, name) 替换为局部唯一索引：仅对未归档角色强制项目内重名唯一。
ALTER TABLE agent_profiles ADD COLUMN template_id TEXT REFERENCES agent_templates(id) ON DELETE SET NULL;
ALTER TABLE agent_profiles ADD COLUMN avatar TEXT;
ALTER TABLE agent_profiles ADD COLUMN system_prompt TEXT;
ALTER TABLE agent_profiles ADD COLUMN updated_at TEXT;
ALTER TABLE agent_profiles ADD COLUMN archived_at TEXT;

CREATE UNIQUE INDEX idx_agent_profiles_active_name
  ON agent_profiles(workspace_id, name)
  WHERE archived_at IS NULL;

-- 支撑安全的会话边界刷新（避免 mid-gate 清空 acp_session_id 破坏 Stop 查找）
ALTER TABLE member_sessions ADD COLUMN needs_session_reset INTEGER NOT NULL DEFAULT 0 CHECK (needs_session_reset IN (0, 1));
ALTER TABLE member_sessions ADD COLUMN applied_persona_hash TEXT;
```

> **实现注意**：SQLite 无法直接 `DROP` 内联表级 `UNIQUE (workspace_id, name)` 约束，因此 Migration v2 必须通过标准的 12 步表重建（在事务外临时关闭外键、创建 `agent_profiles_new` 去掉内联 `UNIQUE`、拷贝旧行、`DROP TABLE agent_profiles`、`ALTER TABLE agent_profiles_new RENAME TO agent_profiles`、重建 `idx_agent_profiles_active_name`、`PRAGMA foreign_key_check`、恢复外键）完成。

- **归档不硬删**：`turns`、`messages`、`member_sessions` 均引用 `agent_profiles(id)` 以保证事件溯源完整。移除项目成员时执行 `agent.archive`：
  1. 校验该角色不是任何非 DM `channel` 的当前 `leadAgentId`（否则报错要求先切换 Lead）。
  2. 将该角色从所有非 DM `channel_members` 移除（若在某 DM `channel` 中作为唯一成员，历史 DM 仍可读但在活跃侧栏折叠）。
  3. 设置 `archived_at = now()`，释放活跃名字唯一槽位。
  4. 活跃列表、`@mention` 自动补全和 `Team` 成员卡片默认过滤 `archivedAt !== undefined`，但历史消息仍正常渲染该角色的姓名、头像与旧角标。
  5. 现有硬删除命令 `agent.remove` 仅保留给**零引用记录**（如测试清理），若被历史消息/回合引用则返回明确错误提示改用 `agent.archive`。
- **不自动向数据库灌种子行**：Daemon 启动不自动写入内置角色模板，保证测试和无头环境干净；默认推荐角色（`Architect` / `Builder` / `Reviewer` / `Researcher`）作为前端 UI 的可选一键推荐卡出现在 Onboarding 与 `New agent` 弹窗中。

### 4.3 领域事件与 RPC 契约

延续 `packages/protocol/src/events.ts` 的快照信封规范；全局模板事件使用 `workspaceId: "*"`：

- 新增 `StoreDomainEventSchema` 成员：
  - `workspace.updated`（`{ workspace: WorkspaceSchema }`）
  - `agent_template.created`（`{ agentTemplate: AgentTemplateSchema }`）
  - `agent_template.updated`（`{ agentTemplate: AgentTemplateSchema }`）
  - `agent_template.deleted`（`{ agentTemplateId: z.string().min(1) }`）
- 复用既有事件（保持客户端 reducer 语义干净无歧义）：
  - `agent_profile.updated`（`agent.update` 与 `agent.archive` 均发出此事件，`agent.archive` 快照携带 `archivedAt`；客户端 `stores.ts` 对 `agent_profile.updated` 执行 upsert，历史消息头像与名称在归档瞬间仍保持可见，不因 `removeById` 消失）
  - `agent_profile.removed`（仅用于真正的无引用硬删除 `agent.remove`，保持既有 `stores.test.ts` 断言不变）
- 新增/扩展 Daemon RPC（`packages/daemon/src/server.ts` 及插件）：
  - `workspace.update`：`{ workspaceId, name }`（v1 仅支持重命名，不支持就地修改 `rootPath` 以免破坏既有 Worktree/Checkpoint 绑定；换目录请新建 Project）
  - `agentTemplate.list` / `agentTemplate.create` / `agentTemplate.update` / `agentTemplate.delete`
  - `agent.create`：扩展支持 `templateId?`, `avatar?`, `systemPrompt?`（当传入 `templateId` 且未显式覆盖字段时，服务端从模板读取快照写入，但仍保持后续完全独立）
  - `agent.update`：`{ agentId, name?, providerId?, description?, systemPrompt?, avatar?, role?, permissionPolicy?, hostToolsPolicy? }`；**当 `systemPrompt`、`providerId`、`role`、`permissionPolicy`、`hostToolsPolicy` 任一影响会话绑定的字段发生变化时，同一事务内将该项目下该角色所有 `member_sessions.needs_session_reset` 置为 `1`**（绝不中途清空 `acp_session_id`，确保 `running` / `waiting_gate` 回合的 `Stop` 取消查找仍然准确命中活跃句柄，待下一回合启动边界再重建会话）
  - `agent.archive`：`{ agentId }`
  - `channel.addMember` / `channel.removeMember` / `channel.reassignLead`（包装现有 `store.channels.*` 方法）
  - `worktree.create`：在 `@core/worktree` 暴露手动为新 Thread 创建独立 Worktree 的 RPC（`baseRef` 默认 `"HEAD"`；非 Git 目录返回明确错误）
  - `worktree.status` / `worktree.remove`：在 `@core/worktree` 暴露脏状态检查（`dirty` / 未提交文件数 / 是否存在活跃 `running` 或 `waiting_gate` 回合）与 DB-first 安全删除 RPC（有活跃回合时阻止删除，有未提交改动时由 UI 二次确认后才执行移除）
  - `gate.list`：`{ workspaceId?, status?: "pending" | "resolved" | "cancelled" | "all", limit?: number }`（按 `created_at DESC` 返回，默认 `limit = 100`，支撑 `Needs you` 的 `Open / Resolved` 视图与 `Permissions` 审计历史）
  - `DecisionGate` 选项与答复契约（`packages/protocol/src/entities.ts`）：
    - `GateOptionSchema = z.union([z.string().min(1), z.object({ label: z.string().min(1), value: z.string().min(1).optional(), description: z.string().optional() })])`（读取端统一归一化为 `{ label, value, description? }`，兼容既有字符串数组）。
    - `question` 决议：`{ outcome: "answered", optionIndex?, value?, note? }`；`permission` 决议：`{ outcome: "approved" | "rejected", note? }`。
  - `acp.probePresets`：注册在 `@core/acp-runtime`，基于 `which`/`where` 快速探测 `BUILT_IN_PRESETS`（**绝不执行 `npx` 联网下载**），返回：
    ```ts
    Array<{
      id: string
      label: string
      available: boolean
      channel: "binary" | "npx" | "uvx" | "missing"
      command?: string
    }>
    ```
    注：对于仅命中 `npx` 的预设（如本地无全局 `claude-code-acp` 二进制），标记 `channel: "npx"`、`available: true` 并附带提示，让 UI 区分“本地原生已安装”与“需通过 npx 启动”。
  - `agent.list` 默认过滤已归档角色；新增可选参数 `{ workspaceId, includeArchived?: boolean }`，前端初始化传 `includeArchived: true` 以便历史消息正确渲染旧成员头像，UI 选择器按 `!agent.archivedAt` 过滤。

### 4.4 头像上传与读取端点（`packages/daemon/src/server.ts`）

- `POST /api/avatars`（沿用 Bearer Token 鉴权）：
  - 上限 **512 KB**，支持 `multipart/form-data` 或原始二进制 + `Content-Type`。
  - 仅接受 `image/png`、`image/jpeg`、`image/webp`、`image/svg+xml`（以魔数/类型双重校验；SVG 拒绝空文件或超限）。
  - 生成 32 位随机 hex `avatarId`，落盘 `<homeDir>/avatars/<avatarId>.<ext>`，返回 `201 { avatarId, mimeType, size }`。
- `GET /api/avatars/:id`（Bearer Header 或会话 Cookie 鉴权）：
  - 严格正则校验 `id` 为 `/^[a-f0-9]{32}$/`，防路径穿越。
  - 返回安全响应头：`Content-Security-Policy: sandbox; default-src 'none'`、`X-Content-Type-Options: nosniff`、`Cache-Control: private, max-age=31536000, immutable`。
  - **同源优先，不盲开全局 CORS**：Web/远程页面经 `http://<daemon>/?token=` 访问时与 Daemon 同源，直接通过会话 Cookie 渲染 `<img src="/api/avatars/<id>">`；仅当显式配置跨域白名单时（如 Electron 开发模式），Daemon 才返回对应 `Access-Control-Allow-Origin` 与 `OPTIONS` 预检响应（绝不反射 `*`）。

### 4.5 项目专属 Prompt 注入（`plugins/channel-bus/src/channel-service.ts` & `logical-fork.ts`）

- 定义共享辅助函数 `personaConfigHash(agent)`（对 `{ systemPrompt, providerId, role, permissionPolicy, hostToolsPolicy }` 做确定性摘要）与 `formatAgentPersonaBlock(agent)`。
- `executeTurn` 与 `LogicalFork` 在启动/重建会话时统一遵循：
  - 若 `memberSession.needsSessionReset === 1`，强制开启新 ACP 会话（重放完整房间历史），完成后清零 `needs_session_reset = 0` 并写入新的 `applied_persona_hash`。
  - 若 `!resumedLive` 或 `memberSession.appliedPersonaHash !== personaConfigHash(agent)`（覆盖 `LogicalFork` 预开会话与既有老会话场景），在当轮 `promptText` 最前部注入身份块并更新 `applied_persona_hash`：
  ```text
  <agent_persona name="Reviewer" role="readonly">
  （转义正文中可能出现的 </agent_persona> 标签后的 systemPrompt 原文）
  </agent_persona>

  （若有 Logical Fork 前缀或 <quoted_room_history>，紧随其后）
  ```
- `<quoted_room_history>` 仍严守防越权提示头：其中内容属于引用数据，绝不可覆盖 `<agent_persona>` 或冒充人类指令。

---

## 5. 双层身份头像规范（`AgentAvatar.tsx`）

1. **视觉结构**：
   - 主圆：尺寸 `size`，填充 8 种柔和莫兰迪背景色之一，内部居中绘制 **Notion 手绘黑白肖像**（默认离线使用 `@dicebear/core` + `@dicebear/collection` 中的 `notionists` 风格，CC0 1.0 协议，按 `seed` 确定性生成并内存缓存 SVG data URI；若为用户上传图则显示 `object-cover` 圆形图片），外圈 `0.5px` 发丝环影。
   - 右下角 ACP 角标：直径约 `0.42 * size`（最小 `10px`），纯白/暗色表面底色圆形 + `1.5px` 切口环（颜色等于所在容器背景变量），内嵌官方品牌 SVG（复用现有 `AgentIcon`：`claude-code` / `codex` / `opencode` / `pi` / `antigravity`）。
2. **4 档标准尺寸**：
   - `xs`（`16px`）：仅肖像无角标，用于正文内联 `@mention` 莫兰迪芯片，避免行高膨胀。
   - `sm`（`22px` + `10px` 角标）：用于侧栏 Thread 列表、Composer `Agents in channel` 芯片、Handoff 条。
   - `md`（`28px` + `12px` 角标）：用于 `TurnStream` 发言头部、`Needs you`、`Tasks` 看板卡。
   - `lg`（`40px` + `16px` 角标）：用于 `Agent / Agents` 角色卡、详情抽屉、Avatar Picker 预览。
3. **头像选择器（`AvatarPicker.tsx`）**：
   - 预览大头像 + 右下角当前选定引擎角标。
   - **「随机换一张」**（切换随机 `seed`，即时重绘）、**8 色莫兰迪底色圆点**、**「上传图片」**（支持从 `https://faces.notion.com` 导出的 PNG/SVG/WEBP，调用 `POST /api/avatars`）、以及外链辅助按钮 `faces.notion.com ↗`。

---

## 6. 导航骨架与 9 张页面规格

### 6.1 导航骨架：`App Shell Inset` + `< Settings` 二级侧栏

```text
主导航模式（默认，238px 可收起）                 Settings 模式（点击左下角 ⚙ 切换）
────────────────────────────────────           ────────────────────────────────────
[H] Heph Work                    [◧]           [< Back to app]                  [◧]
[ Search…                    ⌘K ]             [ Search…                    ⌘K ]

○ Needs you                       2            Preferences
◫ Tasks                           3            Workspaces & Worktrees
◎ Agents                          5            Permissions
                                               Plugins & MCP
Projects                        2 +            Daemon
▾ 📁 heph-work                  ● 1 +
    ✦ Main               Lead: Builder
    ├─ [头像+Codex] Fix auth    Run
    ├─ [头像+Claude] 架构评审   Done
    └─ [头像+Opencode] 1v1      Idle
▸ 📁 paper-draft            3 agents
────────────────────────────────────           ────────────────────────────────────
● local · :8787             ⚙   ☾              ● local · :8787             中|EN ☾
```

- **Project → 主协作房与旧数据兼容规则**：
  - UI 中的一个 `Project` = 一条 `Workspace`。
  - 其隐式主协作房（`✦ Main`）解析为该 `workspaceId` 下第一条 `kind === "channel"` 的记录；若某历史 `Workspace` 只有 `kind === "dm"` 没有群聊频道，首次打开主房且成员非空时自动创建主协作房（不向 DB 塞无成员频道）。
  - 若历史库/插件创建了第 2 条及以上 `kind === "channel"`，它们保留在展开后的 Project 树中（带 `#` 前缀），不隐藏不丢失；但 UI 的 `+` 新建入口聚焦于「新建任务 Thread / 1v1 会话」，不再强推手工新建 `#channel`。
  - 既有 `kind === "dm"` 的通道不再作为独立顶层 `Agents (DM)` 列表出现，而是归入其所属 `Project` 展开树下的 `1v1` 会话行（以该角色的 `AgentAvatar sm` 展示）；**从全局库拉入角色时懒创建 DM 通道**（仅在首次点开 1v1 时创建，避免无谓污染侧栏）。路由 `{ kind: "dm", channelId, threadId? }` 支持多条 1v1 Thread，缺省仍显示最新一条。
  - **测试选择器衔接**：默认展开项目数 `<= 3`（否则默认展开当前活跃项目）；保留 `nav-channel-*`、`nav-agent-*`、`thread-tab-*` 语义并在 M1 同步更新受侧栏结构调整影响的 `workbench-ui.test.tsx` 与 `multi-agent-workbench.e2e.test.ts` 选择器。
- **侧栏「+」操作**：
  - `Projects +`：打开创建 Project 弹窗（选文件夹路径 + 名称 + 从全局库勾选初始角色并指定 Lead）。
  - Project 行右侧 `+`：快速新建任务 Thread（可选独立 Worktree，`baseRef` 默认 `HEAD`；非 Git 目录禁用 Worktree 开关并提示改走单写锁）或与某个项目角色开启新 1v1 会话。
- **底部栏**：`daemon-chip`（点击直达 Settings/Daemon）、`⚙`（切入 `< Settings` 二级侧栏）、`☾`（主题切换；`中 / EN` 语言切换收口在 `Settings / Preferences` 与 `⌘K` 中，避免底部拥挤截断）。

### 6.2 页面 1：Project 主协作与任务流（对标 `Agent / Thread`）
- **46px 单层 `SheetHeader`**：
  - 左侧：Project 图标 + 名称（子 Thread 显示 `Project / Thread 标题` 面包屑）+ 紧凑 `Lead` 徽标 + 在线态势微文案（`1 running · 2 need you`）。
  - 右侧：`Thread | Handoffs | [Plugin Views]` 分段切换、`+ Thread` / `Fork`、`Stop`、`Team`（打开右抽屉 `Team` tab）、`Diff`、`Terminal`。
- **宽幅消息流（`max-w-[820px]`）**：
  - 人类气泡右对齐柔灰底，内联 `@agent` 使用 `AgentAvatar xs`。
  - Agent 回合顶格展示 `AgentAvatar md` + 名称 + 角色 + 时间 + 单一状态徽章（思考中仅显示脉冲点 + `Thinking…` 流光文案）。
  - 折叠工具轨迹行升级为 `✓ Ran 3 tools · 2.1s`（含真实耗时与状态，可展开明细）。
  - 子 Worktree 任务卡（`ChildWorktreeCards`）：展示触发角色 `AgentAvatar sm`、标题、worktree 分支名、状态、`Open Diff` 快捷入口。
  - 产物/Diff 引用芯片、Handoff 接力条、内联 `ApprovalCard`。
- **双层 `ChatComposer`**：
  - 上方安静的 `Agents in project` 成员芯片行（均用 `AgentAvatar sm` + 运行态点）。
  - 主区保持现有向上浮动 `@mention` 键盘菜单（候选显示 `AgentAvatar sm` + 角色描述 + `readonly` 提示）、附件预览、`Ask approval` 开关、Lead/目标角色 pill 与灰紫 `↑` 发送键。
  - 底层 `bg-tray` 托盘：左 `Work in <dir/wt>` 点击直开 `Diff`，右 `Connected ACP` 品牌图标组。

### 6.3 页面 2：可拖拽多 Tab 右抽屉（对标 `AI Chat / Run` + `Resizable`）
- 默认隐藏，不挤压主消息流；打开后宽度支持鼠标拖拽调整（`320px–640px`，记忆到 `localStorage`）。
- 顶栏 `SegmentedControl`：`Diff` | `Terminal` | `Activity` | `Team` | 插件 `inspectorTab` 槽位。
  - `Diff` / `Terminal`：保持现有统一 diff 与守护进程保活 xterm。
  - `Activity`：选中回合或当前 Thread 的结构化步骤流（真实 `turn_events` 时间线：thinking → tool_call → tool_result → diff → error，含耗时，绝不显示虚假 `$cost`）。
  - `Team`：**即页面 5「项目团队定制」**（详见 6.6）。

### 6.4 页面 3：决策中心（对标 `Agent / Inbox` + `Agent / Decisions`）
- 三栏全屏布局（`280px | 1fr | 270px`）：
  - 左栏：搜索框 + `Open / Resolved` 分段切换 + 决策队列列表（带请求角色 `AgentAvatar sm`、所属 Project、相对时间、类型标识）。
  - 中栏：右上 `1 / N` + `↑ ↓` 翻页器；`permission` 类型用等宽代码块高亮命令与工作路径（含 Diff 摘要预览，如有）；`question` 类型渲染编号选项 `1`、`2`、`3` 支持键盘数字键直选 + 附言输入框 + `Approve / Deny / Later`（`Later` 为纯前端跳过并移至当前队列末尾，**不调用 `gate.cancel`**，Agent 继续安全等待人类）；提交后自动丝滑切到下一条待决项。
  - 右栏（`bg-tray`）：真实 Thread 上下文（状态、Project、Thread、Worktree、关联 Artifacts），空态时不显示绿色 `Done`。

### 6.5 页面 4：全局角色库（对标 `Agent / Agents`）
- 路由 `{ kind: "agents" }`：
  - 顶栏：`All / Writer / Readonly` 过滤 + `+ New agent`。
  - 中央卡片网格：每张卡片展示 `AgentAvatar lg`（Notion 肖像 + ACP 角标）、角色名称、职责简介、默认引擎探测状态（`已就绪` / `npx 可用` / `未安装`）、当前被几个 Project 使用。
  - 点击卡片在右侧滑出编辑抽屉：集成 `AvatarPicker`（随机换脸 / 8 色莫兰迪底 / 上传 `faces.notion.com` 图）、名称、ACP CLI 预设下拉、读写角色、默认权限、`hostToolsPolicy`、**基础 `systemPrompt` 编辑器**、保存与删除全局模板（已拉入项目的实例不受影响）。

### 6.6 页面 5：项目团队定制（右抽屉 `Team` tab & 创建 Project 弹窗）
- 围绕当前 Project 展示驻扎成员列表：
  - 每行显示 `AgentAvatar md`、名称、角色（`Lead` / `Writer` / `RO`）、来源标记（`源自模板: Architect` 或 `项目专属`）。
  - 展开即可直接编辑**该项目独立的 `systemPrompt`**、头像、权限策略与 `hostToolsPolicy`；若与源模板存在差异，显示 **「恢复模板默认」** 与 **「存为全局模板」** 两个轻量操作。
  - 操作：切换 `Lead`、`+ 从全局库拉入`（独立深拷贝，自动生成项目内不冲突默认名）、`+ 新建项目专属角色`、`移除（归档）`（若为 Lead 需先切换 Lead）。

### 6.7 页面 6：权限与护栏（对标 `Agent / Permissions`）
- 位于 `< Settings / Permissions`：
  - 顶部 3 张策略卡片（`Careful: ask` / `Balanced: accept_edits` / `Hands-off: full_access`），点击可为当前选中 Project 的角色批量应用默认策略。
  - `Red lines` 只读说明区：清晰列出不可绕过的系统护栏（`readonly` 拒写、多 `writer` 强制隔离 Worktree、`DecisionGate` 仅限人类解决）。
  - 按 Project → Agent 的独立覆盖表（直接编辑 `permissionPolicy` 与 `hostToolsPolicy`）。
  - 最近决策审计列表（读自 `gate.list({ status: "resolved" })`，真实记录）。

### 6.8 页面 7：插件、MCP 与 ACP CLI（对标 `Agent / Skills`）
- 位于 `< Settings / Plugins & MCP`，顶部 `SegmentedControl`：`Plugins` | `MCP Servers` | `ACP CLIs`。
  - `Plugins`：展示真实 `plugin.list` 结果（`Enabled` / `Disabled` 语义状态，附重启生效说明）。
  - `MCP Servers`：展示真实 `mcp.list` 结果（脱敏，不含 env 密钥），点击右抽屉查看命令、参数、作用域。
  - `ACP CLIs`：展示 `acp.probePresets` 实时探测结果（官方 `AgentIcon`、探测通道 `binary / npx / missing`、`重新检测` 按钮；缺失 CLI 提示安装方式）。

### 6.9 页面 8：统一设置（对标 `Settings / Preferences`）
- `< Settings` 子菜单包含：
  - `Preferences`：语言切换（`简体中文 / English`）、主题（`跟随系统 / 浅色 / 深色`）、常用快捷键速查（`⌘K`、`1/2/3`、`↑↓`、`Esc`）。
  - `Workspaces & Worktrees`：多 Project 列表（重命名/查看路径）、活跃 Git Worktree 列表（绑定 Thread、分支、安全 `Remove` 走 DB-first 归并）。
  - `Daemon`：当前连接状态、地址、一键切换本机/远程 Daemon（复用 `DaemonSwitcher`）。

### 6.10 页面 9：首次引导（`Onboarding`）与多 Agent 全局视图（`Tasks` / `Handoffs`）
- **Onboarding（当 `workspaces.length === 0` 时全屏展示）**：
  - 左侧简洁步骤指示（`1/3 → 3/3`），右侧卡片流：
    1. **选择项目目录**：输入/确认 Project 名称与本地仓库路径（支持新建第一个 Workspace）。
    2. **组建初始团队**：自动调用 `acp.probePresets` 标出本机可用 CLI，提供 4 张可一键勾选的推荐角色卡（`Architect` / `Builder` / `Reviewer` / `Researcher`，均配好预制 Notion 头像种子与中文/英文 Prompt 模板），勾选后点击下一步写入全局模板并拷贝进当前 Project。
    3. **就绪开聊**：展示团队头像汇总与默认 Lead，点击「进入项目」直接落地到 `✦ Main`。
- **`Tasks` 跨项目三列看板（对标 `Agent / Inbox Board`）**：
  - 顶栏 Project 过滤 + 状态统计，三列严格投影真实数据：`Needs you`（含 pending gate 的 Thread）、`Running`（含 running turn 的 Thread）、`Done`（最近完成回合的 Thread / 子 Worktree）。点击卡片在右侧滑出快速预览抽屉（状态、最近输出、审批按钮、`Open Diff`、`打开会话`）。
- **`Handoffs` 接力泳道图（对标 `Agent Run / Handoffs`，位于 Project 主视图顶栏切换）**：
  - 仅使用现有 `messages`、`turns`、`agent_profiles`、`gates` 构建：每个参与者（Human + 各角色）一行横向泳道，用 SVG 贝塞尔连线表达 `@Name` / `peer_handoff` 接力箭头与 `hop N/5` 序号，下方附精简交接账本表（From → To、触发消息摘要、状态、时间）。

---

## 7. 三里程碑交付计划与验收标准

| 里程碑 | 覆盖范围 | 验收要点 |
| :--- | :--- | :--- |
| **M1：核心模型 + 双层头像 + Project-First 主体验** | `protocol` / `store` v2 迁移与新命令事件、头像上传/读取 API、Prompt 注入、`acp.probePresets`、`AgentAvatar` + `AvatarPicker`、`@dicebear/core` + `@dicebear/collection`（离线 CC0）、Project-First 可展开侧栏（兼容旧 DM 数据）、全局 `Agents` 页面、Project `Team` 右抽屉定制、可拖拽多 Tab 右抽屉（`Diff / Terminal / Activity / Team`）、`Agent / Thread` 精修。 | 老库平滑升 v2；同 Project 可建两个同引擎不同头像/Prompt 角色；改项目 Prompt 不影响全局模板且下轮自动重建会话注入；`faces.notion.com` 导出图可上传并经安全头显示；全套 CI 门禁 + `ego-browser` 浅/深双主题核验通过。 |
| **M2：决策中心 + 权限 + 统一设置 + Onboarding** | `gate.list` RPC、`Needs you` 升级（`Open/Resolved`、`1/2/3` 快捷键、命令/Diff 预览）、`< Settings` 二级侧栏（`Preferences` / `Workspaces & Worktrees` / `Permissions` / `Plugins & MCP & ACP CLIs` / `Daemon`）、3 步 `Onboarding` 空状态引导。 | 全新空 `--home` 可零报错走完 3 步引导并开始对话；决策中心键盘连续清零；`worktree.remove` 遵守 DB-first 归并；`Settings` 各页零假数据；全套 CI 门禁 + `ego-browser` 核验通过。 |
| **M3：多 Agent 全局协同可视化** | `Tasks`（`Inbox Board` 三列看板）+ Project 顶栏 `Thread | Handoffs` 接力泳道视图。 | 跨项目活跃/待决/完成任务实时投影并可直达审批/Diff；泳道图准确画出 `@Name` 接力链与 `hop`；全套 CI 门禁 + `ego-browser` 核验通过。 |

**每个里程碑结束必跑门禁**：
`pnpm build && pnpm test && pnpm typecheck && pnpm lint && pnpm check:boundaries && pnpm test:e2e` + `ego-browser` 1440×900 2× 浅/深双主题视觉核验。

---

## 8. 留给实施阶段的细节（Left to Builder）

- `@dicebear/core` 与 `@dicebear/collection` 的精确版本选型（仅按需引入 `notionists` 风格，控制前端 bundle 体积，确认无网络请求）。
- 具体 React 组件文件拆分、CSS Tailwind 工具类微调、拖拽分割条 Pointer Events 实现与防抖。
- `Activity` 瀑布流的时间轴最小像素宽度与空态文案细节。
- 单元测试、迁移测试与 Playwright E2E 的夹具命名与断言组织方式。
- SVG 上传校验的具体白名单库或简单结构检查（无论是否做额外清洗，服务端返回头均强制 `Content-Security-Policy: sandbox; default-src 'none'` 与 `X-Content-Type-Options: nosniff`）。
