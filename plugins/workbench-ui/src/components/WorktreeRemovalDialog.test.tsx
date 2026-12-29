/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, expect, it } from "vitest"
import { AppProvider } from "../app-context.js"
import type { DaemonRpcClient } from "../rpc-client.js"
import { createWorkbenchStores } from "../stores.js"
import { WorktreeRemovalDialog } from "./WorktreeRemovalDialog.js"

afterEach(cleanup)

it.each([
  ["en", "Removal blocked · Active turns · Hidden Git index entries"],
  ["zh-CN", "无法移除 · 活跃回合 · Git 索引隐藏了文件变化"],
] as const)(
  "localizes blockers and preserves unknown codes in %s",
  async (locale, expected) => {
    const tree = {
      id: "wt",
      workspaceId: "ws",
      branch: "heph/first",
      path: "/wt",
      repoPath: "/repo",
      status: "active" as const,
      createdAt: "2026-12-29T12:00:00Z",
    }
    const client = {
      call: async () => ({
        threadIds: ["first"],
        activeTurnIds: ["turn-1"],
        activeTaskIds: [],
        pendingGateIds: [],
        queuedDeliveryIds: [],
        activeWriterThreadId: null,
        dirtyCount: 0,
        untrackedCount: 0,
        unpushedCount: 0,
        blockers: ["turns", "hiddenIndex", "unknown", "constructor"],
        canRemove: false,
      }),
    }
    render(
      <AppProvider
        client={client as unknown as DaemonRpcClient}
        stores={createWorkbenchStores()}
        initialLocale={locale}
      >
        <WorktreeRemovalDialog trees={[tree]} onClose={() => {}} />
      </AppProvider>,
    )
    expect((await screen.findByRole("alert")).textContent?.trim()).toBe(
      `${expected} · unknown · constructor`,
    )
  },
)
