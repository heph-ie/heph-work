/** @vitest-environment jsdom */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { useRef, useState } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { DropdownMenu } from "./DropdownMenu.js"
import { Dialog, Tooltip } from "./overlays.js"
import { Popover } from "./Popover.js"
import { Select } from "./Select.js"

afterEach(cleanup)

it("dismisses the menu inside a dialog first and restores focus except on outside press", () => {
  const close = vi.fn()
  render(
    <Dialog open title="Actions" closeLabel="关闭" onClose={close}>
      <DropdownMenu
        trigger="Options"
        items={[{ id: "copy", label: "Copy", onSelect: vi.fn() }]}
      />
    </Dialog>,
  )
  const trigger = screen.getByRole("button", { name: "Options" })
  fireEvent.click(trigger)
  const menu = screen.getByRole("menu")
  expect(document.activeElement).toBe(menu)
  fireEvent.keyDown(menu, { key: "Escape", keyCode: 229 })
  expect(screen.getByRole("menu")).toBe(menu)
  fireEvent.keyDown(menu, { key: "Escape" })
  expect(close).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(trigger)
  fireEvent.click(trigger)
  const outside = screen.getByRole("button", { name: "关闭" })
  outside.focus()
  fireEvent.pointerDown(outside)
  expect(screen.queryByRole("menu")).toBeNull()
  expect(document.activeElement).toBe(outside)
})

it("positions a select against its trigger and excludes both portal and trigger from outside presses", async () => {
  render(
    <Select
      value="a"
      options={[{ value: "a", label: "One" }]}
      onChange={vi.fn()}
    />,
  )
  const trigger = screen.getByRole("combobox")
  trigger.getBoundingClientRect = () => new DOMRect(0, 0, 220, 30)
  fireEvent.click(trigger)
  const list = screen.getByRole("listbox")
  await waitFor(() => expect(list.style.minWidth).toBe("220px"))
  trigger.getBoundingClientRect = () => new DOMRect(0, 0, 240, 30)
  fireEvent.resize(window)
  await waitFor(() => expect(list.style.minWidth).toBe("240px"))
  fireEvent.pointerDown(trigger)
  fireEvent.pointerDown(screen.getByRole("option"))
  expect(screen.getByRole("listbox")).toBe(list)
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole("listbox")).toBeNull()
})

it("dismisses a hovered tooltip without stealing focus", async () => {
  render(
    <Tooltip content="Details" delay={0}>
      <button type="button">Info</button>
    </Tooltip>,
  )
  fireEvent.mouseEnter(screen.getByRole("button"))
  await screen.findByRole("tooltip")
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole("tooltip")).toBeNull()
  expect(document.activeElement).toBe(document.body)
})

function NestedPopover() {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState("one")
  return (
    <>
      <button type="button" ref={triggerRef} onClick={() => setOpen(!open)}>
        Edit
      </button>
      <Popover
        open={open}
        triggerRef={triggerRef}
        onClose={() => setOpen(false)}
      >
        <Select
          value={value}
          options={[
            { value: "one", label: "One" },
            { value: "two", label: "Two" },
          ]}
          onChange={setValue}
        />
      </Popover>
    </>
  )
}

it("keeps a popover open for a portalled Select and dismisses one layer per Escape", () => {
  const { rerender } = render(<NestedPopover />)
  const trigger = screen.getByRole("button", { name: "Edit" })
  fireEvent.click(trigger)
  const combo = screen.getByRole("combobox")
  fireEvent.click(combo)
  const option = screen.getByRole("option", { name: "Two" })
  fireEvent.pointerDown(option)
  fireEvent.mouseDown(option)
  fireEvent.click(option)
  expect(screen.getByRole("combobox").textContent).toContain("Two")
  fireEvent.click(combo)
  rerender(<NestedPopover />)
  fireEvent.keyDown(document, { key: "Escape", keyCode: 229 })
  expect(screen.getByRole("listbox")).toBeTruthy()
  fireEvent.keyDown(document, { key: "Escape" })
  expect(screen.queryByRole("listbox")).toBeNull()
  expect(document.activeElement).toBe(combo)
  fireEvent.keyDown(document, { key: "Escape" })
  expect(screen.queryByRole("combobox")).toBeNull()
  expect(document.activeElement).toBe(trigger)
  fireEvent.click(trigger)
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole("combobox")).toBeNull()
})
