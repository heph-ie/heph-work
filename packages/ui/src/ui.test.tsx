/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import {
  Button,
  createToastController,
  Dialog,
  Drawer,
  EmptyState,
  Field,
  IconButton,
  Input,
  Kbd,
  ResizeGrip,
  resolveTerminalTheme,
  resolveTheme,
  Select,
  SettingsCard,
  SettingsPage,
  SettingsRow,
  Switch,
  Textarea,
  Toaster,
  Tooltip,
} from "./index.js"

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

it.each([Dialog, Drawer])(
  "portals %s, handles dismissal and restores focus",
  (Panel) => {
    const close = vi.fn()
    const view = (open: boolean) => (
      <>
        <button type="button">Launch</button>
        <Panel
          open={open}
          onClose={close}
          title="Edit"
          description="Details"
          footer={<Button>Save</Button>}
        >
          <Input aria-label="Name" />
        </Panel>
      </>
    )
    const { container, rerender } = render(view(false))
    const trigger = screen.getByText("Launch")
    trigger.focus()
    rerender(view(true))
    const dialog = screen.getByRole("dialog", {
      name: "Edit",
      description: "Details",
    })
    expect(dialog.getAttribute("aria-modal")).toBe("true")
    expect(container.contains(dialog)).toBe(false)
    expect(dialog.contains(screen.getByText("Save"))).toBe(true)
    fireEvent.keyDown(dialog, { key: "Enter", isComposing: true })
    fireEvent.keyDown(document, { key: "Escape", keyCode: 229 })
    fireEvent.click(dialog)
    expect(close).not.toHaveBeenCalled()
    fireEvent.keyDown(document, { key: "Escape" })
    expect(close).toHaveBeenCalledTimes(1)
    fireEvent.click(dialog.parentElement as HTMLElement)
    expect(close).toHaveBeenCalledTimes(2)
    rerender(view(false))
    expect(document.activeElement).toBe(trigger)
  },
)

it("links field hints, required and error states and guards composing Enter", () => {
  const submit = vi.fn()
  render(
    <>
      <Field required label="Name" description="Hint" error="Missing">
        <Input size="sm" onEnter={submit} />
      </Field>
      <Textarea aria-label="Code" error mono onEnter={submit} />
    </>,
  )
  const input = screen.getByRole("textbox", {
    name: "Name",
    description: "Hint Missing",
  })
  expect(input.hasAttribute("required")).toBe(true)
  expect(screen.getByLabelText("Code").classList.contains("font-mono")).toBe(
    true,
  )
  for (const control of screen.getAllByRole("textbox")) {
    expect(control.getAttribute("aria-invalid")).toBe("true")
    fireEvent.keyDown(control, { key: "Enter", isComposing: true })
    fireEvent.keyDown(control, { key: "Enter", keyCode: 229 })
    fireEvent.keyDown(control, { key: "Process" })
    expect(submit).not.toHaveBeenCalled()
    fireEvent.keyDown(control, { key: "Enter" })
    expect(submit).toHaveBeenCalledOnce()
    submit.mockClear()
  }
})

it("delays hover and focus tooltips and removes the accessible description", () => {
  vi.useFakeTimers()
  const { container } = render(
    <Tooltip content="Help" delay={50}>
      <button type="button">Info</button>
    </Tooltip>,
  )
  const button = screen.getByRole("button")
  for (const [show, hide] of [
    [fireEvent.mouseEnter, fireEvent.mouseLeave],
    [fireEvent.focus, fireEvent.blur],
  ]) {
    show(button)
    expect(screen.queryByRole("tooltip")).toBeNull()
    act(() => vi.advanceTimersByTime(50))
    const tip = screen.getByRole("tooltip")
    expect(container.contains(tip)).toBe(false)
    expect(button.getAttribute("aria-describedby")).toBe(tip.id)
    hide(button)
    expect(screen.queryByRole("tooltip")).toBeNull()
    expect(button.hasAttribute("aria-describedby")).toBe(false)
  }
})

it.each([
  ["form", 760],
  ["wide", 880],
  ["split", 1040],
] as const)("renders %s settings and disables controls", (layout, width) => {
  render(
    <SettingsPage
      title="Preferences"
      layout={layout}
      subtitle="Local"
      actions={<Kbd>K</Kbd>}
    >
      <SettingsCard title="Display">
        <SettingsRow
          label="Scale"
          disabled
          description="Size"
          reset={<Button>Reset</Button>}
        >
          <Input />
        </SettingsRow>
      </SettingsCard>
    </SettingsPage>,
  )
  expect(
    screen.getByText("Preferences").closest("section")?.dataset.layout,
  ).toBe(layout)
  expect(
    screen
      .getByText("Preferences")
      .closest("header")
      ?.parentElement?.classList.contains(`max-w-[${width}px]`),
  ).toBe(true)
  expect(screen.getByText("K").tagName).toBe("KBD")
  expect(
    screen.getByRole("group", { name: "Scale" }).hasAttribute("disabled"),
  ).toBe(true)
  expect(
    screen.getByRole("button", { name: "Reset" }).matches(":disabled"),
  ).toBe(true)
})

it("adapts inline rows to the card width and keeps stacked paths full width", () => {
  render(
    <SettingsCard
      title="Repository"
      description="Git"
      actions={<Button>Refresh</Button>}
    >
      <SettingsRow label="默认分支前缀" feedback="Saving…">
        <Input />
      </SettingsRow>
      <SettingsRow label="Path" layout="stacked">
        <Input aria-label="Location" />
      </SettingsRow>
    </SettingsCard>,
  )
  const header = screen
    .getByRole("heading", { name: "Repository" })
    .closest("header")
  expect(
    header?.contains(screen.getByRole("button", { name: "Refresh" })),
  ).toBe(true)
  expect(header?.contains(screen.getByText("Git"))).toBe(true)
  const card = header?.parentElement
  expect(card?.classList.contains("@container/settings")).toBe(true)
  expect(card?.classList.contains("divide-y-[0.5px]")).toBe(true)
  const inline = screen.getByRole("group", {
    name: "默认分支前缀",
    description: "Saving…",
  })
  const stacked = screen.getByRole("group", { name: "Path" })
  const columns = "@min-[32rem]/settings:grid-cols-[minmax(0,1fr)_auto]"
  expect(inline.classList.contains("grid-cols-1")).toBe(true)
  expect(inline.classList.contains(columns)).toBe(true)
  expect(stacked.classList.contains("grid-cols-1")).toBe(true)
  expect(stacked.classList.contains(columns)).toBe(false)
  expect(
    screen
      .getByRole("textbox", { name: "Location" })
      .parentElement?.classList.contains("w-full"),
  ).toBe(true)
})

it("supports empty state actions and loading buttons", () => {
  const onClick = vi.fn()
  render(
    <>
      <EmptyState
        title="Empty"
        description="No entries"
        action={
          <IconButton aria-label="Add" onClick={onClick}>
            +
          </IconButton>
        }
      />
      <Button loading onClick={onClick}>
        Wait
      </Button>
    </>,
  )
  fireEvent.click(screen.getByRole("button", { name: "Add" }))
  fireEvent.click(screen.getByText("Wait"))
  expect(onClick).toHaveBeenCalledOnce()
})

it("resolves explicit and system terminal palettes", () => {
  expect(resolveTheme("system", true)).toBe("dark")
  expect(resolveTheme("system", false)).toBe("light")
  expect(resolveTerminalTheme(resolveTheme("light", true)).background).toBe(
    "#f8f8f9",
  )
  expect(resolveTerminalTheme(resolveTheme("dark", false)).cursor).toBe(
    "#a8c4c5",
  )
})

it("selects options, toggles switches and exposes a splitter", () => {
  const change = vi.fn()
  render(
    <>
      <Select
        options={[
          { value: "a", label: "One" },
          { value: "b", label: "Two" },
        ]}
        value="a"
        onChange={change}
      />
      <Switch checked={false} onChange={change} />
      <ResizeGrip orientation="horizontal" />
    </>,
  )
  fireEvent.click(screen.getByRole("combobox"))
  fireEvent.click(screen.getByRole("option", { name: "Two" }))
  expect(change).toHaveBeenCalledWith("b")
  fireEvent.click(screen.getByRole("switch"))
  expect(change).toHaveBeenCalledWith(true)
  expect(screen.getByRole("separator").getAttribute("aria-orientation")).toBe(
    "horizontal",
  )
})

it("replaces a toast with the same id and restarts its timer", () => {
  vi.useFakeTimers()
  const controller = createToastController()
  render(<Toaster controller={controller} />)
  act(() => {
    controller.show({ id: "progress", title: "Pending", durationMs: 10 })
    controller.show({ id: "progress", title: "Done", durationMs: 20 })
    vi.advanceTimersByTime(10)
  })
  expect(screen.queryByText("Pending")).toBeNull()
  expect(screen.getByText("Done")).toBeTruthy()
  act(() => vi.advanceTimersByTime(10))
  expect(screen.queryByTestId("toaster")).toBeNull()
})
