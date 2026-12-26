/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { renderMarkdown, stripMarkdown } from "./markdown.js"

afterEach(cleanup)

it("opens a local image", () => {
  const onOpenImage = vi.fn()
  render(
    renderMarkdown("![浪子踢球](/Users/test/foo.jpg)", [], "md", {
      onOpenImage,
    }),
  )
  const img = screen.getByAltText("浪子踢球")
  const src = "/api/local-image?path=%2FUsers%2Ftest%2Ffoo.jpg"
  expect(img.getAttribute("src")).toBe(src)
  fireEvent.click(img)
  expect(onOpenImage).toHaveBeenCalledWith(src, "浪子踢球")
})
it.each([
  ["file:///Users/test/a.png", "/api/local-image?path=%2FUsers%2Ftest%2Fa.png"],
  ["./plot.png", "/api/local-image?path=%2Frepo%2Fplot.png"],
  ["https://example.com/x.webp", "https://example.com/x.webp"],
])("renders inline %s", (path, src) => {
  render(
    renderMarkdown(`See ![plot](${path})`, [], "md", { basePath: "/repo" }),
  )
  expect(screen.getByRole("img").getAttribute("src")).toBe(src)
})
it("rejects non-images", () => {
  render(renderMarkdown("![secret](/etc/passwd)", []))
  expect(screen.queryByRole("img")).toBeNull()
})
it("falls back to a file chip", () => {
  render(renderMarkdown("![cat](/tmp/a.png)", []))
  fireEvent.error(screen.getByRole("img"))
  expect(screen.getByTestId("md-file-link").title).toBe("/tmp/a.png")
  expect(screen.queryByRole("img")).toBeNull()
})
it("keeps only the alt text", () => {
  expect(stripMarkdown("Look ![cat](/tmp/a.png)")).toBe("Look cat")
})
