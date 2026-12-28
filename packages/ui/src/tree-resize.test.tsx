/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { ResizeGrip } from "./ResizeGrip.js"
import { TreeRow, useTreeKeyboard } from "./TreeRow.js"
import {
  type ResizablePanelOptions,
  useResizablePanel,
} from "./useResizablePanel.js"

afterEach(cleanup)

function Tree({ activate }: { activate: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <div {...useTreeKeyboard()}>
      <TreeRow expanded={open} onClick={() => setOpen(!open)}>
        Root
      </TreeRow>
      {open && (
        <TreeRow depth={1} selected onClick={activate}>
          Child
        </TreeRow>
      )}
      <TreeRow disabled>Disabled</TreeRow>
      <TreeRow>Last</TreeRow>
    </div>
  )
}

function Panel(options: ResizablePanelOptions) {
  const { gripProps, dragging } = useResizablePanel(options)
  return <ResizeGrip {...gripProps} data-dragging={dragging} />
}

it("roves visible rows, expands, collapses and activates within a single tree", () => {
  const activate = vi.fn()
  render(<Tree activate={activate} />)
  const root = screen.getByText("Root")
  expect(root.tabIndex).toBe(0)
  root.focus()
  const key = (key: string) =>
    fireEvent.keyDown(document.activeElement ?? document.body, { key })
  key("ArrowRight")
  const child = screen.getByText("Child")
  expect(child.getAttribute("aria-level")).toBe("2")
  expect(child.getAttribute("aria-selected")).toBe("true")
  key("ArrowRight")
  expect(document.activeElement).toBe(child)
  expect(root.tabIndex).toBe(-1)
  fireEvent.keyDown(child, { key: "Enter", keyCode: 229 })
  expect(activate).not.toHaveBeenCalled()
  key("Enter")
  expect(activate).toHaveBeenCalledOnce()
  key("ArrowDown")
  expect(document.activeElement).toBe(screen.getByText("Last"))
  key("ArrowUp")
  expect(document.activeElement).toBe(child)
  key("ArrowLeft")
  expect(document.activeElement).toBe(root)
  key("ArrowLeft")
  expect(screen.queryByText("Child")).toBeNull()
  key("End")
  expect(document.activeElement).toBe(screen.getByText("Last"))
  key("Home")
  expect(document.activeElement).toBe(root)
})

it("captures only the dragging pointer, clamps and commits the last size", () => {
  const onResize = vi.fn()
  const onResizeEnd = vi.fn()
  render(
    <Panel
      edge="left"
      size={100}
      min={60}
      max={140}
      scale={2}
      onResize={onResize}
      onResizeEnd={onResizeEnd}
    />,
  )
  const grip = screen.getByRole("separator")
  grip.setPointerCapture = vi.fn()
  fireEvent.pointerDown(grip, { pointerId: 3, clientX: 100, button: 0 })
  expect(grip.setPointerCapture).toHaveBeenCalledWith(3)
  expect(grip.dataset.dragging).toBe("true")
  fireEvent.pointerMove(grip, { pointerId: 4, clientX: 99 })
  expect(onResize).not.toHaveBeenCalled()
  fireEvent.pointerMove(grip, { pointerId: 3, clientX: 95 })
  expect(onResize).toHaveBeenCalledWith(110)
  fireEvent.pointerMove(grip, { pointerId: 3, clientX: 130 })
  fireEvent.pointerUp(grip, { pointerId: 3 })
  expect(onResizeEnd).toHaveBeenCalledWith(60)
  expect(grip.dataset.dragging).toBe("false")
  fireEvent.keyDown(grip, { key: "ArrowLeft" })
  expect(onResizeEnd).toHaveBeenCalledWith(116)
  fireEvent.keyDown(grip, { key: "ArrowRight" })
  expect(onResizeEnd).toHaveBeenCalledWith(84)
})

it("handles a horizontal separator and interrupted drag", () => {
  const onResize = vi.fn()
  render(<Panel edge="top" size={100} min={90} max={110} onResize={onResize} />)
  const grip = screen.getByRole("separator")
  fireEvent.keyDown(grip, { key: "ArrowLeft" })
  fireEvent.keyDown(grip, { key: "ArrowDown", isComposing: true })
  expect(onResize).not.toHaveBeenCalled()
  fireEvent.keyDown(grip, { key: "ArrowUp" })
  expect(onResize).toHaveBeenCalledWith(110)
  fireEvent.keyDown(grip, { key: "ArrowDown" })
  expect(onResize).toHaveBeenCalledWith(90)
  grip.setPointerCapture = vi.fn()
  fireEvent.pointerDown(grip, { pointerId: 3, clientY: 100, button: 0 })
  fireEvent.pointerCancel(grip, { pointerId: 3 })
  fireEvent.pointerMove(grip, { pointerId: 3, clientY: 99 })
  expect(onResize).toHaveBeenCalledTimes(2)
})
