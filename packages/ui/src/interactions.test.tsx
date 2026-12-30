/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import {
  CommandMenu,
  ConfirmDialog,
  ConfirmProvider,
  CopyButton,
  createToastController,
  Dialog,
  Toaster,
  useConfirm,
} from "./index.js"

afterEach(cleanup)

it("retains command identity through changes and selects a nearby enabled replacement", () => {
  const command = (id: string) => ({ id, label: id, run: vi.fn() })
  const a = command("a")
  const b = command("b")
  const c = command("c")
  const d = command("d")
  const menu = (items: React.ComponentProps<typeof CommandMenu>["items"]) => (
    <CommandMenu open items={items} onClose={vi.fn()} />
  )
  const { rerender } = render(menu([a, b, c, d]))
  const input = screen.getByRole("textbox")
  fireEvent.keyDown(input, { key: "ArrowDown" })
  rerender(menu([d, a, b, c]))
  expect(screen.getByText("b").closest("button")?.dataset.active).toBe("true")
  rerender(menu([d, a, { ...c, disabled: true }]))
  fireEvent.keyDown(input, { key: "Enter" })
  expect(a.run).toHaveBeenCalledOnce()
})

it("queues localized confirmations, guards IME, and cancels pending requests on unmount", async () => {
  const { result, unmount } = renderHook(useConfirm, {
    wrapper: ConfirmProvider,
  })
  const pending: Promise<boolean>[] = []
  act(() => {
    for (const title of ["First", "Second", "Third", "Fourth", "Fifth"])
      pending.push(
        result.current({
          title,
          closeLabel: "关闭",
          confirmLabel: "确认",
          tone: "danger",
        }),
      )
  })
  expect(screen.getByLabelText("关闭")).toBeTruthy()
  fireEvent.keyDown(document, { key: "Escape", keyCode: 229 })
  fireEvent.click(screen.getByText("确认"))
  expect(screen.getByText("Second")).toBeTruthy()
  fireEvent.keyDown(document, { key: "Escape" })
  fireEvent.click(screen.getByTestId("dialog-backdrop"))
  unmount()
  expect(await Promise.all(pending)).toEqual([true, false, false, false, false])
})

it("locks all confirmation dismissal paths only while a mutation is pending", () => {
  const onCancel = vi.fn()
  const onConfirm = vi.fn()
  const view = (pending: boolean) => (
    <ConfirmDialog
      open
      title="Archive?"
      pending={pending}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  )
  const { rerender } = render(view(true))
  const cancel = screen.getByRole<HTMLButtonElement>("button", {
    name: "Cancel",
  })
  const close = screen.getByRole<HTMLButtonElement>("button", { name: "Close" })
  function dismiss() {
    fireEvent.click(cancel)
    fireEvent.click(close)
    fireEvent.keyDown(document, { key: "Escape" })
    fireEvent.click(screen.getByTestId("dialog-backdrop"))
  }
  dismiss()
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter" })
  expect(onCancel).not.toHaveBeenCalled()
  expect(onConfirm).not.toHaveBeenCalled()
  expect(cancel.disabled).toBe(true)
  expect(close.disabled).toBe(true)
  rerender(view(false))
  dismiss()
  expect(onCancel).toHaveBeenCalledTimes(4)
})

it("localizes toast dismissal", () => {
  const controller = createToastController()
  controller.show({ title: "Saved", durationMs: 0 })
  render(<Toaster controller={controller} dismissLabel="关闭" />)
  fireEvent.click(screen.getByLabelText("关闭"))
  expect(screen.queryByRole("status")).toBeNull()
})

it("places receipts above the composer and keeps adjacent actions independent", () => {
  const controller = createToastController()
  const undo = vi.fn()
  controller.show({ title: "Queued", durationMs: 0 })
  controller.show({
    title: "Archived",
    action: { label: "Undo", onClick: undo },
    durationMs: 0,
  })
  render(<Toaster controller={controller} />)
  const stack = screen.getByTestId("toaster")
  expect(stack.className).toMatch(/\btop-\d+\b/)
  expect(stack.className).not.toMatch(/\bbottom-/)
  fireEvent.click(screen.getAllByRole("button", { name: "Dismiss" })[0])
  expect(screen.queryByText("Queued")).toBeNull()
  expect(undo).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Undo" }))
  expect(undo).toHaveBeenCalledOnce()
  expect(screen.queryByRole("status")).toBeNull()
})

it("accepts Enter only outside IME composition on the focused dialog", async () => {
  const { result } = renderHook(useConfirm, { wrapper: ConfirmProvider })
  let answer: Promise<boolean> | undefined
  act(() => {
    answer = result.current({ title: "Proceed?" })
  })
  const dialog = screen.getByRole("dialog")
  fireEvent.keyDown(dialog, { key: "Enter", isComposing: true })
  expect(document.activeElement).toBe(dialog)
  fireEvent.keyDown(dialog, { key: "Enter" })
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(await answer).toBe(true)
})

it.each(["lg", "xl"] as const)(
  "removes body padding only when %s dialogs request flush",
  (size) => {
    const dialog = (flush: boolean) => (
      <Dialog open title="Editor" size={size} flush={flush} onClose={vi.fn()}>
        <span>Body</span>
      </Dialog>
    )
    const { rerender } = render(dialog(true))
    const body = screen.getByText("Body").parentElement
    expect(body?.classList.contains("px-5")).toBe(false)
    rerender(dialog(false))
    expect(body?.classList.contains("px-5")).toBe(true)
  },
)

it("reports clipboard failures and limits copy feedback to the copied value", async ({
  onTestFinished,
}) => {
  const writeText = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("denied"))
  vi.stubGlobal("navigator", { clipboard: { writeText } })
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  const failed = vi.fn()
  const button = (value: string) => (
    <CopyButton
      label="Copy"
      value={value}
      copiedLabel="Copied"
      onError={failed}
    />
  )
  const { rerender } = render(button("one"))
  fireEvent.click(screen.getByRole("button", { name: "Copy" }))
  await screen.findByRole("button", { name: "Copied" })
  expect(writeText).toHaveBeenCalledWith("one")
  rerender(button("two"))
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Copy" }))
  })
  expect(failed).toHaveBeenCalledOnce()
})
