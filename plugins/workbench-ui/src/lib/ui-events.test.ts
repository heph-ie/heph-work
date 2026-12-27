// @vitest-environment jsdom
import { expect, it } from "vitest"
import {
  dispatchInsertComposerQuote,
  dispatchOpenWorkspaceFile,
  HEPH_INSERT_COMPOSER_QUOTE_EVENT,
  HEPH_OPEN_WORKSPACE_FILE_EVENT,
} from "./ui-events.js"

it("delivers composer quotes and optional file locations on window", () => {
  const details: unknown[] = []
  const controller = new AbortController()
  const options = { signal: controller.signal }
  window.addEventListener(
    HEPH_INSERT_COMPOSER_QUOTE_EVENT,
    (event) => details.push(event.detail),
    options,
  )
  window.addEventListener(
    HEPH_OPEN_WORKSPACE_FILE_EVENT,
    (event) => details.push(event.detail),
    options,
  )
  dispatchInsertComposerQuote("Review this")
  dispatchOpenWorkspaceFile("notes.md")
  dispatchOpenWorkspaceFile("main.ts", 24)
  controller.abort()
  expect(details).toStrictEqual([
    { text: "Review this" },
    { path: "notes.md" },
    { path: "main.ts", line: 24 },
  ])
})
