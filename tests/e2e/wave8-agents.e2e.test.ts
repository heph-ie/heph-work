import { join } from "node:path"
import { initGitRepo } from "./fixtures/daemon-harness.js"
import { expect, test } from "./fixtures/wave8.js"

const presets = {
  "claude-code": { scenario: "config" },
  codex: { scenario: "config" },
}
const scout = {
  name: "Scout",
  providerId: "claude-code",
  permissionPolicy: "ask",
  hostToolsPolicy: "host",
  defaultModel: "small",
  defaultConfigOptions: { effort: "low" },
}

test("global agent edits preserve concurrent changes, defaults and tool policy through archive and restore", async ({
  page,
  boot,
}) => {
  const { daemon } = await boot({ presets })
  await page.getByTestId("sidebar-settings-button").click()
  await page.getByTestId("nav-settings-agents").click()
  const library = page.getByTestId("settings-agents-view")
  const dialog = page.getByRole("dialog")
  await library.getByRole("button", { name: "Add agent" }).click()
  await dialog.getByLabel("Agent name").fill(scout.name)
  for (const [name, value] of [
    ["CLI engine", "Claude Code"],
    ["Default model", "small"],
    ["Default effort", "low"],
  ]) {
    await dialog.getByRole("combobox", { name }).click()
    await page.getByRole("option", { name: value, exact: true }).click()
  }
  await dialog.getByRole("tab", { name: "Host managed" }).click()
  await dialog.getByRole("button", { name: "Create" }).click()
  await expect(library.getByText(/Claude Code · small ·/)).toBeVisible()
  const globals = () => daemon.rpc<{ id: string }[]>("agent.list")
  const created = await globals()
  expect(created).toMatchObject([scout])
  const agentId = created[0].id

  await library.getByRole("button", { name: "Edit agent Scout" }).click()
  const save = dialog.getByRole("button", { name: "Save" })
  await expect(save).toHaveCount(0)
  await expect(
    dialog.getByRole("tab", { name: "Host managed" }),
  ).toHaveAttribute("aria-selected", "true")
  const systemPrompt = "Updated while the editor was open"
  await daemon.rpc("agent.update", { agentId, systemPrompt })
  const description = "Review changes"
  await dialog.getByLabel("Description").fill(description)
  const update = page.waitForRequest(
    (request) =>
      request.url().endsWith("/api/rpc") &&
      request.postDataJSON().method === "agent.update",
  )
  await save.click()
  expect((await update).postDataJSON().params).toEqual({ agentId, description })
  await expect(dialog).toBeHidden()
  const edited = { ...scout, id: agentId, description, systemPrompt }
  expect(await globals()).toMatchObject([edited])

  async function confirm(action: string) {
    await library
      .getByRole("button", { name: "More actions Scout", exact: true })
      .click()
    await page.getByRole("menuitem", { name: action, exact: true }).click()
    await dialog.getByRole("button", { name: action, exact: true }).click()
    await expect(dialog).toBeHidden()
  }
  await confirm("Archive")
  await expect(library.getByText("Scout", { exact: true })).toBeHidden()
  expect(await globals()).toEqual([])
  await library.getByRole("switch", { name: "Show archived" }).click()
  await confirm("Restore")
  expect(await globals()).toMatchObject([edited])

  await page.getByTestId("nav-settings-acp-agents").click()
  const engines = page.getByTestId("settings-acp-agents-view")
  await expect(
    engines.getByRole("heading", { name: "Engines", exact: true }),
  ).toBeVisible()
  for (const provider of Object.keys(presets)) {
    const row = engines.getByTestId(`acp-agent-item-${provider}`)
    await expect(row).toHaveCount(1)
    await expect(row).toContainText("Ready")
  }
  await expect(engines).not.toContainText("Scout")
  await expect(engines.getByRole("button", { name: /Edit agent/ })).toHaveCount(
    0,
  )
})

test("both projects immediately offer the same global agent while bare CLI launches keep engine defaults", async ({
  page,
  boot,
  root,
}) => {
  const { daemon, seed } = await boot({ presets })
  const rootPath = join(root, "second")
  await initGitRepo(rootPath)
  const second = await daemon.rpc<{ id: string }>("workspace.create", {
    name: "Second",
    rootPath,
  })
  const { id } = await daemon.rpc<{ id: string }>("agent.create", scout)
  const picker = page.getByTestId("start-agent-picker")
  const options = page.getByTestId("composer-options-trigger")
  async function select(name: string) {
    await picker.click()
    await page.locator("button[aria-pressed]").filter({ hasText: name }).click()
  }
  async function send(body: string, reply: string) {
    await page.getByTestId("composer-input").fill(body)
    await page.getByTestId("composer-send").click()
    await expect(page.getByText(reply, { exact: true })).toBeVisible()
  }
  for (const [workspace, name] of [
    [seed.workspaceId, "e2e"],
    [second.id, "Second"],
  ]) {
    await page.getByTestId(`add-thread-${workspace}`).click()
    await expect(page.getByTestId("start-project-switcher")).toHaveText(name)
    await select("Scout")
    await expect(picker).toHaveText("Scout")
    await expect(options).toHaveAttribute("title", /small · low/)
    await send(`Review ${name}`, "small low")
  }
  const { channels } = await daemon.rpc<{
    channels: { id: string; workspaceId: string; leadAgentId: string }[]
  }>("workbench.snapshot")
  const runs = channels.filter((channel) => channel.leadAgentId === id)
  expect(runs.map((channel) => channel.workspaceId).sort()).toEqual(
    [seed.workspaceId, second.id].sort(),
  )
  const [channel] = runs.filter((run) => run.workspaceId === second.id)
  await page.reload()
  await page.getByTestId(`nav-channel-${channel.id}`).click()
  await expect(page.getByText("small low", { exact: true })).toBeVisible()
  await expect(options).toHaveAttribute("title", /small · low/)
  await page.getByTestId("composer-input").fill("Review again after reload")
  await page.getByTestId("composer-send").click()
  await expect(page.getByText("small low", { exact: true })).toHaveCount(2)

  async function bareDraft() {
    await page.getByTestId(`add-thread-${seed.workspaceId}`).click()
    await select("Claude Code")
    await expect(options).toHaveAttribute("title", /premium · high/)
  }
  await bareDraft()
  await options.click()
  await page.getByTestId("composer-model-option-small").click()
  await options.click()
  await send("Override this draft only", "small high")
  await bareDraft()
  await send("Start with the engine", "premium high")
  expect(
    await page.evaluate(() =>
      Object.keys(localStorage).filter(
        (key) =>
          /model|effort|thought/i.test(key) ||
          /"(?:modelId|model|defaultModel|effort|reasoning_effort)"/.test(
            localStorage.getItem(key) ?? "",
          ),
      ),
    ),
  ).toEqual([])
})
