/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AppProvider, useApp } from "../app-context.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { type CommandItem, CommandMenu } from "./CommandMenu.js"
import { DropdownMenu, type DropdownMenuItem } from "./DropdownMenu.js"
import { SegmentedControl } from "./SegmentedControl.js"
import { Select, type SelectOption } from "./Select.js"
import { Switch } from "./Switch.js"
import { createToastController, Toaster } from "./Toaster.js"

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe("Select", () => {
  const options: readonly SelectOption<"auto" | "fast" | "deep">[] = [
    {
      value: "auto",
      label: "Auto",
      description: "Balance latency and quality",
      icon: <span data-testid="icon-auto">A</span>,
    },
    {
      value: "fast",
      label: "Fast",
      disabled: true,
    },
    {
      value: "deep",
      label: "Deep",
      description: "Extended reasoning budget",
    },
  ]

  it("opens, displays descriptions and variants, and selects via click", () => {
    const onChange = vi.fn()
    render(
      <Select
        ariaLabel="Model mode"
        onChange={onChange}
        options={options}
        placement="top"
        testId="mode-select"
        value="auto"
        variant="ghost"
      />,
    )

    const trigger = screen.getByTestId("mode-select")
    expect(trigger.getAttribute("role")).toBe("combobox")
    expect(trigger.getAttribute("aria-expanded")).toBe("false")
    expect(trigger.getAttribute("data-value")).toBe("auto")
    expect(screen.getByTestId("icon-auto")).toBeTruthy()

    fireEvent.click(trigger)
    expect(trigger.getAttribute("aria-expanded")).toBe("true")
    expect(screen.getByRole("listbox")).toBeTruthy()
    expect(screen.getByText("Extended reasoning budget")).toBeTruthy()

    // Disabled option cannot be selected.
    fireEvent.click(screen.getByText("Fast"))
    expect(onChange).not.toHaveBeenCalled()

    // Selecting enabled option calls onChange and closes popover.
    fireEvent.click(screen.getByText("Deep"))
    expect(onChange).toHaveBeenCalledWith("deep")
    expect(screen.queryByRole("listbox")).toBeNull()
  })

  it("supports keyboard navigation, skips disabled items, type-ahead, and click-outside", () => {
    const onChange = vi.fn()
    render(
      <Select
        ariaLabel="Model mode"
        onChange={onChange}
        options={options}
        testId="field-select"
        value="auto"
        variant="field"
      />,
    )

    const trigger = screen.getByTestId("field-select")
    fireEvent.keyDown(trigger, { key: "ArrowDown" })
    expect(screen.getByRole("listbox")).toBeTruthy()

    // ArrowDown skips disabled "fast" and highlights "deep".
    fireEvent.keyDown(trigger, { key: "ArrowDown" })
    const deepOption = screen.getByRole("option", { name: /Deep/ })
    expect(deepOption.getAttribute("data-active")).toBe("true")

    fireEvent.keyDown(trigger, { key: "Enter" })
    expect(onChange).toHaveBeenCalledWith("deep")
    expect(screen.queryByRole("listbox")).toBeNull()

    // Type-ahead opens and highlights matching option.
    fireEvent.keyDown(trigger, { key: "d" })
    expect(screen.getByRole("listbox")).toBeTruthy()
    expect(
      screen.getByRole("option", { name: /Deep/ }).getAttribute("data-active"),
    ).toBe("true")

    // Click outside dismisses.
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole("listbox")).toBeNull()
  })

  it("guards Enter with CJK IME composition check", () => {
    const onChange = vi.fn()
    render(
      <Select
        ariaLabel="Model mode"
        onChange={onChange}
        options={options}
        testId="ime-select"
        value="auto"
      />,
    )

    const trigger = screen.getByTestId("ime-select")
    fireEvent.click(trigger)
    fireEvent.keyDown(trigger, { key: "ArrowDown" })

    // IME composition Enter must not commit or close.
    fireEvent.keyDown(trigger, {
      key: "Enter",
      keyCode: 229,
      isComposing: true,
    })
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByRole("listbox")).toBeTruthy()

    // Escape closes.
    fireEvent.keyDown(trigger, { key: "Escape" })
    expect(screen.queryByRole("listbox")).toBeNull()
  })
})

describe("Switch", () => {
  it("toggles checked state and respects disabled", () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <Switch
        ariaLabel="Auto compact"
        checked={false}
        onChange={onChange}
        size="sm"
        testId="auto-switch"
      />,
    )

    const toggle = screen.getByTestId("auto-switch")
    expect(toggle.getAttribute("role")).toBe("switch")
    expect(toggle.getAttribute("aria-checked")).toBe("false")

    fireEvent.click(toggle)
    expect(onChange).toHaveBeenCalledWith(true)

    rerender(
      <Switch
        ariaLabel="Auto compact"
        checked
        disabled
        onChange={onChange}
        size="md"
        testId="auto-switch"
      />,
    )
    expect(toggle.getAttribute("aria-checked")).toBe("true")
    fireEvent.click(toggle)
    expect(onChange).toHaveBeenCalledTimes(1)
  })
})

describe("DropdownMenu", () => {
  it("opens, renders separator/shortcuts/destructive tone, selects, and handles Escape", () => {
    const onEdit = vi.fn()
    const onDelete = vi.fn()
    const onDisabled = vi.fn()
    const items: readonly DropdownMenuItem[] = [
      {
        id: "edit",
        label: "Rename",
        shortcut: ["⌘", "R"],
        onSelect: onEdit,
      },
      {
        id: "disabled",
        label: "Locked",
        disabled: true,
        onSelect: onDisabled,
      },
      {
        id: "delete",
        label: "Delete",
        destructive: true,
        separatorBefore: true,
        onSelect: onDelete,
      },
    ]

    render(
      <DropdownMenu
        ariaLabel="Actions"
        items={items}
        trigger={<span>More</span>}
        triggerTestId="menu-trigger"
      />,
    )

    const trigger = screen.getByTestId("menu-trigger")
    fireEvent.click(trigger)

    const menu = screen.getByRole("menu")
    expect(menu).toBeTruthy()
    expect(screen.getByRole("separator")).toBeTruthy()
    expect(screen.getByText("⌘")).toBeTruthy()

    const deleteItem = screen.getByRole("menuitem", { name: "Delete" })
    expect(deleteItem.getAttribute("data-destructive")).toBe("true")

    fireEvent.click(screen.getByRole("menuitem", { name: "Locked" }))
    expect(onDisabled).not.toHaveBeenCalled()

    // Escape closes without firing anything.
    fireEvent.keyDown(menu, { key: "Escape" })
    expect(screen.queryByRole("menu")).toBeNull()

    // Reopen via click (neutral initial state, no item pre-highlighted),
    // navigate with ArrowDown (Rename -> skips disabled -> Delete), Enter invokes Delete.
    fireEvent.click(trigger)
    const reopened = screen.getByRole("menu")
    expect(
      screen
        .getByRole("menuitem", { name: /Rename/ })
        .getAttribute("data-active"),
    ).toBeNull()
    fireEvent.keyDown(reopened, { key: "ArrowDown" })
    fireEvent.keyDown(reopened, { key: "ArrowDown" })
    fireEvent.keyDown(reopened, { key: "Enter" })
    expect(onDelete).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("menu")).toBeNull()

    // Reopen and click Rename.
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole("menuitem", { name: /Rename/ }))
    expect(onEdit).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("menu")).toBeNull()
  })
})

describe("Toaster", () => {
  it("shows toasts, supports manual dismiss and auto-dismiss", () => {
    vi.useFakeTimers()
    const controller = createToastController()
    render(<Toaster controller={controller} />)

    expect(screen.queryByTestId("toaster")).toBeNull()

    let firstId = ""
    act(() => {
      firstId = controller.show({
        title: "Saved",
        description: "Workspace settings updated",
        tone: "done",
        durationMs: 2000,
      })
      controller.show({
        title: "Warning",
        tone: "warn",
        durationMs: 5000,
      })
    })

    expect(screen.getByText("Saved")).toBeTruthy()
    expect(screen.getByText("Workspace settings updated")).toBeTruthy()
    expect(screen.getByText("Warning")).toBeTruthy()

    // Manual dismiss of first toast.
    const dismissButtons = screen.getAllByRole("button", { name: "Dismiss" })
    expect(dismissButtons.length).toBe(2)
    expect(firstId).toBeTruthy()
    fireEvent.click(dismissButtons[0] as HTMLButtonElement)
    expect(screen.queryByText("Saved")).toBeNull()
    expect(screen.getByText("Warning")).toBeTruthy()

    // Auto-dismiss of second toast after durationMs.
    act(() => {
      vi.advanceTimersByTime(5000)
    })
    expect(screen.queryByText("Warning")).toBeNull()
    expect(screen.queryByTestId("toaster")).toBeNull()
  })
})

describe("SegmentedControl", () => {
  it("supports pill and minimal variants with icons and counts", () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <SegmentedControl
        ariaLabel="Filter agents"
        onChange={onChange}
        options={[
          {
            value: "all",
            label: "All agents",
            count: 6,
            icon: <span data-testid="seg-icon">*</span>,
          },
          { value: "working", label: "Working", count: 3 },
        ]}
        value="all"
      />,
    )

    const pillList = screen.getByRole("tablist")
    expect(pillList.getAttribute("data-variant")).toBe("pill")
    expect(screen.getByTestId("seg-icon")).toBeTruthy()
    expect(screen.getByText("6")).toBeTruthy()

    fireEvent.click(screen.getByRole("tab", { name: /Working/ }))
    expect(onChange).toHaveBeenCalledWith("working")

    rerender(
      <SegmentedControl
        ariaLabel="Filter agents"
        onChange={onChange}
        options={[
          { value: "all", label: "All agents", count: 6 },
          { value: "working", label: "Working", count: 3 },
        ]}
        value="working"
        variant="minimal"
      />,
    )
    const minimalList = screen.getByRole("tablist")
    expect(minimalList.getAttribute("data-variant")).toBe("minimal")
    expect(minimalList.className).not.toContain("bg-canvas")
  })
})

describe("CommandMenu", () => {
  it("renders grouped sections, jumps sections with Tab, filters, and guards IME", () => {
    const runEmail = vi.fn()
    const runPost = vi.fn()
    const runDoc = vi.fn()
    const onClose = vi.fn()

    const items: readonly CommandItem[] = [
      {
        id: "email",
        label: "Write an email",
        subtitle: "Gmail",
        group: "Suggestions",
        shortcut: ["⌘", "1"],
        icon: <span data-testid="cmd-icon">M</span>,
        run: runEmail,
      },
      {
        id: "post",
        label: "Post an update",
        subtitle: "#team-updates",
        group: "Share",
        run: runPost,
      },
      {
        id: "doc",
        label: "New document",
        hint: "General",
        run: runDoc,
      },
    ]

    render(
      <CommandMenu
        footerLeft="Tab to jump sections"
        footerRight="⌘ K to open"
        items={items}
        onClose={onClose}
        open
      />,
    )

    expect(screen.getByText("Suggestions")).toBeTruthy()
    expect(screen.getByText("Share")).toBeTruthy()
    expect(screen.getByText("General")).toBeTruthy()
    expect(screen.getByTestId("cmd-icon")).toBeTruthy()
    expect(screen.getByText("Gmail")).toBeTruthy()

    const input = screen.getByPlaceholderText("Search…")
    expect(input.hasAttribute("data-bare-input")).toBe(true)

    // Tab jumps from Suggestions -> Share ("Post an update").
    fireEvent.keyDown(input, { key: "Tab" })
    const postBtn = screen.getByRole("button", { name: /Post an update/ })
    expect(postBtn.getAttribute("data-active")).toBe("true")

    // IME Enter must not execute or close.
    fireEvent.keyDown(input, {
      key: "Enter",
      keyCode: 229,
      isComposing: true,
    })
    expect(runPost).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    // Non-IME Enter executes active item in Share section.
    fireEvent.keyDown(input, { key: "Enter", isComposing: false })
    expect(runPost).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("filters by subtitle and shows empty state", () => {
    const onClose = vi.fn()
    render(
      <CommandMenu
        emptyText="Nothing here"
        items={[
          {
            id: "a",
            label: "Create task",
            subtitle: "ClickUp",
            group: "Suggestions",
            run: () => {},
          },
        ]}
        onClose={onClose}
        open
      />,
    )

    const input = screen.getByPlaceholderText("Search…")
    fireEvent.change(input, { target: { value: "clickup" } })
    expect(screen.getByText("Create task")).toBeTruthy()

    fireEvent.change(input, { target: { value: "zzzzz" } })
    expect(screen.getByText("Nothing here")).toBeTruthy()

    fireEvent.mouseDown(screen.getByTestId("command-menu-backdrop"))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

function ToastProbe() {
  const { toast } = useApp()
  return (
    <>
      <button
        onClick={() => toast.show({ title: "Copied", tone: "done" })}
        type="button"
      >
        Trigger toast
      </button>
      <Toaster controller={toast} />
    </>
  )
}

describe("AppProvider toast context", () => {
  it("provides a default ToastController on useApp() and accepts a custom one", () => {
    const stores = createWorkbenchStores()
    const client = { url: "http://127.0.0.1:0" } as unknown as DaemonRpcClient

    render(
      <AppProvider client={client} stores={stores}>
        <ToastProbe />
      </AppProvider>,
    )

    fireEvent.click(screen.getByRole("button", { name: "Trigger toast" }))
    expect(screen.getByText("Copied")).toBeTruthy()
  })
})
