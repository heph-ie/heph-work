import { expect, it } from "vitest"
import { tabStripReducer } from "./tab-strip.js"

const tabs = [
  { key: "a", line: 1 },
  { key: "b", line: 2 },
  { key: "c", line: 3 },
]
const state = { tabs, selected: "b" }

it("reuses existing tabs or updates a reopened file's line in place", () => {
  const tab = { key: "a", line: 7 }
  const opened = tabStripReducer(state, { type: "open", tab })
  expect(opened.selected).toBe("a")
  expect(opened.tabs).toBe(tabs)
  expect(
    tabStripReducer(state, { type: "open", tab, dedup: "replace" }),
  ).toEqual({
    tabs: [tab, tabs[1], tabs[2]],
    selected: "a",
  })
  expect(tabs[0].line).toBe(1)
})

it("keeps independent terminals in the same checkout and prefers the left neighbor", () => {
  const tabs = [
    { key: "1", cwd: "/" },
    { key: "2", cwd: "/" },
  ]
  const tab = { key: "3", cwd: "/" }
  const opened = tabStripReducer({ tabs }, { type: "open", tab, dedup: false })
  expect(opened).toEqual({ tabs: [...tabs, tab], selected: "3" })
  const selected = tabStripReducer(opened, { type: "select", key: "2" })
  expect(
    tabStripReducer(selected, { type: "close", key: "2", prefer: "previous" })
      .selected,
  ).toBe("1")
})

it("closes to the right, then left, then overview", () => {
  const right = tabStripReducer(state, { type: "close", key: "b" })
  expect(right.selected).toBe("c")
  const left = tabStripReducer(right, { type: "close", key: "c" })
  expect(left.selected).toBe("a")
  expect(tabStripReducer(left, { type: "close", key: "a" })).toEqual({
    tabs: [],
    selected: undefined,
  })
})

it("keeps overview and inactive selections intact and ignores stale events", () => {
  const close = { type: "close", key: "a" } as const
  const closed = tabStripReducer(state, close)
  expect(closed.selected).toBe("b")
  expect(tabStripReducer(closed, close)).toBe(closed)
  expect(tabStripReducer(closed, { type: "select", key: "a" })).toBe(closed)
  const overview = tabStripReducer(state, { type: "select" })
  expect(tabStripReducer(overview, close).selected).toBeUndefined()
})
