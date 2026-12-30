/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { renderMarkdown } from "./markdown.js"

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const options = {
  resolveFile: (url: string) => (url.startsWith("./") ? url.slice(2) : null),
  onOpenFile: vi.fn(),
  renderImage: () => null,
}

it("routes nested file links through the caller while filtering unsafe URLs", () => {
  render(
    renderMarkdown(
      "**[code](./file.ts#L4)** [bad](javascript:bad) [safe](https://example.org)",
      options,
    ),
  )
  fireEvent.click(screen.getByText("code"))
  expect(options.onOpenFile).toHaveBeenCalledWith("file.ts", 4)
  expect(screen.getAllByRole("link").map((link) => link.textContent)).toEqual([
    "safe",
  ])
})

it("does not start a copy feedback timer after unmount", async () => {
  vi.useFakeTimers()
  const write = Promise.withResolvers<void>()
  const writeText = vi.fn(() => write.promise)
  vi.stubGlobal("navigator", { clipboard: { writeText } })
  const view = render(renderMarkdown("~~~ts\nhello\n~~~", options))
  fireEvent.click(screen.getByTestId("code-copy-btn"))
  expect(writeText).toHaveBeenCalledWith("hello")
  view.unmount()
  const timers = vi.getTimerCount()
  write.resolve()
  await write.promise
  expect(vi.getTimerCount()).toBe(timers)
})
