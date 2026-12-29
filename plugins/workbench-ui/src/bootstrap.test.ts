// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest"
import { clearStoredEndpoint, resolveBootstrap } from "./bootstrap.js"

afterEach(() => {
  vi.unstubAllGlobals()
  clearStoredEndpoint()
  window.history.replaceState(null, "", "/")
})

it("strips all URL tokens even when desktop credentials take priority", () => {
  const desktop = { url: window.location.origin, token: "injected" }
  vi.stubGlobal("__HEPH_DAEMON__", desktop)
  window.history.replaceState(
    { thread: 3 },
    "",
    "/work?token=other&tab=files&token=extra#changes",
  )
  expect(resolveBootstrap()).toEqual(desktop)
  expect(window.location.href).toBe(`${desktop.url}/work?tab=files#changes`)
  expect(window.history.state).toEqual({ thread: 3 })

  // On refresh the preload no longer has a URL credential to inject.
  vi.stubGlobal("__HEPH_DAEMON__", { url: desktop.url, token: "" })
  expect(resolveBootstrap()).toEqual(desktop)
})

it("keeps the remote endpoint, route and history state when consuming a token", () => {
  window.history.replaceState(
    { section: "agent" },
    "",
    "/work?daemon=https%3A%2F%2Fremote.test&token=a%2Bb#agent",
  )
  const endpoint = { url: "https://remote.test", token: "a+b" }
  expect(resolveBootstrap()).toEqual(endpoint)
  expect(window.location.href).toBe(
    `${window.location.origin}/work?daemon=https%3A%2F%2Fremote.test#agent`,
  )
  expect(window.history.state).toEqual({ section: "agent" })
  expect(resolveBootstrap()).toEqual(endpoint)
})

it("removes empty token parameters without treating them as credentials", () => {
  window.history.replaceState(null, "", "/?token=&tab=files#changes")
  expect(resolveBootstrap()).toBeNull()
  expect(window.location.search).toBe("?tab=files")
  expect(window.location.hash).toBe("#changes")
})
