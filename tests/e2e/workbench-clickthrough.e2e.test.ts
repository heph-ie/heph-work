import path from "node:path"
import { expect, type Page, test } from "@playwright/test"
import {
  freePort,
  initGitRepo,
  rmTmp,
  startDaemon,
  TEST_TOKEN,
  tmpRoot,
} from "./fixtures/daemon-harness.js"

test("workbench from first launch through settings persistence", async ({
  page,
}) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.stack ?? error.message))
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text())
  })
  const root = tmpRoot("clickthrough")
  try {
    const repo = path.join(root, "audit-repo")
    await initGitRepo(repo)
    const daemon = await startDaemon({
      homeDir: path.join(root, "home"),
      port: await freePort(),
      presets: {
        "claude-code": { scenario: "default" },
        codex: { scenario: "default" },
      },
    })
    try {
      await page.goto(`${daemon.url}/?token=${TEST_TOKEN}`)
      const id = (name: string) => page.getByTestId(name)
      await id("onboarding-project-path").fill(repo)
      await id("onboarding-project-name").fill("audit-repo")
      await id("onboarding-next").click()
      await id("onboarding-preset-claude-code").click()
      await expect(id("onboarding-preset-claude-code")).toBeChecked()
      await id("onboarding-finish").click()
      await expect(id("start-agent-picker")).toBeVisible()
      await auditConversation(page)
      expect(await daemon.rpc("workbench.snapshot")).toMatchObject({
        agentProfiles: [
          {
            id: "engine:claude-code",
            workspaceId: null,
            name: "Claude Code",
            kind: "engine",
          },
        ],
        channels: [{ leadAgentId: "engine:claude-code" }],
      })
      await auditDrawers(page)
      await auditSettings(page)
      expect(errors).toEqual([])
    } finally {
      try {
        await page.close()
      } finally {
        await daemon.stop()
      }
    }
  } finally {
    rmTmp(root)
  }
})

async function auditDrawers(page: Page) {
  const id = (name: string) => page.getByTestId(name)
  const inspector = id("resizable-inspector")
  await id("inspector-toggle-button").click()
  await expect(inspector).toBeVisible()
  for (const [name, label] of [
    ["files", "Files"],
    ["diff", "Changes"],
  ] as const) {
    const tab = id(`inspector-rail-${name}`)
    await expect(tab).toHaveAccessibleName(label)
    await tab.click()
    await expect(tab).toHaveAttribute("aria-selected", "true")
  }
  await id("inspector-toggle-button").click()
  await expect(inspector).toBeHidden()
  const drawer = id("bottom-terminal-drawer")
  const connected = page.waitForEvent(
    "websocket",
    (ws) => new URL(ws.url()).pathname === "/api/pty",
  )
  await id("inspector-terminal-button").click()
  await expect(drawer).toBeVisible()
  const tabs = drawer.getByRole("tab")
  await expect(tabs).toHaveCount(1)
  const socket = await connected
  const rows = drawer.locator(".xterm-rows")
  await expect(rows).toHaveText(/\S/)
  await drawer.locator(".xterm-screen").click()
  await page.keyboard.type("HEPH_MARK=alive; echo ready-$HEPH_MARK")
  await page.keyboard.press("Enter")
  await expect(rows).toContainText("ready-alive")
  await id("sidebar-settings-button").click()
  await expect(id("sidebar-back-button")).toBeVisible()
  await expect(drawer).toBeHidden()
  await id("sidebar-back-button").click()
  await expect(drawer).toBeVisible()
  expect(socket.isClosed()).toBe(false)
  await drawer.locator(".xterm-screen").click()
  await page.keyboard.type("echo still-$HEPH_MARK")
  await page.keyboard.press("Enter")
  await expect(rows).toContainText("still-alive")

  await id("bottom-terminal-add-tab").click()
  await expect(tabs).toHaveCount(2)
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true")
  await tabs.first().click()
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true")
  await drawer
    .getByTestId(/^terminal-tab-close-/)
    .first()
    .click()
  await expect(tabs).toHaveCount(1)
  await expect(tabs).toHaveAttribute("aria-selected", "true")
  await id("bottom-terminal-close").click()
  await expect(drawer).toBeHidden()

  const editor = id("composer-input")
  await editor.fill("/terminal")
  await id("slash-menu").getByText("/terminal", { exact: true }).click()
  await id("composer-send").click()
  await expect(drawer).toBeVisible()
  await editor.press("Control+Backquote")
  await expect(drawer).toBeHidden()
  await editor.press("ControlOrMeta+j")
  await expect(drawer).toBeVisible()
  await id("bottom-terminal-close").click()
  await expect(drawer).toBeHidden()
}

async function auditSettings(page: Page) {
  const id = (name: string) => page.getByTestId(name)
  const tab = (name: string) => page.getByRole("tab", { name, exact: true })
  const open = id("sidebar-settings-button")
  const back = id("sidebar-back-button")
  const visit = async (group: string) => {
    await id(`nav-settings-${group}`).click()
    await expect(id(`settings-${group}-view`)).toBeVisible()
  }
  const reload = async (group: string) => {
    await page.reload({ waitUntil: "networkidle" })
    await expect(open).toBeVisible()
    if (!(await back.isVisible())) await open.click()
    await visit(group)
  }
  const selected = async (names: string[]) => {
    for (const name of names) {
      await expect(tab(name)).toHaveAttribute("aria-selected", "true")
    }
  }

  await open.click()
  await back.click()
  await open.click()
  await visit("preferences")
  const appearance = ["简体中文", "深色", "紧凑", "15px", "宽屏"]
  for (const name of appearance) await tab(name).click()
  await reload("preferences")
  await selected(appearance)
  const html = page.locator("html")
  await expect(html).toHaveAttribute("lang", "zh-CN")
  await expect(html).toHaveAttribute("data-theme", "dark")
  await expect(html).toHaveAttribute("data-density", "compact")
  await expect(html).toHaveCSS("--font-mono-size", "15px")
  await tab("English").click()
  await tab("System").click()
  await expect(html).toHaveAttribute("lang", "en")
  await expect(html).not.toHaveAttribute("data-theme")

  const chat = ["⌘ / Ctrl + Enter", "Expanded", "24-hour"]
  for (const name of chat) await tab(name).click()
  await reload("preferences")
  await selected(chat)

  const master = page.getByRole("switch", {
    name: "Enable desktop notifications",
  })
  const sound = page.getByRole("switch", { name: "Notification sound" })
  const toaster = id("toaster")
  await expect(toaster).toHaveCount(0)
  await expect(master).toBeChecked()
  await expect(sound).toBeChecked()
  await master.click()
  await expect(toaster).toHaveCount(0)
  await sound.click()
  await expect(toaster).toHaveCount(0)
  await reload("preferences")
  await expect(master).not.toBeChecked()
  await expect(sound).not.toBeChecked()

  await visit("acp-agents")
  const codex = id("acp-agent-item-codex")
  await id("acp-agent-toggle-codex").click()
  const setDefault = id("set-default-agent-codex")
  await setDefault.click()
  await expect(setDefault).toHaveCount(0)
  await reload("acp-agents")
  await expect(codex.getByTestId("default-agent-badge-codex")).toBeVisible()
  await id("acp-agent-toggle-codex").click()
  await expect(setDefault).toHaveCount(0)

  await visit("agents")
  const roles = id("settings-agents-view")
  await expect(roles).toContainText("No Bots yet")
  await expect(roles).not.toContainText("Claude Code")
  const defaults = roles.getByText("Defaults for new Bots", { exact: true })
  await defaults.click()
  const permission = id("default-permission-policy")
  await permission.click()
  await page.getByRole("option", { name: "Read-only" }).click()
  await permission.click()
  await page.getByRole("option", { name: "Full access" }).click()
  await page.getByRole("dialog").getByText("Cancel", { exact: true }).click()
  await reload("agents")
  await defaults.click()
  await expect(permission).toHaveAttribute("data-value", "readonly")

  await visit("workspaces")
  await expect(page.getByTestId(/^workspace-row-/).first()).toBeVisible()
  await visit("plugins")
  await tab("MCP Servers").click()
  await selected(["MCP Servers"])
  await expect(tab("CLI Engines")).toHaveCount(0)
  await visit("daemon")
  await expect(id("daemon-status-badge")).toBeVisible()
  await back.click()
  await expect(open).toHaveAttribute("data-active", "false")
}

async function auditConversation(page: Page) {
  const id = (name: string) => page.getByTestId(name)
  await expect(id("nav-new-conversation")).toHaveText("New thread")
  await expect(id("nav-needs-you")).toContainText("Needs you")
  await id("nav-new-conversation").click()
  const picker = id("start-agent-picker")
  await expect(picker).toContainText("Claude Code")
  await picker.click()
  await expect(page.getByText("CLI Engines", { exact: true })).toBeVisible()
  await expect(
    picker.locator("..").getByText("Bots", { exact: true }),
  ).toHaveCount(0)
  await picker.click()
  const worktree = id("start-worktree-toggle")
  for (const pressed of ["true", "false"]) {
    await worktree.click()
    await expect(worktree).toHaveAttribute("aria-pressed", pressed)
  }

  const options = id("composer-options-trigger")
  for (const value of ["readonly", "ask"]) {
    await options.click()
    const footerPerm = id("composer-permissions-trigger")
    if ((await footerPerm.count()) > 0) {
      await footerPerm.click()
    }
    await id(`composer-access-option-${value}`).click()
    await expect(options).toHaveAttribute("data-access-value", value)
    if ((await options.getAttribute("aria-expanded")) === "true") {
      await page.keyboard.press("Escape")
    }
    await expect(options).toBeFocused()
  }

  const editor = id("composer-input")
  const prompt = "Audit this checkout"
  await editor.click()
  await editor.pressSequentially(prompt)
  await id("composer-send").click()
  await expect(worktree).toBeHidden()
  await expect(page.getByTestId(/^human-msg-/)).toContainText(prompt)
  const reply = page.getByText("hello from mock")
  await expect(reply).toBeVisible()
  await editor.click()
  await editor.pressSequentially("@")
  const menu = id("mention-menu")
  await expect(menu.getByTestId("mention-engine-claude-code")).toBeVisible()
  await expect(menu.getByTestId(/^mention-agent-/)).toHaveCount(0)
  await expect(menu.getByText("Bots", { exact: true })).toHaveCount(0)
  await menu.getByTestId("mention-engine-claude-code").click()
  await expect(menu).toBeHidden()
  await expect(editor.locator('[data-chip-kind="engine"]')).toContainText(
    "@Claude Code",
  )
  await editor.press("ControlOrMeta+a")
  await editor.press("Backspace")

  const active = page.locator('[data-testid^="nav-channel-"][data-active=true]')
  await expect(active).toBeVisible()
  const channel = await active.getAttribute("data-testid")
  if (!channel) throw new Error("Missing active conversation")
  const row = id(channel)
  await id("nav-needs-you").click()
  await expect(id("needs-you-inbox")).toBeVisible()
  await expect(id("nav-tasks")).toHaveCount(0)
  await row.click()
  await expect(reply).toBeVisible()

  const palette = id("global-search-modal")
  for (const open of [
    () => id("header-search-button").click(),
    () => page.keyboard.press("ControlOrMeta+k"),
  ]) {
    await open()
    const search = palette.locator("input")
    await search.clear()
    await search.pressSequentially("Audit")
    await expect(search).toHaveValue("Audit")
    await page.keyboard.press("Escape")
    await expect(palette).toBeHidden()
  }

  await id("sidebar-toggle").click()
  await expect(id("sidebar")).toHaveAttribute("data-collapsed", "true")
  await id("sidebar-settings-button").click()
  await expect(id("sidebar")).toHaveAttribute("data-collapsed", "false")
  await expect(id("nav-settings-preferences")).toBeVisible()
  await expect(id("sidebar-toggle")).toHaveCount(0)
  await expect(id("settings-search-input")).toHaveCount(0)
  const backButton = id("sidebar-back-button")
  await expect(backButton.locator("svg")).toBeVisible()
  expect((await backButton.textContent())?.trim()).toBe("")
  await backButton.click()
  await expect(editor).toBeVisible()
  await page.locator("header").getByTestId("sidebar-toggle").click()
  await expect(id("sidebar")).toHaveAttribute("data-collapsed", "false")

  async function rename(label: string, name: string) {
    await page.getByRole("menuitem", { name: label }).click()
    const input = page.getByRole("textbox", { name: label })
    await input.fill(name)
    await input.press("Enter")
  }
  for (const name of ["Main", "main"]) {
    await row.hover()
    await id(channel.replace("nav-channel-", "channel-more-")).click()
    await rename("Rename conversation", name)
    await expect(row.locator("span").first()).toHaveText(name)
  }
  const project = page.getByTestId(/^project-toggle-/)
  await project.hover()
  await page.getByTestId(/^project-more-/).click()
  await rename("Rename project", "Renamed checkout")
  await expect(project).toHaveText("Renamed checkout")

  await id("fork-thread-button").click()
  const fork = page.getByTestId(/^nav-thread-/)
  await expect(fork).toContainText("↳ Fork ·")
  await fork.click()
  await expect(fork).toHaveAttribute("data-active", "true")
  await fork.hover()
  await id("sidebar")
    .getByTestId(/^thread-more-/)
    .click()
  const actions = page.getByRole("menu")
  await expect(actions.getByRole("menuitem")).toHaveText([
    "Pin",
    "Archive",
    "Delete thread",
  ])
  await expect(actions).toBeVisible()
  expect((await actions.boundingBox())?.width).toBeLessThan(170)
  await actions.getByRole("menuitem", { name: "Delete thread" }).click()
  const confirmDialog = page.getByRole("dialog")
  await expect(confirmDialog).toBeVisible()
  await confirmDialog.getByRole("button", { name: "Delete" }).click()
  await expect(fork).toHaveCount(0)
  await row.click()
  await expect(reply).toBeVisible()
}
