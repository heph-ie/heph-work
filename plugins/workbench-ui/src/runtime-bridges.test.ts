/** @vitest-environment jsdom */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as sdk from "@heph/plugin-sdk/client"
import * as ui from "@heph/ui"
import * as icons from "lucide-react"
import * as react from "react"
import * as jsxRuntime from "react/jsx-runtime"
import * as reactDOM from "react-dom"
import * as reactDOMClient from "react-dom/client"
import { expect, it } from "vitest"
import * as sdkSource from "../../../packages/plugin-sdk/src/client.js"
import * as uiSource from "../../../packages/ui/src/index.js"
import "./main.js"

const root = join(import.meta.dirname, "..")
const dir = join(root, "public/runtime")
const registry = Reflect.get(window, "__HEPH_RUNTIME__")
const bridges = {
  "heph-ui.js": ["ui", ui, uiSource],
  "heph-plugin-sdk-client.js": ["sdk", sdk, sdkSource],
  "react.js": ["react", react],
  "react-jsx-runtime.js": ["jsxRuntime", jsxRuntime],
  "react-dom.js": ["reactDOM", reactDOM],
  "react-dom-client.js": ["reactDOMClient", reactDOMClient],
  "lucide-react.js": ["icons", icons],
} as const

it("checks every bridge shipped in the browser import map", () => {
  const html = readFileSync(join(root, "index.html"), "utf8")
  const doc = new DOMParser().parseFromString(html, "text/html")
  const map = doc.querySelector('script[type="importmap"]')
  const { imports } = JSON.parse(map?.textContent ?? "{}")
  const files = Object.keys(bridges).sort()
  expect(
    readdirSync(dir)
      .filter((file) => file.endsWith(".js"))
      .sort(),
  ).toEqual(files)
  expect([...new Set(Object.values(imports))].sort()).toEqual(
    files.map((file) => `./runtime/${file}`),
  )
})

for (const [file, [key, implementation, source]] of Object.entries(bridges)) {
  it(`exposes every browser value from ${file} with the host's identity`, async () => {
    const js = readFileSync(join(dir, file), "utf8")
    const bridge = await import(
      `data:text/javascript,${encodeURIComponent(js)}`
    )
    // The test loader adds CJS interop properties. React's test utilities
    // are absent from its production entry point.
    const names = Object.keys(source ?? implementation)
      .filter(
        (name) =>
          !name.startsWith("__") &&
          name !== "module.exports" &&
          !(key === "icons" && name === "default") &&
          !(
            key === "react" &&
            (name === "act" || name === "captureOwnerStack")
          ),
      )
      .sort()
    expect(Object.keys(bridge).sort()).toEqual(names)
    if (source) expect(Object.keys(registry[key]).sort()).toEqual(names)
    expect(
      names.filter(
        (name) =>
          bridge[name] === undefined ||
          bridge[name] !== registry[key][name] ||
          bridge[name] !== Reflect.get(implementation, name),
      ),
    ).toEqual([])
  })
}
