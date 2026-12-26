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
  for (const name of ["activity", "team", "diff"]) {
    const tab = id(`inspector-rail-${name}`)
    await tab.click()
    await expect(tab).toHaveAttribute("aria-selected", "true")
  }
  await id("inspector-toggle-button").click()
  await expect(inspector).toBeHidden()
  const drawer = id("bottom-terminal-drawer")
  await id("inspector-terminal-button").click()
  await expect(drawer).toBeVisible()
  const tabs = drawer.getByRole("tab")
  await expect(tabs).toHaveCount(1)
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

  await visit("chat")
  const chat = ["⌘ / Ctrl + Enter", "Expanded", "24-hour"]
  for (const name of chat) await tab(name).click()
  await reload("chat")
  await selected(chat)

  await visit("notifications")
  const master = page.getByRole("switch", {
    name: "Enable desktop notifications",
  })
  const sound = page.getByRole("switch", { name: "Notification sound" })
  const toaster = id("toaster")
  const cards = toaster.getByRole("status")
  await expect(toaster).toHaveCount(0)
  await master.click()
  await expect(toaster).toBeVisible()
  await expect(cards).toHaveText(["Saved"])
  await sound.click()
  await expect(cards).toHaveCount(1)
  await expect(cards).toHaveAttribute("data-toast-id", "settings-saved")
  await expect(cards).toHaveText(["Saved"])
  await reload("notifications")
  await expect(master).toBeChecked()
  await expect(sound).not.toBeChecked()

  await visit("acp-agents")
  const codex = id("acp-agent-item-codex")
  await codex.click()
  const setDefault = id("set-default-agent-codex")
  await setDefault.click()
  await expect(setDefault).toHaveCount(0)
  await reload("acp-agents")
  await expect(codex.getByTestId("default-agent-badge-codex")).toBeVisible()
  await codex.click()
  await expect(setDefault).toHaveCount(0)

  await visit("roles")
  await id("settings-roles-create").click()
  const name = id("settings-role-name-input")
  const save = id("settings-role-save")
  await name.fill("Audit reviewer")
  await id("settings-role-prompt-input").fill("Review the proposed changes.")
  await save.click()
  const card = page
    .getByTestId(/^settings-role-card-/)
    .filter({ hasText: "Audit reviewer" })
  await card.click()
  await name.fill("Audit reviewer revised")
  await save.click()
  await expect(card).toContainText("Audit reviewer revised")
  const cardId = await card.getAttribute("data-testid")
  if (!cardId) throw new Error("Missing role card ID")
  await id(cardId.replace("role-card-", "role-delete-")).click()
  await page.getByRole("button", { name: "Confirm remove" }).click()
  await expect(id(cardId)).toHaveCount(0)

  await visit("workspaces")
  await expect(page.getByTestId(/^workspace-row-/).first()).toBeVisible()
  await visit("permissions")
  const readonly = id("policy-preset-readonly")
  const preset =
    (await readonly.getAttribute("aria-pressed")) === "true"
      ? id("policy-preset-ask")
      : readonly
  await preset.click()
  await expect(preset).toHaveAttribute("aria-pressed", "true")
  await expect(id("permissions-feedback")).toBeVisible()
  await visit("plugins")
  await tab("MCP servers").click()
  await selected(["MCP servers"])
  await tab("ACP CLIs").click()
  await selected(["ACP CLIs"])
  await visit("daemon")
  await expect(id("daemon-status-badge")).toBeVisible()
  await back.click()
  await expect(open).toHaveAttribute("data-active", "false")
}

async function auditConversation(page: Page) {
  const id = (name: string) => page.getByTestId(name)
  await id("nav-new-conversation").click()
  const worktree = id("start-worktree-toggle")
  for (const pressed of ["true", "false"]) {
    await worktree.click()
    await expect(worktree).toHaveAttribute("aria-pressed", pressed)
  }

  const access = id("composer-access-select")
  for (const value of ["readonly", "ask"]) {
    await access.click()
    await page.locator(`[role="option"][data-value="${value}"]`).click()
    await expect(access).toHaveAttribute("data-value", value)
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
  const agent = menu.getByRole("option").first()
  const label = await agent.locator("span.truncate").innerText()
  await agent.click()
  await expect(menu).toBeHidden()
  await expect(editor).toContainText(label)
  await editor.press("ControlOrMeta+a")
  await editor.press("Backspace")

  const active = page.locator('[data-testid^="nav-channel-"][data-active=true]')
  await expect(active).toBeVisible()
  const channel = await active.getAttribute("data-testid")
  if (!channel) throw new Error("Missing active conversation")
  const row = id(channel)
  await id("nav-needs-you").click()
  await expect(id("needs-you-inbox")).toBeVisible()
  await id("nav-tasks").click()
  await expect(id("tasks-board-view")).toBeVisible()
  await row.click()
  await expect(reply).toBeVisible()

  const palette = id("command-menu-backdrop")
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
  await expect(actions.getByRole("menuitem")).toHaveCount(1)
  await expect(actions).toBeVisible()
  expect((await actions.boundingBox())?.width).toBeLessThan(170)
  page.once("dialog", (dialog) => dialog.accept())
  await actions.getByRole("menuitem", { name: "Delete thread" }).click()
  await expect(fork).toHaveCount(0)
  await row.click()
  await expect(reply).toBeVisible()
}
