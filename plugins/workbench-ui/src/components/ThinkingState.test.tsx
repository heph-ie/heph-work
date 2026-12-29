/** @vitest-environment jsdom */
import { act, cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { en } from "../i18n/en.js"
import { ThinkingState } from "./ThinkingState.js"

vi.mock("../app-context.js", () => ({ useApp: () => ({ t: en }) }))

const start = "2026-12-28T01:00:00Z"
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse(start) + 5000)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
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
      thoughtText="Rechecking"
    />,
  )
  expect(screen.getByTestId("thinking-elapsed").textContent).toBe("0s")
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
  expect(screen.queryByTestId("thinking-elapsed")).toBeNull()
  expect(vi.getTimerCount()).toBe(0)
  view.rerender(<ThinkingState startedAt={start} activeStep="Run tests" />)
  expect(state.querySelector(".thinking-shimmer")).toBeTruthy()
})
