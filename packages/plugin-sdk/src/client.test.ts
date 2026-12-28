import { expect, it, vi } from "vitest"
import {
  decodeWorkspaceFileUri,
  encodeWorkspaceFileUri,
  sanitizeComposerMetadata,
} from "./client.js"
import { mountReactSlot } from "./react-slot.js"
import { createClientPluginViteConfig } from "./vite-preset.js"

it("preserves structured targets and escapes each path segment once", () => {
  const target = {
    workspaceId: "w&1",
    threadId: "t + #",
    path: "文 件/a#?%2F.md",
    line: 8,
  }
  const uri = encodeWorkspaceFileUri(target)
  expect(uri).toMatch(
    /^heph:\/\/file\/%E6%96%87%20%E4%BB%B6\/a%23%3F%252F.md\?/,
  )
  expect(decodeWorkspaceFileUri(uri)).toStrictEqual(target)
  const minimal = { workspaceId: "w", path: "a.md" }
  expect(decodeWorkspaceFileUri(encodeWorkspaceFileUri(minimal))).toStrictEqual(
    minimal,
  )
})

it("refuses malformed or ambiguous workspace targets", () => {
  for (const uri of [
    "file:///a?workspaceId=w",
    "heph://file/%xz?workspaceId=w",
    "heph://file/a?threadId=t",
    "heph://file/a?workspaceId=w&workspaceId=x",
    "heph://file/a?workspaceId=w&line=-5",
    "heph://file/a?workspaceId=w&line=2x",
  ])
    expect(decodeWorkspaceFileUri(uri)).toBeNull()
})

it("shares only allowlisted metadata and strips private URL components", () => {
  const input = {
    url: "https://me:pw@example.com/a?token=secret#part",
    page: 1,
    token: "secret",
  }
  expect(sanitizeComposerMetadata(input)).toEqual({
    url: "https://example.com/a",
    page: 1,
  })
  expect(sanitizeComposerMetadata({ url: "data:text/html,test" })).toEqual({})
})

it("retains the shared client plugin build contract", () => {
  const plugins = [{ name: "react" }]
  const { build, plugins: registered } = createClientPluginViteConfig(plugins)
  expect(registered).toEqual(plugins)
  expect(build.lib.fileName()).toBe("client.js")
  expect(build.rolldownOptions.external).toContain("@heph/plugin-sdk/client")
})

it("isolates each React root, defers unmount once and cleans up on error", async () => {
  const remove = vi.fn()
  const node = { remove, style: {} }
  const container = {
    ownerDocument: { createElement: () => node },
    appendChild: () => node,
  } as unknown as HTMLElement
  const onError = vi.fn()
  const root = {
    render: vi.fn(),
    unmount: vi.fn(() => {
      throw new Error("cleanup")
    }),
  }
  const runtime = {
    react: { Component: class {}, createElement: vi.fn() },
    reactDOMClient: { createRoot: () => root },
  }
  const dispose = mountReactSlot(runtime, container, "ok", { onError })
  dispose()
  dispose()
  expect(root.unmount).not.toHaveBeenCalled()
  await Promise.resolve()
  expect(root.unmount).toHaveBeenCalledOnce()
  expect(remove).toHaveBeenCalled()
  expect(onError).toHaveBeenCalledWith(expect.any(Error))
})
