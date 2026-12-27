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
import { ensureSynapse } from "./fixtures/synapse.js"

const fixtures = path.join(REPO_ROOT, "tests/e2e/fixtures")
let home: string

function pid() {
  const value = Number(readFileSync(path.join(home, "daemon.pid"), "utf8"))
  if (!Number.isSafeInteger(value) || value <= 1)
    throw new Error("Invalid daemon PID")
  return value
}

test.use({ locale: "en-US", actionTimeout: 15000 })
test.beforeEach(async ({ page }) => {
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
  await page.getByTestId("onboarding-skip").click()
  await expect(page.getByTestId("sidebar-settings-button")).toBeVisible()
}

async function install(page: Page, id: string, dir: string) {
  await settings(page)
  await page.getByTestId("install-plugin-button").click()
  await page.getByTestId("install-plugin-spec").fill(dir)
  await page.getByTestId("install-plugin-submit").click()
  await expect(page.getByTestId(`plugin-row-${id}`)).toBeVisible()
  await restart(page)
}

async function remove(page: Page, id: string, control?: Locator) {
  const row = page.getByTestId(`plugin-row-${id}`)
  await row.click()
  await page.getByTestId(`plugin-remove-${id}`).click()
  await restart(page)
  if (control) await expect(control).toHaveCount(0)
  await settings(page)
  await expect(row).toHaveCount(0)
  await expect(page.getByTestId("restart-daemon-button")).toHaveCount(0)
}

test("native plugin calls its host RPC and uninstalls", async ({ page }) => {
  const id = "heph-sample-hello"
  await install(page, id, path.join(fixtures, "sample-native-plugin"))
  const pill = page.getByTestId("topbar-pill-sample-hello-pill")
  await expect(pill).toBeVisible()
  await pill.click()
  await expect(page.getByTestId("sample-hello-greeting")).toHaveText(
    "hello from native plugin",
  )
  await settings(page)
  await remove(page, id, pill)
})

test("Synapse installs from its directory alone", async ({ page }) => {
  await install(page, "dsh-synapse", await ensureSynapse())
  const toggle = page.locator(".dsh-synapse-switch")
  await expect(toggle).toBeVisible()
  await toggle.locator('[data-view="map"]').click()
  await expect(page.locator(".dsh-synapse-overlay iframe")).toBeVisible()
  await toggle.locator('[data-view="dialog"]').click()
  await settings(page)
  await expect(page.getByTestId("plugin-row-@core/dsh-compat")).toBeVisible()
  await remove(page, "dsh-synapse", toggle)
  await expect(page.getByTestId("plugin-row-@core/dsh-compat")).toHaveCount(0)
})

test("broken plugin reports its error and can be removed", async ({ page }) => {
  const id = "heph-sample-broken"
  const dir = path.join(home, id)
  mkdirSync(dir)
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: id,
      type: "module",
      main: "./index.js",
      version: "1.0.0",
    }),
  )
  const message = "intentional broken plugin boom"
  writeFileSync(
    path.join(dir, "index.js"),
    `export default function apply() { throw new Error("${message}") }`,
  )
  await install(page, id, dir)
  await settings(page)
  const row = page.getByTestId(`plugin-row-${id}`)
  await expect(row.getByText("Error", { exact: true })).toBeVisible()
  await row.click()
  await expect(page.getByTestId("plugin-error-detail")).toContainText(message)
  await remove(page, id)
  await expect(page.getByTestId("plugin-error-detail")).toHaveCount(0)
})
