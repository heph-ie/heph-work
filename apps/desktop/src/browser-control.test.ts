// @vitest-environment jsdom
import { EventEmitter } from "node:events"
import { runInNewContext } from "node:vm"
import type { WebContents } from "electron"
import { describe, expect, it, vi } from "vitest"
import { browserControl } from "./browser-control.js"

function setup() {
  const wc = Object.assign(new EventEmitter(), {
    getURL: () => location.href,
    mainFrame: {},
    capturePage: vi.fn(),
    executeJavaScriptInIsolatedWorld: vi.fn(
      (_world: number, [script]: { code: string }[]) =>
        runInNewContext(script.code, window),
    ),
  })
  return {
    wc,
    control: browserControl(wc as unknown as WebContents, () => true),
  }
}

describe("isolated browser controls", () => {
  it("binds numbered refs to the actual nodes and snapshot generation", async () => {
    const { control } = setup()
    document.body.innerHTML =
      '<p>Welcome</p><button>Send</button><input placeholder="Name"><script>hidden()</script>'
    const first = await control.snapshot({ maxChars: 3 })
    expect(first).toMatchObject({ tree: "Wel", truncated: true })
    const { generation, tree } = await control.snapshot()
    expect(tree).toBe("Welcome\n[1] button Send\n[2] input Name")
    const button = document.querySelector("button")
    if (!button) throw new Error("missing button")
    const clicked = vi.fn()
    button.onclick = clicked
    const action = { kind: "click", ref: "1", generation } as const
    const stale = { ok: false, error: "browser_stale_ref" }
    expect(
      await control.action({ ...action, generation: first.generation }),
    ).toEqual(stale)
    await control.action(action)
    expect(clicked).toHaveBeenCalledOnce()
    button.replaceWith(button.cloneNode(true))
    expect(await control.action(action)).toEqual(stale)
    const field = document.querySelector("input")
    if (!field) throw new Error("missing input")
    const changed = vi.fn()
    field.oninput = changed
    field.onchange = changed
    const text = '"); throw 1; //'
    await control.action({ kind: "type", generation, ref: "2", text })
    expect(field.value).toBe(text)
    expect(changed).toHaveBeenCalledTimes(2)
    const key = { kind: "pressKey", key: "Enter", generation } as const
    const pressed = vi.fn()
    field.onkeydown = pressed
    await control.action(key)
    expect(pressed).toHaveBeenCalledOnce()
    control.reset()
    expect(await control.action(key)).toEqual(stale)
  })
  it("limits logs, supports severity and cursor reads and clears on navigation", () => {
    const { wc, control } = setup()
    for (let i = 0; i < 205; i++)
      wc.emit("console-message", {
        frame: wc.mainFrame,
        message: String(i),
        level: i === 204 ? "warning" : "info",
      })
    const logs = control.consoleMessages({ limit: 200 })
    expect(logs.messages).toHaveLength(200)
    expect(logs.messages[0].text).toBe("5")
    expect(control.consoleMessages({ minLevel: "warn" }).messages).toHaveLength(
      1,
    )
    wc.emit("did-fail-load", {}, -2, "failed", location.href)
    expect(control.consoleMessages({ since: logs.nextSince })).toMatchObject({
      messages: [{ level: "error", text: "-2 failed" }],
    })
    control.reset()
    expect(control.consoleMessages().messages).toEqual([])
  })
  it("enforces the shared origin, scales images and discards late captures", async () => {
    const { wc, control } = setup()
    await expect(
      control.snapshot({ expectedOrigin: "https://other.test" }),
    ).rejects.toThrow("browser_cross_origin_blocked")
    expect(wc.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled()
    const resize = vi.fn(() => ({
      getSize: () => ({ width: 1568, height: 784 }),
      toPNG: () => Buffer.from("png"),
    }))
    wc.capturePage.mockResolvedValue({
      getSize: () => ({ width: 2000 }),
      isEmpty: () => false,
      resize,
    })
    expect(await control.screenshot()).toEqual({
      width: 1568,
      height: 784,
      pngBase64: "cG5n",
    })
    expect(resize).toHaveBeenCalledWith({ width: 1568 })
    const pending = control.screenshot()
    control.reset()
    await expect(pending).rejects.toThrow("browser_stale_ref")
  })
})
