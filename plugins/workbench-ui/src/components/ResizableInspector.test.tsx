/** @vitest-environment jsdom */
import type { ProviderSubagent, TurnEvent } from "@heph/protocol"
import { act, cleanup, render, screen } from "@testing-library/react"
import { Profiler } from "react"
import { afterEach, expect, it } from "vitest"
import { AppProvider } from "../app-context.js"
import { zhCN } from "../i18n/zh-CN.js"
import { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { ResizableInspector } from "./ResizableInspector.js"

afterEach(cleanup)

it("repaints the provider inspector for late results but skips unrelated tokens", () => {
  const stores = createWorkbenchStores()
  const createdAt = "2026-12-29T12:00:00Z"
  const provider: ProviderSubagent = {
    id: "task",
    title: "Search",
    parentThreadId: "parent",
    parentTurnId: "first",
    startedAt: createdAt,
    updatedAt: createdAt,
    status: "running",
  }
  const event: TurnEvent = {
    id: "call",
    turnId: "first",
    kind: "tool_call",
    sequence: 1,
    createdAt,
    payload: { providerSubagent: provider },
  }
  stores.turnEvent.set(() => [event])
  const client = new DaemonRpcClient({
    endpoint: { url: "http://localhost", token: "test" },
  })
  let renders = 0
  render(
    <AppProvider stores={stores} client={client} initialLocale="zh-CN">
      <Profiler
        id="provider"
        onRender={() => {
          renders++
        }}
      >
        <ResizableInspector
          inspector={{
            kind: "subagent",
            origin: "provider",
            provider,
            title: provider.title,
            parentThreadId: provider.parentThreadId,
          }}
          onClose={() => {}}
        />
      </Profiler>
    </AppProvider>,
  )
  const running = "inspector-rail-subagent-running"
  expect(screen.getByTestId(running)).toBeTruthy()
  const initial = renders
  act(() =>
    stores.turnEvent.set((events) => [
      ...events,
      { ...event, id: "token", kind: "text_delta", payload: { text: "ok" } },
    ]),
  )
  expect(renders).toBe(initial)
  act(() =>
    stores.turnEvent.set((events) => [
      ...events,
      {
        ...event,
        id: "result",
        kind: "tool_result",
        turnId: "later",
        sequence: 2,
        payload: {
          providerSubagent: {
            ...provider,
            status: "completed",
            summary: "Found it",
          },
        },
      },
    ]),
  )
  expect(screen.queryByTestId(running)).toBeNull()
  expect(screen.getByText("Found it")).toBeTruthy()
  expect(
    screen.getByRole("tablist", { name: zhCN.openInInspector }),
  ).toBeTruthy()
})
