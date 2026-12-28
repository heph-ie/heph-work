import { readFileSync } from "node:fs"
import { expect, test } from "@playwright/test"

const guest = readFileSync("apps/desktop/dist/browser-guest.cjs", "utf8")

test.beforeEach(async ({ page }) => {
  await page.route("https://picker.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<title>Picker</title>
        <button id="one" style="position:absolute;left:2px;top:2px;width:100px;height:40px">One</button>
        <button id="near" style="position:absolute;left:103px;top:2px;width:40px;height:40px">A</button>
        <button id="two" style="position:absolute;left:500px;top:100px;width:100px;height:40px">Two</button>`,
    }),
  )
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await page.goto("https://picker.test/example?private=yes#fragment")
  // Run the built preload with only Electron's IPC and main-world APIs stubbed.
  await page.addScriptTag({
    content: `(() => {
      const attach = Element.prototype.attachShadow
      Element.prototype.attachShadow = function(options) {
        const root = attach.call(this, options)
        if (options.mode === "closed") window.pickerRoot = root
        return root
      }
      const exports = {}
      const handlers = {}
      const require = () => ({
        ipcRenderer: {
          on: (key, fn) => handlers[key] = fn,
          send: (key, data) => {
            if (key === "heph:browser-picked") {
              document.body.dataset.result = JSON.stringify(data.selection ?? data)
              handlers["heph:browser-pick-hide-overlay"]({}, {
                requestId: data.requestId,
                navigationGeneration: data.navigationGeneration,
              })
            }
          }
        },
        contextBridge: { executeInMainWorld: ({ func, args }) => func(...args) }
      })
      ${guest}
      document.body.dataset.leaks = "0"
      for (const type of ["keydown", "keypress", "keyup", "beforeinput", "input", "paste"])
        window.addEventListener(type, () => document.body.dataset.leaks++, true)
      handlers["heph:browser-pick-start"]({}, {
        theme: "dark",
        requestId: "picker-req-1",
        navigationGeneration: 1,
      })
      for (const type of ["click", "keydown"])
        document.addEventListener(type, () => document.title = "leak")
    })()`,
  })
})

test("picker annotates an ordered selection without triggering the page", async ({
  page,
}) => {
  await page.mouse.click(20, 20)
  await page.keyboard.down("Shift")
  await page.mouse.click(510, 110)
  await page.keyboard.up("Shift")
  await page.keyboard.insertText("  修改")
  await page.keyboard.press("Shift+Enter")
  await page.keyboard.type("but")
  await page.evaluate(() => navigator.clipboard.writeText("tons  "))
  await page.keyboard.press("ControlOrMeta+v")
  const body = page.locator("body")
  await expect(body).toHaveAttribute("data-leaks", "0")
  expect(await body.getAttribute("data-result")).toBeNull()
  await page.keyboard.press("Control+Enter")
  await expect(body).toHaveAttribute("data-result", /"send"/)
  await expect(body).toHaveAttribute("data-leaks", "0")
  expect(
    JSON.parse((await body.getAttribute("data-result")) ?? "null"),
  ).toMatchObject({
    action: "send",
    comment: "修改\nbuttons",
    pageTitle: "Picker",
    pageUrl: "https://picker.test/example",
    selector: "#one",
    elements: [{ selector: "#one" }, { selector: "#two" }],
    rect: { x: 0, y: 0, width: 608, height: 148 },
  })
})

for (const [key, action, focus] of [
  ["Enter", "attach", "textarea"],
  ["NumpadEnter", "attach", ".bubble"],
  ["Meta+Enter", "send", "textarea"],
  ["Enter", "copy", ".actions button"],
] as const) {
  test(`picker ${key} on ${focus} triggers ${action} privately`, async ({
    page,
  }) => {
    await page.mouse.click(20, 20)
    await page.keyboard.type("Note")
    if (focus !== "textarea")
      await page.evaluate((selector) => {
        const root: ShadowRoot = Reflect.get(window, "pickerRoot")
        root.querySelector<HTMLElement>(selector)?.focus()
      }, focus)
    await page.keyboard.press(key)
    const body = page.locator("body")
    expect(
      JSON.parse((await body.getAttribute("data-result")) ?? "null"),
    ).toMatchObject({ action, comment: "Note" })
    await expect(body).toHaveAttribute("data-leaks", "0")
  })
}

test("adjacent selections have distinct numbered labels", async ({ page }) => {
  await page.mouse.click(20, 20)
  await page.keyboard.down("Shift")
  await page.mouse.click(112, 20)
  await page.keyboard.up("Shift")
  await expect
    .poll(() =>
      page.evaluate(() => {
        const root: ShadowRoot = Reflect.get(window, "pickerRoot")
        const [a, b] = Array.from(
          root.querySelectorAll(".marks .pill:has(b)"),
          (node) => node.getBoundingClientRect(),
        )
        return !!a && !!b && (a.bottom + 3 <= b.top || b.bottom + 3 <= a.top)
      }),
    )
    .toBe(true)
})
