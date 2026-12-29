/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { en } from "../i18n/en.js"
import {
  ComposerOptionsPopover,
  ComposerPermissionsChip,
} from "./ComposerOptionsPopover.js"

vi.mock("../app-context.js", () => ({ useApp: () => ({ t: en }) }))
afterEach(cleanup)

function selection(...labels: string[]) {
  return {
    currentValue: labels[0]?.toLowerCase() ?? "",
    options: labels.map((label) => ({ label, value: label.toLowerCase() })),
  }
}

const accessSelect = {
  currentValue: "accept_edits",
  disabled: false,
  options: [
    {
      value: "accept_edits",
      label: "Accept edits",
      description: "Allow file changes",
      icon: <span>✎</span>,
    },
    {
      value: "ask",
      label: "Ask",
      description: "Ask before running commands",
      icon: <span>🛡</span>,
    },
  ],
} as const

function setup() {
  const props = {
    modelSelect: selection("Sonnet 4", "Opus"),
    thoughtLevelSelect: {
      ...selection("Low", "Medium", "High"),
      currentValue: "high",
      label: "Effort",
    },
    modeSelect: selection("Plan", "Code"),
    readonlyMode: false,
    onModelChange: vi.fn(),
    onThoughtLevelChange: vi.fn(),
    onModeChange: vi.fn(),
    onAccessChange: vi.fn(),
  }
  const view = render(<ComposerOptionsPopover {...props} />)
  const trigger = screen.getByRole("button", { name: en.composerOptions })
  return { props, trigger, ...view }
}

it("renders T3Code-style model + EffortGlyph trigger and docked two-column + footer permissions picker", () => {
  const { props, trigger, rerender } = setup()
  rerender(
    <ComposerOptionsPopover
      {...props}
      accessSelect={accessSelect}
      providerId="claude-code"
    />,
  )
  expect(trigger.title).toBe("Sonnet 4 · High · Plan · Accept edits")
  expect(trigger.textContent).toContain("Sonnet 4")
  expect(trigger.querySelector("[data-composer-effort-glyph]")).toBeTruthy()
  expect(trigger.querySelector("svg title")?.textContent).toBe("Claude Code")
  expect(trigger.dataset.accessValue).toBe("accept_edits")
  expect(trigger.getAttribute("aria-haspopup")).toBe("dialog")

  fireEvent.click(trigger)
  expect(trigger.getAttribute("aria-expanded")).toBe("true")
  expect(
    screen.getByRole("button", { name: "High" }).getAttribute("aria-pressed"),
  ).toBe("true")

  fireEvent.click(screen.getByTestId("composer-model-option-opus"))
  fireEvent.click(screen.getByRole("button", { name: "Low" }))
  fireEvent.click(screen.getByRole("button", { name: "Code" }))

  // Permissions live in the docked footer menu with a horizontal icon radio bar + live description preview.
  fireEvent.click(screen.getByTestId("composer-permissions-trigger"))
  const active = screen.getByTestId("composer-access-option-accept_edits")
  expect(active.getAttribute("aria-pressed")).toBe("true")
  const preview = screen.getByTestId("composer-permissions-preview")
  expect(preview.textContent).toContain("Allow file changes")
  const ask = screen.getByTestId("composer-access-option-ask")
  fireEvent.pointerEnter(ask)
  expect(preview.textContent).toContain("Ask before running commands")
  fireEvent.click(ask)

  expect(props.onAccessChange.mock.calls).toEqual([["ask"]])
  expect(props.onModelChange.mock.calls).toEqual([["opus"]])
  expect(props.onThoughtLevelChange.mock.calls).toEqual([["low"]])
  expect(props.onModeChange.mock.calls).toEqual([["code"]])
})

it("shows word label for special effort levels and filters long model lists", () => {
  const { props, trigger, rerender } = setup()
  rerender(
    <ComposerOptionsPopover
      {...props}
      modelSelect={selection(
        "Sonnet 4",
        "Opus 4",
        "Haiku 4",
        "GPT-5",
        "Gemini 3",
      )}
      thoughtLevelSelect={{
        ...selection("Low", "High", "Max"),
        currentValue: "max",
        label: "Effort",
      }}
    />,
  )
  expect(trigger.textContent).toContain("Max")
  fireEvent.click(trigger)
  const search = screen.getByPlaceholderText(en.searchModels)
  search.focus()
  fireEvent.change(search, { target: { value: "gpt" } })
  fireEvent.keyDown(search, { key: "ArrowDown", keyCode: 229 })
  expect(document.activeElement).toBe(search)
  fireEvent.keyDown(search, { key: "ArrowDown", isComposing: true })
  expect(document.activeElement).toBe(search)
  fireEvent.keyDown(search, { key: "ArrowDown" })
  expect(document.activeElement).toBe(
    screen.getByTestId("composer-model-option-gpt-5"),
  )
  expect(screen.queryByTestId("composer-model-option-opus 4")).toBeNull()
})

it("renders permissions directly when no models, effort, or mode are available", () => {
  const { props, trigger, rerender } = setup()
  rerender(
    <ComposerOptionsPopover
      {...props}
      accessSelect={accessSelect}
      modeSelect={null}
      modelSelect={null}
      thoughtLevelSelect={null}
    />,
  )
  fireEvent.click(trigger)
  fireEvent.click(screen.getByTestId("composer-access-option-ask"))
  expect(props.onAccessChange).toHaveBeenCalledWith("ask")
})

it("omits empty sections and falls back to default label", () => {
  const { props, trigger, rerender } = setup()
  rerender(
    <ComposerOptionsPopover
      {...props}
      modeSelect={null}
      thoughtLevelSelect={null}
    />,
  )
  expect(trigger.textContent).toBe("Sonnet 4")
  fireEvent.click(trigger)
  expect(screen.getByText(en.noExtraOptions)).toBeTruthy()
  rerender(
    <ComposerOptionsPopover
      {...props}
      modelSelect={selection()}
      thoughtLevelSelect={null}
    />,
  )
  expect(trigger.textContent).toBe("Plan")
  rerender(
    <ComposerOptionsPopover
      {...props}
      modeSelect={null}
      modelSelect={null}
      thoughtLevelSelect={null}
    />,
  )
  expect(trigger.textContent).toBe(en.composerOptionsEmpty)
})

it("focuses the current model, navigates by arrow and restores focus on Escape", () => {
  const { trigger } = setup()
  fireEvent.click(trigger)
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Sonnet 4" }),
  )
  fireEvent.keyDown(screen.getByRole("button", { name: "Sonnet 4" }), {
    key: "ArrowDown",
  })
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Opus" }),
  )
  fireEvent.keyDown(screen.getByRole("button", { name: "Opus" }), {
    key: "Escape",
  })
  expect(trigger.getAttribute("aria-expanded")).toBe("false")
  expect(document.activeElement).toBe(trigger)
})

it("dismisses on outside click", () => {
  const { trigger } = setup()
  fireEvent.click(trigger)
  expect(screen.getByRole("dialog")).toBeTruthy()
  fireEvent.pointerDown(document.body)
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("locks only a sole readonly mode", () => {
  const { trigger, props, rerender } = setup()
  rerender(
    <ComposerOptionsPopover
      {...props}
      modeSelect={selection("plan")}
      readonlyMode
    />,
  )
  fireEvent.click(trigger)
  const only = screen.getByRole("button", { name: "plan" })
  expect(only.hasAttribute("disabled")).toBe(true)
  fireEvent.click(only)
  expect(props.onModeChange).not.toHaveBeenCalled()
  rerender(<ComposerOptionsPopover {...props} readonlyMode />)
  fireEvent.click(screen.getByRole("button", { name: "Code" }))
  expect(props.onModeChange).toHaveBeenCalledWith("code")
})

it("renders ComposerPermissionsChip and updates access level via radio bar", () => {
  const onAccessChange = vi.fn()
  render(
    <ComposerPermissionsChip
      accessSelect={accessSelect}
      onAccessChange={onAccessChange}
    />,
  )
  const chip = screen.getByTestId("composer-permissions-chip")
  expect(chip.textContent).toContain("Accept edits")
  fireEvent.click(chip)
  fireEvent.click(screen.getByTestId("composer-access-option-ask"))
  expect(onAccessChange).toHaveBeenCalledWith("ask")
})

it("dismisses only the top layer on Escape and ignores IME Escape", () => {
  const { props, trigger, rerender } = setup()
  rerender(<ComposerOptionsPopover {...props} accessSelect={accessSelect} />)
  fireEvent.click(trigger)
  const permissions = screen.getByTestId("composer-permissions-trigger")
  fireEvent.click(permissions)
  fireEvent.keyDown(document, { key: "Escape", isComposing: true })
  expect(permissions.getAttribute("aria-expanded")).toBe("true")
  fireEvent.keyDown(document, { key: "Escape" })
  expect(permissions.getAttribute("aria-expanded")).toBe("false")
  expect(document.activeElement).toBe(permissions)
  fireEvent.pointerDown(document.body)
  expect(trigger.getAttribute("aria-expanded")).toBe("false")
})
