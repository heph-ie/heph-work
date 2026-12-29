/** @vitest-environment jsdom */
import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { en } from "../i18n/en.js"
import { zhCN } from "../i18n/zh-CN.js"
import { ThinkingState } from "./ThinkingState.js"

let t = en
vi.mock("../app-context.js", () => ({ useApp: () => ({ t }) }))

const start = "2026-12-28T01:00:00Z"
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse(start) + 5000)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  t = en
})

it("delays empty thinking for 200 ms and cancels the pending timer on unmount", () => {
  const view = render(<ThinkingState />)
  act(() => vi.advanceTimersByTime(199))
  expect(screen.queryByTestId("thinking-state")).toBeNull()
  act(() => vi.advanceTimersByTime(1))
  expect(screen.getByTestId("thinking-state")).toBeTruthy()
  expect(screen.queryByTestId("thinking-elapsed")).toBeNull()
  view.unmount()
  const second = render(<ThinkingState />)
  second.unmount()
  expect(vi.getTimerCount()).toBe(0)
})

it("reveals real output immediately and resets elapsed seconds at the new segment", () => {
  const view = render(<ThinkingState startedAt={start} />)
  view.rerender(<ThinkingState startedAt={start} activeStep="Reading" />)
  expect(screen.getByTestId("thinking-elapsed").textContent).toBe("5s")
  act(() => vi.advanceTimersByTime(1000))
  expect(screen.getByTestId("thinking-elapsed").textContent).toBe("6s")
  view.rerender(
    <ThinkingState
      startedAt={new Date().toISOString()}
      activeStep="Rechecking"
    />,
  )
  expect(screen.getByTestId("thinking-elapsed").textContent).toBe("0s")
})

it("keeps a visible indicator through short gaps between steps", () => {
  const view = render(<ThinkingState startedAt={start} />)
  act(() => vi.advanceTimersByTime(199))
  view.rerender(<ThinkingState startedAt={start} activeStep="Reading" />)
  const state = screen.getByTestId("thinking-state")
  view.rerender(<ThinkingState startedAt={start} />)
  expect(screen.queryByTestId("thinking-state")).toBe(state)
  act(() => vi.advanceTimersByTime(199))
  expect(screen.queryByTestId("thinking-state")).toBe(state)
  view.rerender(<ThinkingState startedAt={start} activeStep="Searching" />)
  expect(state.textContent).toContain("Searching")
})

it("localizes the live elapsed seconds", () => {
  t = zhCN
  render(<ThinkingState startedAt={start} activeStep="读取" />)
  expect(screen.getByTestId("thinking-elapsed").textContent).toBe("5 秒")
})

it("freezes elapsed seconds through approvals without adding the wait on resume", () => {
  const view = render(<ThinkingState startedAt={start} activeStep="Read" />)
  act(() => vi.advanceTimersByTime(1000))
  expect(screen.getByTestId("thinking-elapsed").textContent).toBe("6s")
  view.rerender(<ThinkingState startedAt={start} paused />)
  expect(screen.getByTestId("thinking-elapsed").textContent).toBe("6s")
  expect(vi.getTimerCount()).toBe(0)
  act(() => vi.advanceTimersByTime(30000))
  view.rerender(
    <ThinkingState
      startedAt={start}
      paused
      activeStep="Read"
      onToggle={vi.fn()}
    />,
  )
  expect(screen.getByTestId("thinking-elapsed").textContent).toBe("6s")
  view.rerender(<ThinkingState startedAt={start} activeStep="Read" />)
  expect(screen.getByTestId("thinking-elapsed").textContent).toBe("6s")
  act(() => vi.advanceTimersByTime(1000))
  expect(screen.getByTestId("thinking-elapsed").textContent).toBe("7s")
  view.rerender(
    <ThinkingState startedAt={new Date().toISOString()} activeStep="Write" />,
  )
  act(() => vi.advanceTimersByTime(1000))
  expect(screen.getByTestId("thinking-elapsed").textContent).toBe("1s")
})

it("renders a static waiting label with no timers, pulse or shimmer until resumed", () => {
  const view = render(
    <ThinkingState startedAt={start} paused activeStep="Run tests" />,
  )
  const state = screen.getByTestId("thinking-state")
  expect(state.textContent).toContain(en.waitingForInput)
  expect(
    state.querySelector('[class*="animate-pulse"], .thinking-shimmer'),
  ).toBeNull()
  expect(screen.getByTestId("thinking-elapsed").textContent).toBe("5s")
  expect(vi.getTimerCount()).toBe(0)
  view.rerender(<ThinkingState startedAt={start} activeStep="Run tests" />)
  expect(state.querySelector(".thinking-shimmer")).toBeTruthy()
})
