import { expect, it } from "vitest"
import { initialInspector, inspectorReducer } from "./inspector-lifecycle.js"

it("retains only the last pane while closing and ignores interrupted transitions", () => {
  const first = inspectorReducer(initialInspector(null), {
    type: "select",
    surface: { kind: "overview" },
  })
  const files = { kind: "plugin", selection: { tabId: "files" } } as const
  const switched = inspectorReducer(first, { type: "select", surface: files })
  expect(switched).toEqual({ ...first, surface: files })
  const closing = inspectorReducer(switched, { type: "select", surface: null })
  expect(closing).toMatchObject({ phase: "closing", surface: files })
  const reopened = inspectorReducer(closing, {
    type: "select",
    surface: { kind: "overview" },
  })
  for (const { generation } of [first, closing]) {
    expect(inspectorReducer(reopened, { type: "settled", generation })).toBe(
      reopened,
    )
  }
  const visible = inspectorReducer(reopened, {
    type: "settled",
    generation: reopened.generation,
  })
  expect(visible).toMatchObject({
    phase: "visible",
    surface: { kind: "overview" },
  })
  const final = inspectorReducer(visible, { type: "select", surface: null })
  expect(
    inspectorReducer(final, { type: "settled", generation: final.generation }),
  ).toMatchObject({ phase: "closed", surface: null })
})
