/** @vitest-environment jsdom */
import type { HephClientContext } from "@heph/plugin-sdk/client"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { ImageDiff } from "./ImageDiff.js"

const before = {
  oid: "abc",
  width: 320,
  height: 160,
  sizeBytes: 512,
  mimeType: "image/png",
}
const after = {
  ...before,
  oid: "def",
  width: 640,
  height: 320,
  sizeBytes: 2048,
}
const image = {
  path: "media/plan.png",
  handle: "pinned",
  expiresAt: 9999,
  before,
  after,
}

function context(locale = "en") {
  return {
    workbench: { getSnapshot: () => ({ locale }) },
    resourceUrl: (path: string) => `https://host.test${path}&token=test`,
  } as unknown as HephClientContext
}

afterEach(cleanup)

it("uses authenticated handles and compares revisions with independent overlay and curtain controls", () => {
  render(<ImageDiff ctx={context()} image={image} onRefresh={vi.fn()} />)
  const [left, right] = screen.getAllByRole("img") as HTMLImageElement[]
  expect(left.src).toBe(
    "https://host.test/api/git-image?handle=pinned&side=before&token=test",
  )
  expect(right.src).toBe(
    "https://host.test/api/git-image?handle=pinned&side=after&token=test",
  )
  expect(left.style.width).toBe("50%")
  expect(screen.getByText("320 × 160 · 512 B")).toBeTruthy()
  expect(screen.getByText("640 × 320 · 2.0 KiB")).toBeTruthy()

  fireEvent.click(screen.getByRole("tab", { name: "Overlay" }))
  fireEvent.change(screen.getByRole("slider"), { target: { value: "28" } })
  expect(right.style.opacity).toBe("0.28")
  fireEvent.click(screen.getByRole("tab", { name: "Slider" }))
  expect(right.style.opacity).toBe("1")
  fireEvent.change(screen.getByRole("slider", { name: "Divider position" }), {
    target: { value: "61" },
  })
  expect(left.parentElement?.style.clipPath).toBe("inset(0 39% 0 0)")
  expect(right.parentElement?.style.clipPath).toBe("inset(0 0 0 61%)")
  fireEvent.click(screen.getByRole("tab", { name: "Side-by-side" }))
  expect(right.parentElement?.style.clipPath).toBe("")
  expect(screen.queryByRole("slider")).toBeNull()
})

it("omits absent sides and can refresh expired handles", () => {
  const onRefresh = vi.fn()
  const ctx = context("zh-CN")
  const { rerender } = render(
    <ImageDiff
      ctx={ctx}
      image={{ ...image, before: undefined }}
      onRefresh={onRefresh}
    />,
  )
  expect(screen.queryByRole("tablist")).toBeNull()
  fireEvent.error(screen.getByRole("img", { name: "更改后 · media/plan.png" }))
  fireEvent.click(screen.getByRole("button", { name: "刷新" }))
  expect(onRefresh).toHaveBeenCalledOnce()
  rerender(
    <ImageDiff
      ctx={ctx}
      image={{ ...image, handle: "fresh", after: undefined }}
      onRefresh={onRefresh}
    />,
  )
  expect(screen.queryByRole("alert")).toBeNull()
  expect(
    screen.getByRole("img", { name: "更改前 · media/plan.png" }),
  ).toBeTruthy()
})
