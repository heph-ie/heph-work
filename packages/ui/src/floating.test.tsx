/** @vitest-environment jsdom */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { DropdownMenu } from "./DropdownMenu.js"
import { Dialog, Tooltip } from "./overlays.js"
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
