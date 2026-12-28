/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it } from "vitest"
import { renderMarkdown } from "./markdown.js"

afterEach(cleanup)

it.each([
  ["````", "~~~~"],
  ["~~~~", "````"],
])("keeps nested fences inside %s until a valid closer", (fence, other) => {
  const body = [fence.slice(1), "nested", other, `${fence}text`].join("\n")
  const markdown = `Before\n  ${fence} md\n${body}\n${fence}${fence}  \nAfter`
  const { container } = render(renderMarkdown(markdown, []))
  expect(container.querySelector("pre code")?.textContent).toBe(body)
  expect(screen.getByText("md")).toBeTruthy()
  expect(screen.getByText("After")).toBeTruthy()
})

it("collapses quoted technical details and expands them as literal text", () => {
  const details = "Selector: #save\n```html\n<img src='x'>\n```"
  const markdown = [
    "Describe this.",
    "````quoted_reference",
    "<button>",
    details,
    "````",
  ].join("\n")
  const { container } = render(renderMarkdown(markdown, []))
  const header = screen.getByRole("button", {
    name: "<button>",
    expanded: false,
  })
  expect(container.textContent).toBe("Describe this.<button>")
  fireEvent.click(header)
  expect(header.getAttribute("aria-expanded")).toBe("true")
  expect(container.textContent).toBe(`Describe this.<button>${details}`)
  expect(container.querySelector("img")).toBeNull()
  fireEvent.click(header)
  expect(container.textContent).toBe("Describe this.<button>")
})
