import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { expect, type Locator, type Page, test } from "@playwright/test"
import {
  freePort,
  REPO_ROOT,
  rmTmp,
  startDaemon,
  TEST_TOKEN,
  tmpRoot,
  waitFor,
} from "./fixtures/daemon-harness.js"

const fixtures = path.join(REPO_ROOT, "tests/e2e/fixtures")
let home: string

function pid() {
  const value = Number(readFileSync(path.join(home, "daemon.pid"), "utf8"))
  if (!Number.isSafeInteger(value) || value <= 1)
    throw new Error("Invalid daemon PID")
  return value
}

test.use({ locale: "en-US", actionTimeout: 15000 })
const errors: string[] = []
test.beforeEach(async ({ page }) => {
  errors.length = 0
  page.on("pageerror", (e) => errors.push(e.message))
  page.on("console", (m) => {
    if (m.type() === "error")
      errors.push(`${m.text()} ${m.location().url.split("?")[0]}`)
  })
  home = tmpRoot("install")
  const daemon = await startDaemon({
    homeDir: home,
    port: await freePort(),
    preload: pathToFileURL(path.join(fixtures, "record-daemon.mjs")).href,
  })
  expect(pid()).toBe(daemon.proc.pid)
  await page.goto(`${daemon.url}/?token=${TEST_TOKEN}`)
  await page.getByTestId("onboarding-skip").click()
})

test.afterEach(async ({ page }) => {
  // Let the last render load its fonts before stopping the asset server.
  if (!page.isClosed()) {
    await page.evaluate(async () => {
      await document.fonts.ready
    })
    await page.close()
  }
})

test.afterEach(async () => {
  if (!home) return
  try {
    if (!existsSync(path.join(home, "daemon.pid"))) return
    const current = pid()
    process.kill(current, "SIGTERM")
    await waitFor(
      () => {
        try {
          process.kill(current, 0)
          return false
        } catch {
          return true
        }
      },
      8000,
      "daemon shutdown",
    )
  } finally {
    rmTmp(home)
  }
})

test.afterEach(() => {
  expect(errors).toEqual([])
})

async function settings(page: Page) {
  await page.getByTestId("sidebar-settings-button").click()
  await page.getByTestId("nav-settings-plugins").click()
  await expect(page.getByTestId("plugin-row-@core/acp-runtime")).toBeVisible()
}

async function restart(page: Page) {
  const before = pid()
  const origin = new URL(page.url()).origin
  const button = page.getByTestId("restart-daemon-button")
  await expect(button).toBeVisible()
  await Promise.all([
    page.waitForEvent("load", { timeout: 20000 }),
    button.click(),
  ])
  expect(new URL(page.url()).origin).toBe(origin)
  expect(pid()).not.toBe(before)
  await expect(page.getByTestId("settings-plugins-view")).toBeVisible()
  expect(
    await page.evaluate(() =>
      sessionStorage.getItem("heph.pendingPluginRestartContext"),
    ),
  ).toBeNull()
}

async function install(page: Page, id: string, dir: string) {
  await settings(page)
  await page.getByTestId("install-plugin-button").click()
  await page.getByTestId("install-plugin-spec").fill(dir)
  await page.getByTestId("install-plugin-submit").click()
  await expect(page.getByTestId(`plugin-row-${id}`)).toBeVisible()
  await restart(page)
  await expect(page.getByTestId("plugins-detail-panel")).toContainText(id)
  await expect(page.getByTestId(`plugin-remove-${id}`)).toBeVisible()
}

async function remove(page: Page, id: string, control?: Locator) {
  const row = page.getByTestId(`plugin-row-${id}`)
  await row.click()
  await page.getByTestId(`plugin-remove-${id}`).click()
  await restart(page)
  if (control) await expect(control).toHaveCount(0)
  await expect(row).toHaveCount(0)
  await expect(page.getByTestId("restart-daemon-button")).toHaveCount(0)
}

function rpcResponse(page: Page, method: string) {
  return page
    .waitForResponse(
      (response) =>
        response.url().endsWith("/api/rpc") &&
        response.request().postDataJSON()?.method === method,
    )
    .then(async (response) => (await response.json()).result)
}

test("shipped import map resolves every plugin export to a live host value", async ({
  page,
}) => {
  const invalid = await page.evaluate(async () => {
    const runtime = Reflect.get(window, "__HEPH_RUNTIME__")
    const modules = {
      "@heph/plugin-sdk": "sdk",
      "@heph/plugin-sdk/client": "sdk",
      "@heph/ui": "ui",
      react: "react",
      "react/jsx-runtime": "jsxRuntime",
      "react-dom": "reactDOM",
      "react-dom/client": "reactDOMClient",
      "lucide-react": "icons",
    }
    const missing: string[] = []
    for (const [id, key] of Object.entries(modules)) {
      const bridge = await import(id)
      const host = runtime[key]
      const names = new Set([...Object.keys(bridge), ...Object.keys(host)])
      for (const name of names) {
        if (name.startsWith("__")) continue
        if (bridge[name] === undefined || bridge[name] !== host[name])
          missing.push(`${id}.${name}`)
      }
    }
    return missing
  })
  expect(invalid).toEqual([])
})

test("GitHub themes apply and uninstall live", async ({ page }) => {
  const id = "heph.github-vscode-theme"
  const before = pid()
  await settings(page)
  const row = page.getByTestId(`plugin-row-${id}`)
  const restartButton = page.getByTestId("restart-daemon-button")
  const appearance = page.getByTestId("nav-settings-preferences")
  const theme = page.getByTestId("color-theme")
  const style = page.locator("style#heph-plugin-theme")
  const choose = async (name: string) => {
    await theme.click()
    await page.getByRole("option", { name, exact: true }).click()
    await expect(theme).toContainText(name)
  }
  const colors = async (canvas: string, surface: string) => {
    await expect
      .poll(() =>
        page.evaluate(() => {
          const css = getComputedStyle(document.documentElement)
          return ["--bg-canvas", "--bg-surface"].map((key) =>
            css.getPropertyValue(key).trim(),
          )
        }),
      )
      .toEqual([canvas, surface])
  }
  await page.getByTestId("install-plugin-button").click()
  await page
    .getByTestId("install-plugin-spec")
    .fill(path.join(REPO_ROOT, "catalog/plugins/github-vscode-theme"))
  const installed = rpcResponse(page, "plugin.install")
  const listed = rpcResponse(page, "plugin.list")
  await page.getByTestId("install-plugin-submit").click()
  expect(await installed).toMatchObject({ id, requiresRestart: false })
  expect(await listed).toContainEqual(
    expect.objectContaining({ id, pendingRestart: false }),
  )
  await expect(row).toBeVisible()
  await expect(restartButton).toHaveCount(0)
  await appearance.click()
  await choose("GitHub Dark Default")
  await colors("#010409", "#0d1117")
  await choose("GitHub Default (Auto)")
  const light = page.getByRole("tab", { name: "Light", exact: true })
  const dark = page.getByRole("tab", { name: "Dark", exact: true })
  await light.click()
  await colors("#f6f8fa", "#ffffff")
  await dark.click()
  await colors("#010409", "#0d1117")
  await choose("GitHub Dark Dimmed")
  await light.click()
  await expect(theme).toContainText("Heph Default")
  await expect(style).toHaveCount(0)
  await choose("GitHub Dark Default")
  await colors("#010409", "#0d1117")
  await page.getByTestId("nav-settings-plugins").click()
  await row.click()
  await expect(style).toHaveCount(1)
  const removed = rpcResponse(page, "plugin.remove")
  await page.getByTestId(`plugin-remove-${id}`).click()
  expect(await removed).toMatchObject({ id, requiresRestart: false })
  await expect(row).toHaveCount(0)
  await expect(style).toHaveCount(0)
  await expect(restartButton).toHaveCount(0)
  await appearance.click()
  await expect(theme).toContainText("Heph Default")
  expect(pid()).toBe(before)
})

test("native hybrid plugin shares the workbench and persists command results", async ({
  page,
}) => {
  const id = "heph.sample-native"
  await install(page, id, path.join(fixtures, "sample-native-plugin"))
  await page.getByTestId("sidebar-back-button").click()
  const item = page.getByTestId("sidebar-slot-sample-native")
  await item.click()
  const snapshot = page.getByTestId("sample-snapshot")
  await expect(snapshot).toHaveText("en light")
  await page.emulateMedia({ colorScheme: "dark" })
  await expect(snapshot).toHaveText("en dark")
  const count = page.getByTestId("sample-count")
  await expect(count).toHaveText("0")
  await page.getByRole("button", { name: "Run /sample" }).click()
  await expect(count).toHaveText("1")
  await page.reload()
  await page.getByTestId("onboarding-skip").click()
  await item.click()
  await expect(count).toHaveText("1")
  await settings(page)
  await remove(page, id, item)
  await page.getByTestId("sidebar-back-button").click()
  await expect(item).toHaveCount(0)
})

function writePlugin(id: string, source: string, client?: string) {
  const dir = path.join(home, id)
  mkdirSync(dir)
  writeFileSync(
    path.join(dir, "heph-plugin.json"),
    JSON.stringify({
      apiVersion: 1,
      id,
      name: id,
      kind: client ? "hybrid" : "host",
      host: "./index.js",
      version: "1.0.0",
      client: client ? "./client.js" : undefined,
    }),
  )
  writeFileSync(path.join(dir, "index.js"), source)
  if (client) writeFileSync(path.join(dir, "client.js"), client)
  return dir
}

test("client failure is distinguished from host failure after restart", async ({
  page,
}) => {
  const id = "heph-sample-client-error"
  const dir = writePlugin(
    id,
    "export default function apply() {}",
    'export default function apply() { throw new Error("client initialization failed") }',
  )
  await install(page, id, dir)
  await expect(
    page
      .getByTestId(`plugin-row-${id}`)
      .getByText("Client failed", { exact: true }),
  ).toBeVisible()
  await expect(page.getByTestId("plugin-error-detail")).toContainText(
    "client initialization failed",
  )
})

test("restart preserves the selected blocked plugin and names the missing service", async ({
  page,
}) => {
  const id = "heph-sample-blocked"
  const dir = writePlugin(
    id,
    'export default { inject: ["sampleStorage"], apply() {} }',
  )
  await install(page, id, dir)
  await expect(
    page.getByTestId(`plugin-row-${id}`).getByText("Blocked", { exact: true }),
  ).toBeVisible()
  await expect(page.getByTestId("plugins-detail-panel")).toContainText(
    "sampleStorage",
  )
})

test("broken plugin reports its error and can be removed", async ({ page }) => {
  const id = "heph-sample-broken"
  const message = "intentional broken plugin boom"
  const dir = writePlugin(
    id,
    `export default function apply() { throw new Error("${message}") }`,
  )
  await install(page, id, dir)
  const row = page.getByTestId(`plugin-row-${id}`)
  await expect(row.getByText("Host failed", { exact: true })).toBeVisible()
  await row.click()
  await expect(page.getByTestId("plugin-error-detail")).toContainText(message)
  await remove(page, id)
  await expect(page.getByTestId("plugin-error-detail")).toHaveCount(0)
})
