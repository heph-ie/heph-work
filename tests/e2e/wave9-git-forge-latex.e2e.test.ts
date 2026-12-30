import { execFileSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import type { Page, Response } from "@playwright/test"
import { REPO_ROOT, TEST_TOKEN } from "./fixtures/daemon-harness.js"
import { type Boot, controlled, expect, test } from "./fixtures/wave8.js"

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  }).trim()
}

async function openGit(page: Page, channelId: string) {
  await page.getByTestId(`nav-channel-${channelId}`).click()
  const toggle = page.getByTestId("inspector-toggle-button")
  await expect(toggle).toBeEnabled()
  if ((await toggle.getAttribute("aria-pressed")) === "false")
    await toggle.click()
  if (
    (await page
      .getByTestId("inspector-rail-overview")
      .getAttribute("aria-selected")) === "true"
  )
    await page.getByTestId("inspector-rail-diff").click()
  await expect(page.getByTestId("git-overview")).toBeVisible()
}

test("Git closes a file tab and sends a multi-line Review all annotation to ACP", async ({
  page,
  boot,
  root,
}) => {
  const promptLog = join(root, "prompts.jsonl")
  const { daemon, repo, seed } = await boot({
    presets: {
      "claude-code": { scenario: "default", args: ["--prompt-log", promptLog] },
    },
  })
  writeFileSync(
    join(repo, "README.md"),
    "# e2e\nDelivery date\nDelivery time\n",
  )
  await openGit(page, seed.dmChannelIds.claude)
  const inspector = page.getByTestId("diff-inspector")
  await inspector.getByTitle("README.md", { exact: true }).click()
  const tab = inspector.getByTestId("git-document")
  await expect(tab).toHaveText("README.md")
  await expect(tab).toHaveAttribute("aria-pressed", "true")
  const drawer = page.getByTestId("diff-drawer")
  await expect(drawer.getByText("Delivery date", { exact: true })).toBeVisible()
  await inspector
    .getByRole("button", { name: "Close README.md · Changes" })
    .click()
  await expect(tab).toHaveCount(0)
  await inspector.getByTestId("git-review-all").click()
  await expect(tab).toHaveText("Review all")
  await drawer
    .locator('[data-column-number="3"][data-line-type="change-addition"]')
    .click()
  const comment = drawer.getByPlaceholder("What should the agent change?")
  await comment.fill("Combine")
  await drawer
    .locator('[data-column-number="2"][data-line-type="change-addition"]')
    .click({ modifiers: ["Shift"] })
  await expect(drawer.getByText("L2–L3", { exact: true })).toBeVisible()
  await expect(comment).toHaveValue("Combine")
  const body = "Combine the delivery date and time"
  await comment.fill(body)
  await comment.press("Enter")
  await expect
    .poll(() => daemon.rpc("diff.annotations.list", { worktreePath: repo }))
    .toMatchObject([
      {
        body,
        filePath: "README.md",
        side: "additions",
        startLine: 2,
        endLine: 3,
        codeExcerpt: "+Delivery date\n+Delivery time",
        status: "open",
      },
    ])
  const send = drawer.getByRole("button", { name: "Send 1", exact: true })
  await expect(send).toContainText("Send to Agent ↗")
  await send.click()
  await expect(drawer.getByText("Sent", { exact: true })).toBeVisible()
  await expect(page.getByText("hello from mock")).toBeVisible()
  const prompt: string = JSON.parse(readFileSync(promptLog, "utf8").trim())
  expect(prompt).toContain("`README.md` (L2–L3)")
  expect(prompt).toContain("+Delivery date\n+Delivery time")
  expect(prompt).toContain(body)
})

test("Git decodes authenticated PNG revisions and compares them side by side, overlaid and with a slider", async ({
  page,
  boot,
}) => {
  const { repo, seed } = await boot()
  const path = join(repo, "diagram.png")
  async function png(width: number) {
    const data = await page.evaluate((w) => {
      const canvas = document.createElement("canvas")
      canvas.width = w
      canvas.height = 32
      const ctx = canvas.getContext("2d")
      if (!ctx) throw new Error("Canvas 2D unavailable")
      ctx.fillStyle = w === 32 ? "red" : "blue"
      ctx.fillRect(0, 0, w, 32)
      return canvas.toDataURL().split(",")[1]
    }, width)
    return Buffer.from(data, "base64")
  }
  const before = await png(32)
  const after = await png(64)
  writeFileSync(path, before)
  git(repo, "add", "diagram.png")
  git(repo, "commit", "-m", "Add diagram")
  writeFileSync(path, after)
  writeFileSync(join(repo, "README.md"), "Diagram updated\n")
  writeFileSync(join(repo, "caption.txt"), "Caption\n")
  git(repo, "add", "caption.txt")
  writeFileSync(join(repo, "scratch.txt"), "Untracked\n")
  await openGit(page, seed.dmChannelIds.claude)
  const inspector = page.getByTestId("diff-inspector")
  function revision(side: string) {
    return page.waitForResponse((response) => {
      const url = new URL(response.url())
      return (
        url.pathname === "/api/git-image" &&
        url.searchParams.get("side") === side
      )
    })
  }
  const [oldResponse, newResponse] = await Promise.all([
    revision("before"),
    revision("after"),
    inspector.getByTitle("diagram.png", { exact: true }).click(),
  ])
  await expect(inspector.getByTestId("git-document")).toHaveText("diagram.png")
  await expect(
    inspector.getByRole("tab", { name: "Side-by-side" }),
  ).toHaveAttribute("aria-selected", "true")
  for (const [side, response, bytes, width] of [
    ["Before", oldResponse, before, 32],
    ["After", newResponse, after, 64],
  ] as const) {
    expect(response.status()).toBe(200)
    expect(new URL(response.url()).searchParams.get("token")).toBe(TEST_TOKEN)
    expect(await response.body()).toEqual(bytes)
    const img = inspector.getByRole("img", { name: `${side} · diagram.png` })
    await expect(img).toBeVisible()
    await expect(img).toHaveJSProperty("naturalWidth", width)
  }
  const img = inspector.getByRole("img", { name: "After · diagram.png" })
  await inspector.getByRole("tab", { name: "Overlay" }).click()
  await inspector.getByRole("slider", { name: /Opacity/ }).fill("75")
  await expect(img).toHaveCSS("opacity", "0.75")
  await inspector.getByRole("tab", { name: "Slider" }).click()
  await inspector.getByRole("slider", { name: "Divider position" }).fill("25")
  await expect(img.locator("..")).toHaveCSS("clip-path", /25%/)
  await inspector.getByRole("tab", { name: "Side-by-side" }).click()
  await expect(img.locator("..")).toHaveCSS("clip-path", "none")
  await expect(img).toHaveCSS("opacity", "1")
})

test("Quick Commit respects staging, tracked scope and IME, then opens a pinned History diff", async ({
  boot,
  page,
}) => {
  const { repo, seed } = await boot()
  writeFileSync(join(repo, "notes.txt"), "initial\n")
  git(repo, "add", "notes.txt")
  git(repo, "commit", "-m", "Track notes")
  const base = git(repo, "rev-parse", "HEAD")
  writeFileSync(join(repo, "README.md"), "published version\n")
  writeFileSync(join(repo, "notes.txt"), "revised\n")
  writeFileSync(join(repo, "new.txt"), "untracked\n")
  await openGit(page, seed.dmChannelIds.claude)
  const panel = page.getByTestId("diff-inspector")
  const button = (name: string) =>
    panel.getByRole("button", { name, exact: true })
  const message = panel.getByRole("textbox", { name: "Commit message" })
  await expect(button("Commit tracked (2)")).toBeVisible()
  await button("Stage README.md").click()
  const subject = "发布文档"
  await message.fill(subject)
  await expect(button("Commit staged (1)")).toBeEnabled()
  expect(git(repo, "diff", "--cached", "--name-only")).toBe("README.md")

  // Enter during composition must pass through to the IME with its default action intact.
  for (const modifier of [{ isComposing: true }, { keyCode: 229 }]) {
    expect(
      await message.evaluate(
        (element, init) =>
          element.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Enter",
              bubbles: true,
              cancelable: true,
              ...init,
            }),
          ),
        modifier,
      ),
    ).toBe(true)
  }
  expect(git(repo, "rev-parse", "HEAD")).toBe(base)
  await message.press("Enter")
  await expect(button("Commit tracked (1)")).toBeVisible()
  const published = git(repo, "rev-parse", "HEAD")
  expect(git(repo, "log", "-1", "--format=%s")).toBe(subject)
  expect(git(repo, "status", "--porcelain")).toBe("M notes.txt\n?? new.txt")
  await message.fill("Revise notes")
  await message.press("Enter")
  await expect(
    panel.getByText("Click + to stage untracked files first"),
  ).toBeVisible()
  expect(git(repo, "status", "--porcelain")).toBe("?? new.txt")
  await button("Stage new.txt").click()
  await message.fill("Publish new file")
  await expect(button("Commit staged (1)")).toBeEnabled()
  await message.press("Enter")
  await expect(panel.getByText("Working tree is clean")).toBeVisible()
  await expect(message).toHaveCount(0)
  expect(git(repo, "status", "--porcelain")).toBe("")

  writeFileSync(join(repo, "README.md"), "unpublished edit\n")
  await expect(button("Commit tracked (1)")).toBeVisible()
  await panel.getByRole("tab", { name: "History" }).click()
  await panel.getByRole("button", { name: new RegExp(subject) }).click()
  await panel.getByTitle("README.md", { exact: true }).click()
  const tab = page.getByTestId("git-document")
  await expect(tab).toContainText("README.md")
  await expect(tab).toContainText(published.slice(0, 7))
  const drawer = page.getByTestId("diff-drawer")
  await expect(
    drawer.getByText("published version", { exact: true }),
  ).toBeVisible()
  await expect(drawer).not.toContainText("unpublished edit")
  await expect(drawer.getByRole("button", { name: /Discard/ })).toHaveCount(0)
})

test("ACP drafts a commit without submitting or overwriting in-flight edits", async ({
  boot,
  root,
  page,
}) => {
  const stream = controlled(root)
  const { repo, seed } = await boot({
    presets: { "claude-code": stream.preset },
  })
  const head = git(repo, "rev-parse", "HEAD")
  writeFileSync(join(repo, "README.md"), "draftable change\n")
  await openGit(page, seed.dmChannelIds.claude)
  const panel = page.getByTestId("diff-inspector")
  const generate = panel.getByLabel("AI Generate Commit Message")
  const message = panel.getByRole("textbox", { name: "Commit message" })
  await generate.click()
  await expect
    .poll(
      () =>
        existsSync(stream.promptLog) && readFileSync(stream.promptLog, "utf8"),
    )
    .toContain("+draftable change")
  await message.fill("Keep my manual subject")
  stream.chunk("Late suggestion")
  stream.finish()
  await expect(generate).toBeEnabled()
  await expect(panel.getByRole("alert")).toHaveCount(0)
  await expect(message).toHaveValue("Keep my manual subject")
  await message.clear()
  await generate.click()
  await expect(message).toHaveValue("hello from mock")
  await expect(
    panel.getByRole("button", { name: "Commit tracked (1)" }),
  ).toBeEnabled()
  expect(git(repo, "rev-parse", "HEAD")).toBe(head)
  expect(git(repo, "diff", "--name-only")).toBe("README.md")
})

test("branch search, create and checkout respect occupied branches before isolation", async ({
  boot,
  page,
  root,
}) => {
  const { repo, seed, daemon } = await boot()
  const occupied = join(root, "occupied")
  git(repo, "worktree", "add", "-b", "review/busy", occupied)
  await page.getByTestId(`nav-channel-${seed.dmChannelIds.claude}`).click()
  const label = { name: "Branch and worktree" }
  const trigger = page.getByRole("button", label)
  await trigger.click()
  const dialog = page.getByRole("dialog", label)
  const button = (name: string) =>
    dialog.getByRole("button", { name, exact: true })
  const search = dialog.getByRole("searchbox", { name: "Search branches" })
  await expect(button("main")).toHaveAttribute("aria-current", "true")
  await search.fill("busy")
  await expect(button("main")).toHaveCount(0)
  const busy = button("review/busy In use")
  await expect(busy).toBeVisible()
  await expect(busy).toBeDisabled()
  const feature = "review/fresh"
  await search.fill(feature)
  await expect(dialog.getByText("No matching branches")).toBeVisible()
  await button("Create branch").click()
  await expect(dialog.getByLabel("Branch name")).toHaveValue(feature)
  await button("Create and switch").click()
  const expectCheckout = async (branch: string) => {
    await expect(button(branch)).toHaveAttribute("aria-current", "true")
    expect(git(repo, "branch", "--show-current")).toBe(branch)
    expect(git(repo, "status", "--porcelain")).toBe("")
  }
  await expectCheckout(feature)
  await button("main").click()
  await expectCheckout("main")
  await button(feature).click()
  await expectCheckout(feature)
  await expect(busy).toBeDisabled()
  await button("New isolated thread from here").click()
  await expect(trigger).toContainText("heph/")
  const { worktrees } = await daemon.rpc<{
    worktrees: { path: string; branch: string }[]
  }>("workbench.snapshot")
  expect(worktrees).toHaveLength(1)
  const [tree] = worktrees
  await expect(trigger).toHaveText(tree.branch)
  expect(git(tree.path, "branch", "--show-current")).toBe(tree.branch)
  expect(git(tree.path, "rev-parse", "HEAD")).toBe(
    git(repo, "rev-parse", feature),
  )
  expect(git(repo, "branch", "--show-current")).toBe(feature)
})

function bootPlugins(root: string, boot: Boot) {
  const extraOverlayPlugins: Record<string, { enabled: boolean }> = {}
  for (const name of ["forge", "latex", "pdf-preview"]) {
    const id = `heph.${name}`
    const src = join(REPO_ROOT, "../heph-plugins/plugins", name)
    const dest = join(root, "home", "plugins", id)
    for (const file of ["heph-plugin.json", "dist"]) {
      cpSync(join(src, file), join(dest, file), { recursive: true })
    }
    extraOverlayPlugins[id] = { enabled: true }
  }
  // Keep Git available to Forge without inheriting the developer's TeX binaries.
  const bin = join(root, "bin")
  mkdirSync(bin)
  symlinkSync(
    execFileSync("which", ["git"], { encoding: "utf8" }).trim(),
    join(bin, "git"),
  )
  return boot({
    extraOverlayPlugins,
    env: { PATH: bin, HEPH_FORGE_SECRET_BACKEND: "file" },
  })
}

test("Forge account saves the secret only through its dedicated endpoint", async ({
  boot,
  root,
  page,
}) => {
  await bootPlugins(root, boot)
  await page.getByTestId("sidebar-settings-button").click()
  await page.getByTestId("nav-settings-plugins").click()
  await page.getByTestId("plugin-row-heph.forge").click()
  const accountsResponse = () =>
    page.waitForResponse(
      (r) =>
        r.url().endsWith("/api/rpc") &&
        r.request().postDataJSON().method === "forge.accounts",
    )
  const initial = accountsResponse()
  await page.getByRole("button", { name: "Open plugin settings" }).click()
  await initial
  const settings = page
    .locator("section[data-layout=form]")
    .filter({ hasText: "Forge & Accounts" })
  await expect(settings).toHaveCSS("overflow", "auto")
  await settings.getByRole("button", { name: "Add account" }).click()
  const form = page.getByRole("dialog", { name: "Add account" })
  await form.getByPlaceholder("Label").fill("Wave Nine")
  await form.getByPlaceholder("Username").fill("heph-test")
  const token = "wave9-private-test-token"
  const rpc: Response[] = []
  const record = (response: Response) => {
    if (response.url().endsWith("/api/rpc")) rpc.push(response)
  }
  page.on("response", record)
  await form.locator('input[type="password"]').fill(token)
  const posted = page.waitForResponse((r) =>
    /\/plugins\/heph\.forge\/accounts\/[^/]+\/secret$/.test(
      new URL(r.url()).pathname,
    ),
  )
  const refreshed = accountsResponse()
  await form.getByRole("button", { name: "Save" }).click()
  const response = await posted
  expect(response.ok()).toBe(true)
  expect(response.request().method()).toBe("POST")
  expect(response.request().postData()).toBe(token)
  await expect(form).toHaveCount(0)
  await expect(settings).toContainText("heph-test · github.com · File")
  expect((await (await refreshed).json()).result.accounts).toMatchObject([
    { label: "Wave Nine", hasSecret: true, secretBackend: "file" },
  ])
  page.off("response", record)
  for (const call of rpc) {
    expect(call.request().postData()).not.toContain(token)
    expect(await call.text()).not.toContain(token)
  }
  expect(await page.content()).not.toContain(token)
})

test("Overleaf Sync opens Git Changes, PDF Preview and the LaTeX setup dialog", async ({
  boot,
  root,
  page,
}) => {
  const { repo, seed } = await bootPlugins(root, boot)
  git(repo, "remote", "add", "origin", "https://git.overleaf.com/wave9")
  writeFileSync(join(repo, "main.tex"), "Wave Nine")
  const document = await page.context().newPage()
  await document.setContent("<p>Wave Nine</p>")
  await document.pdf({ path: join(repo, "main.pdf") })
  await document.close()
  await page.getByTestId(`nav-channel-${seed.dmChannelIds.claude}`).click()
  const forge = page
    .getByTestId("right-edge-chrome")
    .getByRole("button", { name: "Forge", exact: true })
  await forge.click()
  const panel = page.locator(".heph-forge")
  await expect(panel).toContainText("Overleaf Sync")
  await expect(panel).toContainText("main → No upstream")
  await expect(panel).toContainText("↑ 0 ahead · ↓ 0 behind")
  await expect(panel).toContainText("main.tex")
  await panel.getByRole("button", { name: "Open Git Changes" }).click()
  await expect(page.getByTestId("diff-inspector")).toContainText("main.tex")
  await forge.click()
  await panel.getByRole("button", { name: "Preview PDF · main.pdf" }).click()
  await expect(page.locator(".heph-pdf canvas")).toBeVisible()
  await forge.click()
  const dialogs: string[] = []
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.type())
    await dialog.dismiss()
  })
  const methods: string[] = []
  // Block an accidental installer request even if the dialog regresses.
  await page.route("**/api/rpc", (route) => {
    const method = route.request().postDataJSON().method
    methods.push(method)
    return method === "latex.installTinyTex" ? route.abort() : route.continue()
  })
  await panel.getByRole("button", { name: "Build PDF" }).click()
  const latex = page.locator(".heph-latex")
  await expect(latex.getByText("Setup required")).toHaveClass(/bg-status-warn/)
  expect(methods).toContain("latex.detect")
  await expect(latex).toContainText("Missing · latexmk")
  const name = "Install TinyTeX + latexmk"
  await latex.getByRole("button", { name }).click()
  const confirm = page.getByRole("dialog", { name })
  await expect(confirm).toContainText("Shell profiles stay unchanged.")
  await expect(confirm.locator("code")).toHaveText(
    join(
      root,
      "home",
      process.platform === "darwin" ? "Library/TinyTeX" : ".TinyTeX",
    ),
  )
  await confirm.getByRole("button", { name: "Cancel" }).click()
  await expect(confirm).toHaveCount(0)
  await expect(latex.getByText("Setup required")).toBeVisible()
  expect(dialogs).toEqual([])
  expect(methods).not.toContain("latex.installTinyTex")
})
