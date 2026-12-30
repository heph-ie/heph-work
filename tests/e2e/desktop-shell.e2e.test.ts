/// <reference lib="dom" />
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import {
  _electron,
  type ElectronApplication,
  expect,
  type Locator,
  test,
} from "@playwright/test"
import {
  freePort,
  initGitRepo,
  REPO_ROOT,
  rmTmp,
  tmpRoot,
  writeOverlay,
} from "./fixtures/daemon-harness.js"

const desktop = path.join(REPO_ROOT, "apps/desktop")
const bundle = path.join(desktop, "release/Heph Work.app/Contents")
const packaged = path.join(bundle, "MacOS/Heph Work")
const useBundle = process.env.HEPH_E2E_PACKAGED === "1"
const executablePath = useBundle
  ? packaged
  : path.join(
      desktop,
      "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
    )
const entry = useBundle
  ? path.join(bundle, "Resources/app")
  : path.join(desktop, "dist/main.js")

async function position(locator: Locator) {
  await expect(locator).toBeVisible()
  return locator.evaluate((element) => {
    const { x, y, height } = element.getBoundingClientRect()
    return { x, centerY: y + height / 2 }
  })
}

async function stopDaemon(home: string, port: number) {
  const state = path.join(home, "daemon.json")
  if (!existsSync(state)) return
  const record = JSON.parse(readFileSync(state, "utf8"))
  expect(record.port).toBe(port)
  const pid = record.pid
  if (!Number.isSafeInteger(pid) || pid <= 1)
    throw new Error("Invalid detached daemon pid")
  function signal(sig: NodeJS.Signals | 0) {
    try {
      return process.kill(pid, sig)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false
      throw error
    }
  }
  if (!signal("SIGTERM")) return
  try {
    await expect.poll(() => signal(0), { timeout: 5000 }).toBe(false)
  } catch {
    signal("SIGKILL")
    await expect.poll(() => signal(0)).toBe(false)
  }
}

test("macOS desktop window chrome, drawers and persistent preferences", async () => {
  test.skip(
    process.platform !== "darwin" && !existsSync(executablePath),
    "macOS Electron.app unavailable on this runner",
  )
  const port = await freePort()
  const home = tmpRoot("desktop")
  let app: ElectronApplication | undefined
  const errors: string[] = []
  try {
    const repo = path.join(home, "project")
    await initGitRepo(repo)
    const skill = path.join(repo, ".agents/skills/desktop-check")
    mkdirSync(skill, { recursive: true })
    writeFileSync(
      path.join(skill, "SKILL.md"),
      "---\nname: desktop-check\ndescription: Desktop smoke test\n---\nCheck desktop.",
    )
    writeOverlay({
      profile: "desktop",
      homeDir: home,
      port,
      presets: { codex: { scenario: "default" } },
    })
    app = await _electron.launch({
      executablePath,
      args: [entry, `--user-data-dir=${home}/user-data`],
      env: {
        ...process.env,
        HOME: home,
        HEPH_HOME: home,
        HEPH_PORT: String(port),
      },
    })
    const page = await app.firstWindow()
    page.on("console", (m) => {
      if (m.type() === "error")
        errors.push(`${m.text()} ${m.location().url.split("?")[0]}`)
    })
    page.on("pageerror", (error) => errors.push(error.message))
    const byId = (id: string) => page.getByTestId(id)
    errors.push(...(await page.pageErrors()).map((error) => error.message))
    await byId("onboarding-project-path").fill(repo)
    expect(
      await page.evaluate(() => {
        const bridge = window as Window & {
          __HEPH_DESKTOP__?: unknown
          __HEPH_DAEMON__?: { token: string }
        }
        return {
          desktop: bridge.__HEPH_DESKTOP__,
          authenticated: Boolean(bridge.__HEPH_DAEMON__?.token),
        }
      }),
    ).toEqual({
      desktop: { isDesktop: true, platform: "darwin" },
      authenticated: true,
    })
    await byId("onboarding-next").click()
    await byId("onboarding-preset-codex").click()
    await byId("onboarding-finish").click()
    await byId("composer-input").fill("Desktop shell check")
    await byId("composer-send").click()
    const toggle = byId("sidebar-toggle")
    const settings = byId("sidebar-settings-button")
    const sidebar = byId("sidebar")
    const header = page.locator("main header.app-drag")
    const terminal = byId("inspector-terminal-button")
    const inspector = byId("inspector-toggle-button")
    const search = byId("header-search-button")
    await expect(inspector).toBeVisible()
    const composer = byId("composer-input")
    await composer.fill("/")
    await byId("slash-menu")
      .getByText(/desktop-check/)
      .click()
    await expect(composer).toHaveJSProperty("textContent", "/desktop-check ")
    await composer.fill("")
    await expect(sidebar).not.toContainText("Heph Work")
    await expect(
      sidebar.locator(
        'img[alt*="Heph Work"],[aria-label="Heph Work"],[data-testid*="logo"]',
      ),
    ).toHaveCount(0)
    const origin = await position(toggle)
    expect(
      Math.abs(origin.centerY - (await position(header)).centerY),
    ).toBeLessThanOrEqual(1)
    expect(
      Math.abs(origin.centerY - (await position(settings)).centerY),
    ).toBeLessThanOrEqual(1)
    expect(
      await page.locator("main").evaluate((el) => el.getBoundingClientRect().y),
    ).toBeLessThanOrEqual(10)
    for (const region of [header, byId("sidebar-header")]) {
      await expect(region).toHaveCSS("-webkit-app-region", "drag")
      await expect(region).not.toHaveCSS("pointer-events", "none")
    }
    // Verify an empty spot in SheetHeader resolves to an effective `drag`
    // region (walking up from the hit node just like Chromium's compositor).
    const emptyHeaderDrag = await header.evaluate((el) => {
      const { x, y, width, height } = el.getBoundingClientRect()
      let node = document.elementFromPoint(x + width * 0.65, y + height / 2)
      while (node) {
        const region =
          getComputedStyle(node).getPropertyValue("-webkit-app-region")
        if (region === "drag" || region === "no-drag") return region
        node = node.parentElement
      }
      return "none"
    })
    expect(emptyHeaderDrag).toBe("drag")

    // Every button must resolve to `no-drag` first (front-to-back) with zero
    // `drag` elements sitting in front of the button or its reserve layer.
    for (const button of [terminal, inspector, settings, toggle, search]) {
      const hitCheck = await button.evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect()
        const stack = document.elementsFromPoint(x + width / 2, y + height / 2)
        let firstRegion = "none"
        let dragBeforeButton = false
        let sawButton = false
        for (const node of stack) {
          const region =
            getComputedStyle(node).getPropertyValue("-webkit-app-region")
          if (
            firstRegion === "none" &&
            (region === "drag" || region === "no-drag")
          ) {
            firstRegion = region
          }
          if (!sawButton && region === "drag") {
            dragBeforeButton = true
          }
          if (node === el) sawButton = true
        }
        return { firstRegion, sawButton, dragBeforeButton }
      })
      expect(hitCheck, String(button)).toEqual({
        firstRegion: "no-drag",
        sawButton: true,
        dragBeforeButton: false,
      })
    }
    for (const collapsed of [true, false]) {
      await toggle.click()
      await expect(header.getByTestId("sidebar-toggle")).toBeVisible({
        visible: collapsed,
      })
      await expect(sidebar).toHaveAttribute("data-collapsed", String(collapsed))
      await sidebar.evaluate(async (element) => {
        await Promise.all(
          element.getAnimations().map((animation) => animation.finished),
        )
      })
      const current = await position(toggle)
      expect.soft(Math.abs(current.x - origin.x)).toBeLessThanOrEqual(1)
      expect
        .soft(Math.abs(current.centerY - origin.centerY))
        .toBeLessThanOrEqual(1)
    }
    await search.click()
    await expect(byId("global-search-modal")).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(byId("global-search-modal")).toBeHidden()
    for (const [button, panel] of [
      [inspector, byId("inspector-resize-handle")],
      [terminal, byId("bottom-terminal-drawer")],
      [settings, byId("sidebar-back-button")],
    ] as const) {
      await button.click()
      await expect(panel).toBeVisible()
      if (button === terminal) {
        const rows = panel.locator(".xterm-rows")
        await expect(rows).toHaveText(/\S/)
        const session = await rows.elementHandle()
        await settings.click()
        await expect(byId("sidebar-back-button")).toBeVisible()
        await expect(panel).toBeHidden()
        await byId("sidebar-back-button").click()
        await expect(panel).toBeVisible()
        expect(
          await rows.evaluate((node, before) => node === before, session),
        ).toBe(true)
      }
      await button.click()
      await expect(panel).toBeHidden()
    }
    await settings.click()
    await page.getByText("简体中文", { exact: true }).click()
    await page.getByText("深色", { exact: true }).click()
    const html = page.locator("html")
    await expect(html).toHaveAttribute("data-theme", "dark")
    await page.reload({ waitUntil: "networkidle" })
    await expect(settings).toBeVisible()
    await expect(html).toHaveAttribute("lang", "zh-CN")
    await expect(html).toHaveAttribute("data-theme", "dark")

    const daemonPid = () =>
      JSON.parse(readFileSync(path.join(home, "daemon.json"), "utf8")).pid
    const lockPath = path.join(home, "daemon.lock")
    const lock = () => JSON.parse(readFileSync(lockPath, "utf8"))
    const before = daemonPid()
    const original = lock()
    expect(original).toMatchObject({
      ownerKind: "desktop-managed",
      pid: before,
      port,
      daemonInstanceId: expect.any(String),
    })
    await settings.click()
    await byId("nav-settings-plugins").click()
    await byId("install-plugin-button").click()
    await byId("install-plugin-spec").fill(
      path.join(REPO_ROOT, "tests/e2e/fixtures/sample-native-plugin"),
    )
    await byId("install-plugin-submit").click()
    await expect(byId("plugin-row-heph.sample-native")).toBeVisible()
    await Promise.all([
      page.waitForEvent("load"),
      byId("restart-daemon-button").click(),
    ])
    expect(daemonPid()).not.toBe(before)
    expect(lock().daemonInstanceId).not.toBe(original.daemonInstanceId)
    expect(lock().pid).toBe(daemonPid())
    await expect(byId("plugins-detail-panel")).toContainText(
      "heph.sample-native",
    )
    await expect(byId("restart-daemon-button")).toHaveCount(0)
    await byId("sidebar-back-button").click()
    await expect(byId("sidebar-slot-sample-native")).toBeVisible()

    const desktopApp = app
    const closeWindow = () =>
      desktopApp.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.close()
      })
    const visible = () =>
      desktopApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map((window) => window.isVisible()),
      )
    const runningPid = daemonPid()
    const prompt = page.getByRole("dialog", { name: "关闭 Heph Work？" })
    await closeWindow()
    await expect(prompt).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(prompt).toBeHidden()
    expect(await visible()).toEqual([true])
    await closeWindow()
    await prompt.getByText("记住我的选择").click()
    await prompt.getByRole("button", { name: "最小化到后台" }).click()
    for (let i = 0; i < 2; i++) {
      if (i) await closeWindow()
      await expect.poll(visible).toEqual([false])
      expect(daemonPid()).toBe(runningPid)
      await desktopApp.evaluate(({ app }, second) => {
        if (second) app.emit("second-instance", {}, [], "", {})
        else app.emit("activate", {}, false)
      }, i === 1)
      await expect.poll(visible).toEqual([true])
    }
    await app.close()
    app = undefined
    await expect
      .poll(() => {
        try {
          process.kill(runningPid, 0)
          return true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return false
          throw error
        }
      })
      .toBe(false)
    expect(existsSync(lockPath)).toBe(false)
  } finally {
    try {
      await app?.close()
    } finally {
      try {
        await stopDaemon(home, port)
      } finally {
        rmTmp(home)
      }
    }
    expect(errors).toEqual([])
  }
})
