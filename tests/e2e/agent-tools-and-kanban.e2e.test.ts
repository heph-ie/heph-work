import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test as base, expect } from "@playwright/test"
import {
  type DaemonProcess,
  freePort,
  initGitRepo,
  rmTmp,
  type SeedOutput,
  seedWorkbench,
  startDaemon,
  TEST_TOKEN,
  tmpRoot,
} from "./fixtures/daemon-harness.js"

const test = base.extend<{ profile: "web" | "desktop" }>({
  profile: ["web", { option: true }],
})

let root: string
let repo: string
let daemon: DaemonProcess
let seed: SeedOutput
let errors: string[]
let active: { threadId: string; post: Promise<unknown> } | undefined

test.beforeEach(async ({ page, profile }) => {
  root = tmpRoot("agent-tools")
  repo = join(root, "repo")
  await initGitRepo(repo)
  daemon = await startDaemon({
    profile,
    homeDir: join(root, "home"),
    port: await freePort(),
    presets: {
      "claude-code": { scenario: "config" },
      codex: { scenario: "slow", args: ["--delay", "180000"] },
    },
  })
  seed = await seedWorkbench({
    daemonUrl: daemon.url,
    repoPath: repo,
    agents: [
      { name: "claude", providerId: "claude-code" },
      { name: "lead", providerId: "codex", permissionPolicy: "full_access" },
      { name: "reader", providerId: "codex", permissionPolicy: "readonly" },
      { name: "editor", providerId: "codex", permissionPolicy: "accept_edits" },
      { name: "planner", providerId: "codex", permissionPolicy: "ask" },
    ],
  })
  errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text())
  })
  await page.goto(`${daemon.url}/?token=${TEST_TOKEN}`)
  await expect(page.getByTestId("nav-new-conversation")).toBeVisible()
})
test.afterEach(async ({ page }) => {
  try {
    await page.close()
    if (active) {
      await daemon.rpc("channels.stopThread", { threadId: active.threadId })
      await active.post
    }
  } finally {
    active = undefined
    try {
      await daemon?.stop()
    } finally {
      rmTmp(root)
    }
  }
  expect(errors).toEqual([])
})

function identity(name: string) {
  return {
    threadId: seed.dmThreadIds[name],
    agentProfileId: seed.agentIds[name],
  }
}

async function startTurn(name = "lead") {
  const { threadId, agentProfileId } = identity(name)
  // Posting can wait for the mock to settle. Stop the turn during teardown.
  const post = daemon.rpc("channels.postHumanMessage", {
    threadId,
    body: "Inspect workspace",
  })
  active = { threadId, post }
  // Observe early failures while polling, and await the post in teardown.
  void post.catch(() => {})
  await expect
    .poll(async () => {
      const turns = await daemon.rpc<
        { id: string; status: string; agentProfileId: string }[]
      >("turn.listByThread", { threadId })
      const turn = turns.find(
        (t) => t.agentProfileId === agentProfileId && t.status === "running",
      )
      if (!turn) return false
      const events = await daemon.rpc<{ kind: string }[]>(
        "turnEvent.listByTurn",
        { turnId: turn.id },
      )
      return events.some((e) => e.kind === "text_delta")
    })
    .toBe(true)
}
function invoke<T = unknown>(
  tool: string,
  params: Record<string, unknown> = {},
  name = "lead",
) {
  return daemon.rpc<T>("collab.invoke", { ...identity(name), tool, params })
}
async function gates() {
  return (
    await daemon.rpc<{ gates: unknown[] }>("workbench.snapshot", {
      workspaceId: seed.workspaceId,
    })
  ).gates
}

function discover(caller: ReturnType<typeof identity>) {
  return daemon.rpc<{
    tools: {
      name: string
      description: string
      inputSchema: Record<string, unknown>
    }[]
    instructions: string
  }>("collab.listTools", caller)
}

function collectPatterns(value: unknown, out: string[] = []): string[] {
  if (!value || typeof value !== "object") return out
  if (Array.isArray(value)) {
    for (const item of value) collectPatterns(item, out)
    return out
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "pattern" && typeof child === "string") out.push(child)
    else collectPatterns(child, out)
  }
  return out
}

test("lead and delegated child discover role-specific orchestration instructions", async () => {
  const lead = await discover(identity("lead"))
  expect(lead.instructions).toContain("heph-collab")
  expect(lead.instructions).toContain("automation_*")
  expect(lead.instructions).toContain("delegate_task")
  expect(
    lead.tools.find((t) => t.name === "automation_create")?.description,
  ).toMatch(/^Schedule persistent future or recurring work in Heph Work\./)
  // Every advertised MCP schema pattern must be RE2-compatible (no lookarounds or \0).
  for (const tool of lead.tools) {
    for (const pattern of collectPatterns(tool.inputSchema)) {
      expect(pattern, `${tool.name} pattern ${pattern}`).not.toMatch(
        /\(\?[=!<]|\\0|\\[1-9]/,
      )
    }
  }

  await startTurn()
  const { childThreadId } = await invoke<{ childThreadId: string }>(
    "delegate_task",
    {
      targetAgent: "reader",
      task: "Review changelog",
      isolation: "shared",
      mode: "async",
    },
  )
  const child = await discover({
    threadId: childThreadId,
    agentProfileId: seed.agentIds.reader,
  })
  expect(child.instructions).toContain("heph-collab")
  expect(child.instructions).toContain("ask_human_gate")
  expect(child.instructions).not.toMatch(/automation_|delegate_task/)
  expect(
    child.tools.find((t) => t.name === "ask_human_gate")?.description,
  ).toMatch(/^Request a recorded human decision before proceeding\./)
  expect(child.tools.map((t) => t.name)).toContain("ask_parent")
  expect(
    child.tools.some((t) =>
      /^(automation_|delegate_task|thread_delete)/.test(t.name),
    ),
  ).toBe(false)
})

test("lead discovers bundled tools and readonly cannot discover or invoke mutations", async () => {
  const names = async (name: string) =>
    (await discover(identity(name))).tools.map((t) => t.name)
  const reads = [
    "bot_suggest",
    "memory_list",
    "todo_list",
    "todo_get",
    "diff_list_annotations",
    "terminal_list",
    "terminal_read",
    "inspect_agent",
    "automation_list",
    "skills_list",
    "skills_read",
    "usage_summary",
    "workspace_list_threads",
    "workspace_search_messages",
  ]
  const mutations = [
    "thread_delete",
    "memory_save",
    "memory_forget",
    "todo_create",
    "todo_start",
    "todo_add_note",
    "todo_update_status",
    "diff_resolve_annotation",
    "automation_create",
    "automation_update",
    "automation_toggle",
    "automation_run_now",
  ]
  const lead = await names("lead")
  expect(lead).toEqual(expect.arrayContaining([...reads, ...mutations]))
  expect(await names("reader")).toEqual(
    lead.filter((tool) => !mutations.includes(tool)),
  )
  expect((await discover(identity("reader"))).instructions).not.toMatch(
    /automation_\*|todo_\*/,
  )
  await startTurn("reader")
  for (const name of ["memory_save", "memory_forget", "thread_delete"]) {
    await expect(invoke(name, {}, "reader")).rejects.toThrow(/not allowed/)
  }
  expect(await invoke("todo_list", {}, "reader")).toEqual([])
  await expect(
    invoke("todo_create", { title: "Forbidden" }, "reader"),
  ).rejects.toThrow(/not allowed/)
  expect(await invoke("todo_list", {}, "reader")).toEqual([])
  expect(await gates()).toEqual([])
})

test("Needs you grants ask mode access to one tool for the session", async ({
  page,
}) => {
  await page.getByTestId(`nav-channel-${seed.dmChannelIds.planner}`).click()
  await startTurn("planner")
  const create = (title: string) =>
    invoke("todo_create", { title, assigneeKind: "human" }, "planner")
  const first = create("Review report")
  await expect(page.getByTestId("nav-needs-you")).toContainText("1")
  await page.getByTestId("nav-needs-you").click()
  const approve = page.getByTestId("needs-you-approve-session")
  await expect(approve).toHaveText("Approve for session")
  await approve.click()
  const provenance = {
    createdByKind: "agent",
    createdByAgentId: seed.agentIds.planner,
    sourceThreadId: seed.dmThreadIds.planner,
  }
  expect(await first).toMatchObject(provenance)
  expect(await create("Review appendix")).toMatchObject(provenance)
  expect(await gates()).toHaveLength(1)
  await page.getByTestId("sidebar-slot-heph.todos.board").click()
  for (const title of ["Review report", "Review appendix"]) {
    const card = page.locator(".htd-card").filter({ hasText: title })
    await expect(card.locator(".htd-creator")).toHaveText("by planner")
  }
})

function automation() {
  return {
    name: "Release audit",
    agentProfileId: seed.agentIds.lead,
    scheduleKind: "manual",
    isolation: "shared",
    prompt: "Inspect changelog",
  }
}

test("accept_edits can finish tasks but still requires confirmation for automation", async ({
  page,
}) => {
  await startTurn("editor")
  const { id } = await invoke<{ id: string }>(
    "todo_create",
    { title: "Check changelog" },
    "editor",
  )
  expect(
    await invoke("todo_update_status", { id, status: "done" }, "editor"),
  ).toMatchObject({ id, status: "done" })
  expect(await invoke("todo_get", { id }, "editor")).toMatchObject({
    task: { id, status: "done" },
  })
  expect(await gates()).toEqual([])
  const pending = invoke("automation_create", automation(), "editor")
  const inbox = page.getByTestId("nav-needs-you")
  await expect(inbox).toContainText("1")
  await inbox.click()
  const deny = page.getByTestId("needs-you-deny")
  await expect(deny).toBeVisible()
  await expect(page.getByTestId("needs-you-approve-session")).toHaveCount(0)
  await deny.click()
  expect(await pending).toMatchObject({ rejected: true })
  expect(await invoke("automation_list", {}, "editor")).toEqual([])
})

test("scheduled execution applies the inspected model before prompting and surfaces rejection", async () => {
  await startTurn()
  const target = { agentProfileId: seed.agentIds.claude, model: "small" }
  expect(await invoke("inspect_agent", target)).toMatchObject({
    inspected: {
      currentModel: "small",
      configOptions: [
        expect.objectContaining({
          id: "effort",
          options: expect.arrayContaining([
            expect.objectContaining({ value: "low" }),
          ]),
        }),
      ],
    },
  })
  const { id } = await invoke<{ id: string }>("automation_create", {
    ...automation(),
    ...target,
    isolation: "worktree",
    configOptions: { effort: "low" },
  })
  const latest = async () =>
    (
      await daemon.rpc<{ status: string; error?: string; model?: string }[]>(
        "automations.listRuns",
        { automationId: id },
      )
    )[0]
  const { threadId } = await daemon.rpc<{ threadId: string }>(
    "automations.runNow",
    { id },
  )
  await expect
    .poll(latest)
    .toMatchObject({ status: "completed", model: "small" })
  expect(await daemon.rpc("turn.listByThread", { threadId })).toMatchObject([
    { completedReply: "small low" },
  ])
  await invoke("automation_update", {
    id,
    patch: { model: "rejected", configOptions: null },
  })
  await daemon.rpc("automations.runNow", { id })
  await expect.poll(latest).toMatchObject({
    status: "failed",
    error: expect.stringContaining("model=rejected"),
  })
})

test("full_access creates and updates a manual automation without a gate", async () => {
  await startTurn()
  const created = await invoke<{ id: string }>(
    "automation_create",
    automation(),
  )
  expect(created).toMatchObject({
    name: "Release audit",
    scheduleKind: "manual",
    agentProfileId: seed.agentIds.lead,
    isolation: "shared",
  })
  expect(await invoke("automation_list")).toEqual([created])
  const patch = {
    model: "mini",
    configOptions: { effort: "low" },
    agentProfileId: seed.agentIds.editor,
  }
  const edited = await invoke("automation_update", { id: created.id, patch })
  expect(edited).toMatchObject({ id: created.id, ...patch })
  expect(await invoke("automation_list")).toEqual([edited])
  expect(await gates()).toEqual([])
})

test("line reviews persist across reload and show the agent's resolution after refresh", async ({
  page,
}) => {
  writeFileSync(join(repo, "README.md"), "# e2e\nPending delivery\n")
  const drawer = page.getByTestId("diff-drawer")
  const toggle = page.getByTestId("inspector-toggle-button")
  const openReview = async () => {
    await page.getByTestId(`nav-channel-${seed.dmChannelIds.lead}`).click()
    await expect(toggle).toBeEnabled()
    if ((await toggle.getAttribute("aria-pressed")) === "false") {
      await toggle.click()
    }
    if (
      (await page
        .getByTestId("inspector-rail-overview")
        .getAttribute("aria-selected")) === "true"
    )
      await page.getByTestId("inspector-rail-diff").click()
    await page.getByTestId("git-review-all").click()
    await expect(
      drawer.getByText("Pending delivery", { exact: true }),
    ).toBeVisible()
  }
  await openReview()
  await drawer
    .locator('[data-column-number][data-line-type="change-addition"]')
    .click()
  const comment = drawer.getByPlaceholder("What should the agent change?")
  const body = "Specify a delivery date"
  await comment.fill(body)
  await comment.press("Enter")
  await expect(drawer.getByText(body, { exact: true })).toBeVisible()

  // Wait for the optimistic edit to reach the daemon before navigating away.
  const anchor = {
    body,
    filePath: "README.md",
    side: "additions",
    startLine: 2,
    endLine: 2,
    status: "open",
  }
  await expect
    .poll(() => daemon.rpc("diff.annotations.list", { worktreePath: repo }))
    .toMatchObject([anchor])
  await page.reload()
  await openReview()
  await expect(drawer.getByText(body, { exact: true })).toBeVisible()

  await startTurn()
  const { annotations } = await invoke<{
    annotations: Array<{ id: string; revision: number; status: string }>
  }>("diff_list_annotations")
  expect(annotations).toMatchObject([anchor])
  const [note] = annotations
  const resolutionNote = "Confirmed delivery on Friday"
  expect(
    await invoke("diff_resolve_annotation", {
      id: note.id,
      expectedStatus: note.status,
      expectedRevision: note.revision,
      resolutionNote,
    }),
  ).toMatchObject({
    id: note.id,
    revision: note.revision + 1,
    status: "resolved",
    resolvedByAgentId: seed.agentIds.lead,
    resolutionNote,
  })
  expect(await invoke("diff_list_annotations")).toMatchObject({
    annotations: [],
  })
  await drawer.getByTestId("diff-refresh").click()
  await expect(drawer.getByText("Resolved", { exact: true })).toBeVisible()
  const resolution = drawer.locator(".hgd-resolution")
  await expect(resolution).toContainText("README.md")
  await expect(
    resolution.getByText(resolutionNote, { exact: true }),
  ).toBeVisible()
  await expect(drawer.getByRole("alert")).toHaveCount(0)
})

test("read tools isolate terminal output, skills and conversation history by workspace", async ({
  page,
}) => {
  // Nested roots ensure path containment alone cannot authorize a foreign PTY.
  const nested = join(repo, "nested")
  await initGitRepo(nested)
  const foreign = await seedWorkbench({
    daemonUrl: daemon.url,
    repoPath: nested,
    agents: [{ name: "other", providerId: "claude-code" }],
  })
  const skill = join(repo, ".agents", "skills", "release")
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, "SKILL.md"), "# Check release notes\n")

  const query = "cross-thread-marker"
  for (const { channel } of [seed, foreign]) {
    await daemon.rpc("channels.postHumanMessage", {
      threadId: channel.threadId,
      body: query,
    })
  }
  await startTurn()
  const open = (workspaceId: string, cwd: string) =>
    daemon.rpc<{ ptyId: string }>("pty.open", {
      workspaceId,
      cwd,
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    })
  const { ptyId } = await open(seed.workspaceId, repo)
  const terminals = [ptyId]
  try {
    const other = await open(foreign.workspaceId, nested)
    terminals.push(other.ptyId)
    expect(await invoke("terminal_list")).toEqual([
      expect.objectContaining({ ptyId }),
    ])
    await expect(
      invoke("terminal_read", { ptyId: other.ptyId }),
    ).rejects.toThrow(/Unknown workspace terminal/)
    await page.evaluate(
      ({ ptyId, token }) =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(
            `ws://${location.host}/api/pty?ptyId=${ptyId}`,
            ["bearer", token],
          )
          ws.onerror = () => reject(new Error("PTY connection failed"))
          ws.onopen = () => {
            ws.send(
              JSON.stringify({
                type: "stdin",
                data: "printf '\\033[32mready-%s\\033[0m\\n' green\r",
              }),
            )
            ws.close()
          }
          ws.onclose = () => resolve()
        }),
      { ptyId, token: TEST_TOKEN },
    )
    await expect
      .poll(
        async () =>
          (
            await invoke<{ output: string }>("terminal_read", {
              ptyId,
              stripAnsi: false,
            })
          ).output,
      )
      .toContain("\x1b[32mready-green\x1b[0m")
    const clean = await invoke<{ output: string }>("terminal_read", { ptyId })
    expect(clean).toMatchObject({
      _untrustedData: true,
      ptyId,
      output: expect.stringContaining("ready-green"),
    })
    expect(clean.output).not.toContain("\x1b")
  } finally {
    await Promise.all(
      terminals.map((id) => daemon.rpc("pty.close", { ptyId: id })),
    )
  }

  expect(await invoke("skills_list")).toMatchObject({
    _untrustedData: true,
    skills: [{ name: "release", scope: "workspace" }],
  })
  expect(await invoke("skills_read", { name: "release" })).toMatchObject({
    _untrustedData: true,
    content: "# Check release notes\n",
  })
  expect(await invoke("usage_summary", { range: "all" })).toMatchObject({
    turns: expect.any(Number),
    totalTokens: expect.any(Number),
    byAgent: expect.any(Array),
    byModel: expect.any(Array),
  })

  const { threads } = await invoke<{ threads: { threadId: string }[] }>(
    "workspace_list_threads",
  )
  const ids = threads.map((t) => t.threadId)
  expect(ids).toContain(seed.channel.threadId)
  expect(ids).not.toContain(foreign.channel.threadId)
  expect(await invoke("workspace_search_messages", { query })).toMatchObject({
    _untrustedData: true,
    messages: [
      {
        threadId: seed.channel.threadId,
        channelId: seed.channel.id,
        snippet: expect.stringContaining(query),
      },
    ],
  })
})

test("shared Kanban tracks owners, manual progress, notes and chat context", async ({
  page,
}) => {
  const tasks = page.getByTestId("sidebar-slot-heph.todos.board")
  const board = page.locator(".htd-page")
  const dialog = page.getByRole("dialog")
  const title = dialog.getByPlaceholder("What needs to happen?")
  const description = dialog.getByPlaceholder(/Add context/)
  const submit = dialog.getByRole("button", { name: "Create task" })
  const card = (name: string) =>
    board.getByRole("button", { name, exact: true })
  const todos = () =>
    daemon.rpc<
      Array<{ title: string; threadId?: string; worktreeId?: string }>
    >("todos.list")
  const mine = "Review the release"
  const delegated = "Prepare migration"
  const message = "Document the API"
  async function create(name: string, owner: string) {
    await board.getByRole("button", { name: "New task" }).click()
    await title.fill(name)
    await expect(dialog.getByText(/Auto[- ]?run/i)).toHaveCount(0)
    await dialog.getByRole("combobox", { name: "Assignee" }).click()
    await page.getByRole("option", { name: owner, exact: true }).click()
    const toggle = dialog.getByRole("switch", { name: "Worktree" })
    if (owner === "Me") await expect(toggle).toHaveCount(0)
    else await expect(toggle).toBeVisible()
    await expect(description).toHaveValue("")
    await expect(submit).toBeEnabled()
    await submit.click()
    await expect(card(name)).toBeVisible()
  }

  await expect(tasks).toHaveText("Tasks")
  await tasks.click()
  await expect(board).toBeVisible()
  await expect(board.getByText(/Auto[- ]?run/i)).toHaveCount(0)
  await expect(
    board.getByRole("switch", { name: /Auto[- ]?run/i }),
  ).toHaveCount(0)
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  for (const selector of [".htd-tools", ".htd-tabs"]) {
    const bar = board.locator(selector)
    await expect(bar).toBeVisible()
    expect(
      await bar.evaluate((el: HTMLElement) => [
        el.scrollWidth - el.clientWidth,
        el.scrollHeight - el.clientHeight,
        el.offsetWidth - el.clientWidth,
        el.offsetHeight - el.clientHeight,
      ]),
    ).toEqual([0, 0, 0, 0])
  }
  const resources = async () => {
    const workspaceId = seed.workspaceId
    const channels = await daemon.rpc<{ id: string }[]>("channel.list", {
      workspaceId,
    })
    const threads = await Promise.all(
      channels.map(({ id }) =>
        daemon.rpc<{ id: string }[]>("thread.list", { channelId: id }),
      ),
    )
    return {
      threads: threads
        .flat()
        .map((t) => t.id)
        .sort(),
      worktrees: await daemon.rpc("worktree.listByWorkspace", { workspaceId }),
    }
  }
  const before = await resources()
  await create(mine, "Me")
  await board
    .locator(".htd-card")
    .dragTo(board.getByRole("region", { name: "IN PROGRESS" }))
  await expect(
    board.getByRole("region", { name: "IN PROGRESS" }),
  ).toContainText(mine)
  const [human] = await todos()
  expect(human).toMatchObject({
    title: mine,
    prompt: "",
    assigneeKind: "human",
    status: "running",
  })
  expect(human.threadId).toBeUndefined()
  expect(human.worktreeId).toBeUndefined()
  expect(await resources()).toEqual(before)

  await create(delegated, "claude")
  await card(delegated).click()
  const note = "Check the deployment window"
  await dialog.getByLabel("Add a note").fill(note)
  await dialog.getByRole("button", { name: "Post" }).click()
  const timeline = dialog.locator(".htd-note")
  await expect(timeline).toContainText(note)
  await page.reload()
  await tasks.click()
  await card(delegated).click()
  await expect(timeline).toContainText(note)
  await expect(timeline.locator("strong")).toHaveText("Me")
  await dialog.getByRole("button", { name: "Close" }).click()
  await card(mine).click()
  await dialog.getByRole("button", { name: "Mark done" }).click()
  await expect(board.getByRole("region", { name: "DONE" })).toContainText(mine)

  await page.getByTestId(`nav-channel-${seed.dmChannelIds.claude}`).click()
  await page.getByTestId("composer-input").fill(message)
  await page.getByTestId("composer-send").click()
  const chat = page.getByTestId(/^human-msg-/).filter({ hasText: message })
  await chat.hover()
  await chat.getByLabel("Create task").click()
  await expect(title).toHaveValue(message)
  await expect(description).toHaveValue(message)
  await expect(dialog.getByRole("combobox", { name: "Project" })).toContainText(
    "e2e",
  )
  await submit.click()
  await expect(card(message)).toBeVisible()
  expect(await todos()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ title: mine, status: "done" }),
      expect.objectContaining({
        title: delegated,
        assigneeKind: "agent",
        agentProfileId: seed.agentIds.claude,
      }),
      expect.objectContaining({
        title: message,
        prompt: message,
        assigneeKind: "unassigned",
        workspaceId: seed.workspaceId,
        sourceChannelId: seed.dmChannelIds.claude,
        sourceThreadId: seed.dmThreadIds.claude,
      }),
    ]),
  )
  for (const [name, expected] of Object.entries({
    Mine: [mine],
    Agents: [delegated],
    Unassigned: [message],
    All: [message, delegated, mine],
  })) {
    await board
      .locator(".htd-owners")
      .getByRole("tab", { name, exact: true })
      .click()
    const links = board.locator(".htd-link")
    await expect(links).toHaveCount(expected.length)
    expect((await links.allTextContents()).sort()).toEqual(expected.sort())
  }
})

test("tasks and automations share a canonical CLI while roles stay distinct", async ({
  page,
}) => {
  const dialog = page.getByRole("dialog")
  const engineMark = '[data-avatar-kind="engine"] svg'
  async function chooseClaude(name: string) {
    const select = dialog.getByRole("combobox", { name, exact: true })
    await select.click()
    const engine = page.getByRole("option", {
      name: "Claude Code",
      exact: true,
    })
    await expect(engine.locator(engineMark)).toBeVisible()
    const role = page.getByRole("option", { name: "claude", exact: true })
    await expect(role.getByTestId("agent-avatar-badge")).toBeVisible()
    await engine.click()
    await expect(select.locator(engineMark)).toBeVisible()
  }

  await page.getByTestId("sidebar-slot-heph.todos.board").click()
  await page
    .locator(".htd-tabs")
    .getByRole("button", { name: "New task" })
    .click()
  await dialog.getByPlaceholder("What needs to happen?").fill("Review API")
  await chooseClaude("Assignee")
  await dialog.getByRole("button", { name: "Create task" }).click()
  await expect(page.locator(`.htd-agent ${engineMark}`)).toBeVisible()

  await page.getByTestId("sidebar-slot-heph.automations.schedules").click()
  await page.getByRole("button", { name: "New automation" }).click()
  await dialog.getByRole("tab", { name: "Manual" }).click()
  await dialog.getByRole("textbox", { name: "Name" }).fill("API automation")
  await dialog.getByRole("textbox", { name: "Prompt" }).fill("Review API")
  await chooseClaude("Agent")
  await dialog.getByRole("button", { name: "Create", exact: true }).click()
  await expect(page.locator(`.ha-assignee ${engineMark}`)).toBeVisible()
  for (const method of ["todos.list", "automations.list"]) {
    expect(await daemon.rpc(method, {})).toEqual([
      expect.objectContaining({ agentProfileId: "engine:claude-code" }),
    ])
  }
})
