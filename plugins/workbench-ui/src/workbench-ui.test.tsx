/** @vitest-environment jsdom */

import type { DaemonEventEnvelope } from "@heph/protocol"
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AppProvider, useApp } from "./app-context.js"
import {
  clearStoredEndpoint,
  loadStoredEndpoint,
  persistEndpoint,
  resolveBootstrap,
} from "./bootstrap.js"
import { createClientKernel } from "./client-kernel.js"
import { ActivityDrawer } from "./components/ActivityDrawer.js"
import { AvatarPicker } from "./components/AvatarPicker.js"
import {
  BOTTOM_TERMINAL_HEIGHT_STORAGE_KEY,
  BOTTOM_TERMINAL_MAX_HEIGHT,
  BOTTOM_TERMINAL_MIN_HEIGHT,
} from "./components/BottomTerminalDrawer.js"
import { ChatComposer } from "./components/ChatComposer.js"
import { CreateEntityModal } from "./components/CreateEntityModal.js"
import { CreateProjectModal } from "./components/CreateProjectModal.js"
import { DaemonSwitcher } from "./components/DaemonSwitcher.js"
import { DelegatedTaskRows } from "./components/DelegatedTaskRows.js"
import { DiffDrawer, parseDiffFiles } from "./components/DiffDrawer.js"
import { NeedsYouInbox } from "./components/NeedsYouInbox.js"
import { PendingApprovalDock } from "./components/PendingApprovalDock.js"
import { ProjectTeamPanel } from "./components/ProjectTeamPanel.js"
import {
  INSPECTOR_MAX_WIDTH,
  INSPECTOR_MIN_WIDTH,
  INSPECTOR_WIDTH_STORAGE_KEY,
  ResizableInspector,
} from "./components/ResizableInspector.js"
import { RightEdgeChrome } from "./components/RightEdgeChrome.js"
import { TurnStream } from "./components/TurnStream.js"
import { hydrateStores } from "./hydration.js"
import { en } from "./i18n/en.js"
import { zhCN } from "./i18n/zh-CN.js"
import { isImeCompositionKey } from "./lib/ime.js"
import { renderMarkdown, stripMarkdown } from "./lib/markdown.js"
import { PREFERENCES_STORAGE_KEY, readPreferences } from "./lib/preferences.js"
import {
  collectDescendantTasks,
  conversationDisplayTitle,
  threadSubagentSummary,
} from "./lib/project-helpers.js"
import {
  summarizeActivityEvent,
  summarizeToolTrace,
} from "./lib/turn-event-format.js"
import { LayoutState, NavService } from "./nav.js"
import { AgentAvatar, MORANDI_AVATAR_TONES } from "./primitives/AgentAvatar.js"
import { AgentIcon, BRANDED_PRESET_IDS } from "./primitives/AgentIcon.js"
import { CommandMenu } from "./primitives/CommandMenu.js"
import { createToastController, Toaster } from "./primitives/Toaster.js"
import { DaemonRpcClient } from "./rpc-client.js"
import { createStore, createWorkbenchStores } from "./stores.js"
import { ChannelThreadView } from "./views/ChannelThreadView.js"
import { DmView } from "./views/DmView.js"
import { HandoffsView } from "./views/HandoffsView.js"
import { SettingsDaemonView } from "./views/SettingsDaemonView.js"
import { SettingsPermissionsView } from "./views/SettingsPermissionsView.js"
import { SettingsPluginsView } from "./views/SettingsPluginsView.js"
import { SettingsPreferencesView } from "./views/SettingsPreferencesView.js"
import { SettingsRolesView } from "./views/SettingsRolesView.js"
import { SettingsWorkspacesView } from "./views/SettingsWorkspacesView.js"
import { StartPageView } from "./views/StartPageView.js"
import { TasksBoardView } from "./views/TasksBoardView.js"
import { WorkbenchShell } from "./views/WorkbenchShell.js"

afterEach(() => {
  cleanup()
  window.localStorage.removeItem("heph.locale")
  window.localStorage.removeItem("heph.theme")
  window.localStorage.removeItem("heph.preferences.v1")
})

const NOW = "2026-12-24T00:00:00.000Z"

function mockClient() {
  return {
    url: "http://127.0.0.1:0",
    call: vi.fn(async () => ({})),
    uploadAttachment: vi.fn(async () => ({})),
    uploadAvatar: vi.fn(async () => ({
      avatarId: "a".repeat(32),
      mimeType: "image/png",
      size: 64,
    })),
    avatarUrl: vi.fn(
      (avatarId: string) =>
        `http://127.0.0.1:0/api/avatars/${encodeURIComponent(avatarId)}`,
    ),
    switchDaemon: vi.fn(),
    retry: vi.fn(),
    connect: vi.fn(),
  } as unknown as DaemonRpcClient & {
    call: ReturnType<typeof vi.fn>
    uploadAttachment: ReturnType<typeof vi.fn>
    uploadAvatar: ReturnType<typeof vi.fn>
    avatarUrl: ReturnType<typeof vi.fn>
  }
}

function envelope(type: string, payload: unknown): DaemonEventEnvelope {
  return {
    id: `evt_${Math.random().toString(36).slice(2)}`,
    seq: 1,
    type,
    workspaceId: "ws_1",
    createdAt: NOW,
    payload,
  } as DaemonEventEnvelope
}

interface SeedOptions {
  channelKind?: "dm" | "channel"
  withWorktree?: boolean
  withToolTrace?: boolean
  withChildThread?: boolean
  withPendingGate?: boolean
}

function seedStores(
  stores: ReturnType<typeof createWorkbenchStores>,
  opts: SeedOptions = {},
) {
  stores.applyEnvelope(
    envelope("workspace.created", {
      workspace: {
        id: "ws_1",
        name: "demo",
        rootPath: "/tmp/demo",
        createdAt: NOW,
      },
    }),
  )
  stores.applyEnvelope(
    envelope("agent_profile.added", {
      agentProfile: {
        id: "ag_1",
        workspaceId: "ws_1",
        name: "claude",
        providerId: "claude-code",
        permissionPolicy: "ask",
        createdAt: NOW,
      },
    }),
  )
  stores.applyEnvelope(
    envelope("agent_profile.added", {
      agentProfile: {
        id: "ag_2",
        workspaceId: "ws_1",
        name: "codex",
        providerId: "codex",
        permissionPolicy: "accept_edits",
        createdAt: NOW,
      },
    }),
  )
  stores.applyEnvelope(
    envelope("channel.created", {
      channel: {
        id: "ch_1",
        workspaceId: "ws_1",
        kind: opts.channelKind ?? "dm",
        name: "claude",
        leadAgentId: "ag_1",
        memberAgentIds: ["ag_1", "ag_2"],
        maxAutoHops: 5,
      },
    }),
  )
  const thread: Record<string, unknown> = {
    id: "th_1",
    channelId: "ch_1",
    workspaceId: "ws_1",
    createdAt: NOW,
  }
  if (opts.withWorktree) {
    thread.worktreeId = "wt_1"
    stores.applyEnvelope(
      envelope("worktree.created", {
        worktree: {
          id: "wt_1",
          workspaceId: "ws_1",
          repoPath: "/tmp/demo",
          path: "/tmp/demo/.heph/wt_1",
          branch: "heph/wt-1",
          status: "active",
          createdAt: NOW,
        },
      }),
    )
  }
  stores.applyEnvelope(envelope("thread.created", { thread }))
  stores.applyEnvelope(
    envelope("message.appended", {
      message: {
        id: "msg_1",
        threadId: "th_1",
        sequence: 1,
        authorType: "human",
        authorLabel: "human",
        body: "please fix the bug",
        hopCount: 0,
        createdAt: NOW,
      },
    }),
  )
  stores.applyEnvelope(
    envelope("message.appended", {
      message: {
        id: "msg_2",
        threadId: "th_1",
        sequence: 2,
        authorType: "agent",
        authorLabel: "claude",
        agentProfileId: "ag_1",
        body: "on it — tracing the bug now",
        hopCount: 0,
        createdAt: NOW,
      },
    }),
  )
  stores.applyEnvelope(
    envelope("turn.started", {
      turn: {
        id: "turn_1",
        threadId: "th_1",
        memberSessionId: "ms_1",
        agentProfileId: "ag_1",
        triggerMessageId: "msg_1",
        triggerSequence: 1,
        status: "running",
        handedOff: false,
        createdAt: NOW,
      },
    }),
  )
  if (opts.withToolTrace) {
    stores.applyEnvelope(
      envelope("turn_event.appended", {
        turnEvent: {
          id: "te_1",
          turnId: "turn_1",
          sequence: 0,
          kind: "tool_call",
          payload: { tool: "read_file", summary: "src/index.ts" },
          createdAt: NOW,
        },
      }),
    )
  }
  stores.applyEnvelope(
    envelope("member_session.upserted", {
      memberSession: {
        id: "ms_1",
        threadId: "th_1",
        agentProfileId: "ag_1",
        status: "running",
        lastSeenSequence: 1,
        stoppedThroughSequence: 0,
        createdAt: NOW,
        updatedAt: NOW,
      },
    }),
  )
  if (opts.withChildThread) {
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_2",
          channelId: "ch_1",
          workspaceId: "ws_1",
          parentThreadId: "th_1",
          title: "codex fan-out",
          worktreeId: opts.withWorktree ? "wt_1" : undefined,
          createdAt: NOW,
        },
      }),
    )
  }
  if (opts.withPendingGate) {
    stores.applyEnvelope(
      envelope("gate.raised", {
        gate: {
          id: "g_1",
          workspaceId: "ws_1",
          threadId: "th_1",
          turnId: "turn_1",
          kind: "permission",
          status: "pending",
          title: "run rm -rf build/",
          payload: { command: "rm -rf build/" },
          createdAt: NOW,
        },
      }),
    )
  }
}

function renderApp(
  stores: ReturnType<typeof createWorkbenchStores>,
  client: DaemonRpcClient,
  ui: React.ReactNode,
) {
  return render(
    <AppProvider client={client} stores={stores}>
      {ui}
    </AppProvider>,
  )
}

function pickSelectOption(testId: string, value: string) {
  fireEvent.click(screen.getByTestId(testId))
  const option = Array.from(
    document.body.querySelectorAll<HTMLElement>('[role="option"]'),
  ).find((el) => el.getAttribute("data-value") === value)
  if (!option) {
    throw new Error(
      `Select "${testId}" did not render option with data-value="${value}"`,
    )
  }
  fireEvent.click(option)
}

describe("CJK IME composition guard (Red Line #6)", () => {
  it("flags isComposing, keyCode 229 and the legacy Process key", () => {
    expect(isImeCompositionKey({ isComposing: true, key: "Enter" })).toBe(true)
    expect(isImeCompositionKey({ keyCode: 229, key: "Enter" })).toBe(true)
    expect(isImeCompositionKey({ key: "Process" })).toBe(true)
    expect(isImeCompositionKey({ key: "Enter" })).toBe(false)
  })

  it("does not submit while composing; plain Enter submits", () => {
    const stores = createWorkbenchStores()
    seedStores(stores)
    const client = mockClient()
    renderApp(
      stores,
      client,
      <ChatComposer
        memberAgentIds={["ag_1"]}
        threadId="th_1"
        workspaceId="ws_1"
      />,
    )
    const textarea = screen.getByPlaceholderText(/Message|输入消息/)
    fireEvent.change(textarea, { target: { value: "你好世界" } })
    // IME selection confirm: must NOT submit.
    fireEvent.keyDown(textarea, {
      key: "Enter",
      keyCode: 229,
      isComposing: true,
    })
    expect(client.call).not.toHaveBeenCalledWith(
      "channels.postHumanMessage",
      expect.anything(),
    )
    // Plain Enter submits through channels.postHumanMessage.
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: false })
    expect(client.call).toHaveBeenCalledWith(
      "channels.postHumanMessage",
      expect.objectContaining({ threadId: "th_1", body: "你好世界" }),
    )
  })
})

describe("DM view", () => {
  it("renders tool traces, the inspector/terminal toggles and the stop button", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, {
      channelKind: "dm",
      withWorktree: true,
      withToolTrace: true,
    })
    const client = mockClient()
    const nav = new NavService(stores)
    nav.setRoute({ kind: "dm", channelId: "ch_1" })
    render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <RightEdgeChrome onBackToApp={() => {}} />
        <DmView channelId="ch_1" />
      </AppProvider>,
    )
    expect(screen.getByTestId("stop-button")).toBeTruthy()
    expect(screen.getByText(/Ran 1 tool/)).toBeTruthy()
    expect(screen.getByTestId("thread-more-menu")).toBeTruthy()
    expect(screen.getByTestId("inspector-toggle-button")).toBeTruthy()
    expect(screen.getByTestId("inspector-terminal-button")).toBeTruthy()
  })
})

describe("Channel + Thread view", () => {
  it("shows the Lead badge, @mention autocomplete, child-worktree cards", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, {
      channelKind: "channel",
      withWorktree: true,
      withChildThread: true,
    })
    const client = mockClient()
    render(
      <AppProvider client={client} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )
    fireEvent.click(screen.getByTestId("nav-channel-ch_1"))
    expect(screen.getByTestId("lead-switcher").title).toContain("claude")
    // @mention autocomplete lists the channel's agents.
    const textarea = screen.getByPlaceholderText(/Message|输入消息/)
    fireEvent.change(textarea, { target: { value: "@" } })
    // codex appears in sidebar, member strip AND the mention dropdown.
    expect(screen.getAllByText("codex").length).toBeGreaterThanOrEqual(2)
    // Child fan-out thread appears in both the expanded Project-First sidebar
    // tree and as a compact ChildWorktreeCards row inside root thread th_1.
    expect(screen.getByTestId("nav-thread-th_2").textContent).toContain(
      "codex fan-out",
    )
    expect(
      screen.getByTestId("child-worktree-card-th_2").textContent,
    ).toContain("codex fan-out")
  })

  it("shows the global Needs you badge when gates are pending", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel", withPendingGate: true })
    const client = mockClient()
    render(
      <AppProvider client={client} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )
    expect(screen.getByTestId("global-needs-you-badge")).toBeTruthy()
  })
})

describe("Needs you inbox", () => {
  it("renders pending gates and dispatches gate.resolve on approve", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { withPendingGate: true })
    const client = mockClient()
    renderApp(stores, client, <NeedsYouInbox onClose={() => {}} />)
    expect(screen.getByTestId("needs-you-inbox").textContent).toContain(
      "run rm -rf build/",
    )
    fireEvent.click(screen.getByText("Approve"))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith(
        "gate.resolve",
        expect.objectContaining({ gateId: "g_1" }),
      )
    })
  })

  it("shows the empty state when nothing is pending without a green Done badge", () => {
    const stores = createWorkbenchStores()
    const client = mockClient()
    const { container } = renderApp(
      stores,
      client,
      <NeedsYouInbox onClose={() => {}} />,
    )
    const empty = screen.getByTestId("needs-you-empty")
    expect(empty).toBeTruthy()
    expect(screen.getByTestId("needs-you-inbox").textContent).not.toContain(
      "Done",
    )
    expect(container.querySelector(".bg-status-done")).toBeNull()
  })

  it("switches Open / Resolved tabs and filters gates via search input", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { withWorktree: true })
    stores.applyEnvelope(
      envelope("gate.raised", {
        gate: {
          id: "g_perm",
          workspaceId: "ws_1",
          threadId: "th_1",
          turnId: "turn_1",
          kind: "permission",
          status: "pending",
          title: "Run git status",
          payload: { command: "git status", path: "/tmp/demo/src/app.ts" },
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("gate.raised", {
        gate: {
          id: "g_ques",
          workspaceId: "ws_1",
          threadId: "th_1",
          turnId: "turn_1",
          kind: "question",
          status: "pending",
          title: "Choose queue backend",
          payload: {
            question: "Which queue backend should we use?",
            options: ["Kafka", { label: "SQS", value: "sqs" }],
          },
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("gate.resolved", {
        gate: {
          id: "g_done",
          workspaceId: "ws_1",
          threadId: "th_1",
          turnId: "turn_1",
          kind: "permission",
          status: "resolved",
          title: "Install deps",
          payload: { command: "pnpm install" },
          resolution: { outcome: "approved", note: "looks good" },
          resolvedBy: "human",
          createdAt: NOW,
          resolvedAt: NOW,
        },
      }),
    )

    const client = mockClient()
    renderApp(stores, client, <NeedsYouInbox onClose={() => {}} />)

    expect(screen.getByTestId("needs-you-item-g_perm")).toBeTruthy()
    expect(screen.getByTestId("needs-you-item-g_ques")).toBeTruthy()
    expect(screen.queryByTestId("needs-you-item-g_done")).toBeNull()

    const search = screen.getByTestId("needs-you-search")
    fireEvent.change(search, { target: { value: "git status" } })
    expect(screen.getByTestId("needs-you-item-g_perm")).toBeTruthy()
    expect(screen.queryByTestId("needs-you-item-g_ques")).toBeNull()

    fireEvent.change(search, { target: { value: "" } })
    fireEvent.click(screen.getByRole("tab", { name: en.resolved }))
    expect(screen.getByTestId("needs-you-item-g_done")).toBeTruthy()
    expect(screen.queryByTestId("needs-you-item-g_perm")).toBeNull()
    expect(screen.getByTestId("needs-you-resolution").textContent).toContain(
      "looks good",
    )
  })

  it("Review Focus #4: suppresses shortcuts inside note input/IME and handles 1-9 + resolve on body focus", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores)
    stores.applyEnvelope(
      envelope("gate.raised", {
        gate: {
          id: "g_ques",
          workspaceId: "ws_1",
          threadId: "th_1",
          turnId: "turn_1",
          kind: "question",
          status: "pending",
          title: "Pick deployment target",
          payload: {
            question: "Select one target:",
            options: [
              { label: "Staging", value: "staging", description: "Canary env" },
              { label: "Production", value: "prod" },
            ],
          },
          createdAt: NOW,
        },
      }),
    )

    const client = mockClient()
    renderApp(
      stores,
      client,
      <div>
        <NeedsYouInbox onClose={() => {}} />
        <textarea data-testid="aux-textarea" />
      </div>,
    )

    const noteInput = screen.getByTestId(
      "needs-you-note-input",
    ) as HTMLInputElement
    noteInput.focus()
    fireEvent.keyDown(noteInput, { key: "1" })
    fireEvent.change(noteInput, { target: { value: "1" } })
    fireEvent.keyDown(noteInput, { key: "Enter" })
    expect(noteInput.value).toBe("1")
    expect(
      screen.getByTestId("needs-you-option-0").getAttribute("aria-pressed"),
    ).toBe("false")
    expect(client.call).not.toHaveBeenCalled()

    // Also suppressed inside <textarea> and during IME composition on body.
    const auxTextarea = screen.getByTestId(
      "aux-textarea",
    ) as HTMLTextAreaElement
    auxTextarea.focus()
    fireEvent.keyDown(auxTextarea, { key: "1" })
    expect(
      screen.getByTestId("needs-you-option-0").getAttribute("aria-pressed"),
    ).toBe("false")

    auxTextarea.blur()
    document.body.focus()
    fireEvent.keyDown(document.body, { key: "1", isComposing: true })
    fireEvent.keyDown(document.body, {
      key: "Enter",
      keyCode: 229,
      isComposing: true,
    })
    expect(
      screen.getByTestId("needs-you-option-0").getAttribute("aria-pressed"),
    ).toBe("false")
    expect(client.call).not.toHaveBeenCalled()

    // Body focus + plain '1' selects option 1 (index 0); resolving sends full payload.
    fireEvent.keyDown(document.body, { key: "1" })
    expect(
      screen.getByTestId("needs-you-option-0").getAttribute("aria-pressed"),
    ).toBe("true")

    fireEvent.change(noteInput, { target: { value: "Ship after CI" } })
    fireEvent.click(screen.getByTestId("needs-you-send"))

    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("gate.resolve", {
        gateId: "g_ques",
        resolution: {
          outcome: "answered",
          optionIndex: 0,
          value: "staging",
          note: "Ship after CI",
        },
      })
    })
  })

  it("rotates item to end on Later without calling gate.cancel and auto-advances on resolve", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { withWorktree: true })
    stores.applyEnvelope(
      envelope("gate.raised", {
        gate: {
          id: "g_1",
          workspaceId: "ws_1",
          threadId: "th_1",
          turnId: "turn_1",
          kind: "permission",
          status: "pending",
          title: "First gate",
          payload: { command: "echo first", path: "/tmp/demo/a.ts" },
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("gate.raised", {
        gate: {
          id: "g_2",
          workspaceId: "ws_1",
          threadId: "th_1",
          turnId: "turn_1",
          kind: "permission",
          status: "pending",
          title: "Second gate",
          payload: { command: "echo second", path: "/tmp/demo/b.ts" },
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("artifact.attached", {
        artifactRef: {
          id: "art_1",
          workspaceId: "ws_1",
          threadId: "th_1",
          turnId: "turn_1",
          kind: "patch",
          label: "fix.patch",
          uri: "file:///tmp/demo/fix.patch",
          createdAt: NOW,
        },
      }),
    )

    const client = mockClient()
    renderApp(stores, client, <NeedsYouInbox onClose={() => {}} />)

    expect(screen.getByTestId("needs-you-pager").textContent).toContain("1 / 2")
    expect(screen.getByTestId("needs-you-command").textContent).toContain(
      "echo first",
    )
    expect(screen.getByTestId("needs-you-path").textContent).toContain(
      "/tmp/demo/a.ts",
    )
    expect(screen.getByTestId("needs-you-artifact-art_1")).toBeTruthy()

    fireEvent.click(screen.getByTestId("needs-you-later"))
    expect(client.call).not.toHaveBeenCalled()
    expect(screen.getByTestId("needs-you-command").textContent).toContain(
      "echo second",
    )
    const itemsAfterLater = screen.getAllByTestId(/^needs-you-item-/)
    expect(itemsAfterLater.map((el) => el.getAttribute("data-testid"))).toEqual(
      ["needs-you-item-g_2", "needs-you-item-g_1"],
    )

    // Approving g_2 advances back to g_1 after RPC resolves without manual click.
    fireEvent.click(screen.getByTestId("needs-you-approve"))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("gate.resolve", {
        gateId: "g_2",
        resolution: { outcome: "approved" },
      })
      expect(screen.getByTestId("needs-you-command").textContent).toContain(
        "echo first",
      )
    })
  })

  it("preserves gate focus, note draft, and shows error on gate.resolve failure until retry succeeds", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores)
    stores.applyEnvelope(
      envelope("gate.raised", {
        gate: {
          id: "g_1",
          workspaceId: "ws_1",
          threadId: "th_1",
          turnId: "turn_1",
          kind: "permission",
          status: "pending",
          title: "First gate",
          payload: { command: "echo first" },
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("gate.raised", {
        gate: {
          id: "g_2",
          workspaceId: "ws_1",
          threadId: "th_1",
          turnId: "turn_1",
          kind: "permission",
          status: "pending",
          title: "Second gate",
          payload: { command: "echo second" },
          createdAt: NOW,
        },
      }),
    )

    const client = mockClient()
    client.call.mockRejectedValueOnce(new Error("Daemon unreachable"))

    renderApp(stores, client, <NeedsYouInbox onClose={() => {}} />)

    const noteInput = screen.getByTestId(
      "needs-you-note-input",
    ) as HTMLInputElement
    fireEvent.change(noteInput, { target: { value: "keep this note" } })

    fireEvent.click(screen.getByTestId("needs-you-approve"))

    await waitFor(() => {
      expect(screen.getByTestId("needs-you-error").textContent).toContain(
        "Daemon unreachable",
      )
    })
    expect(screen.getByTestId("needs-you-command").textContent).toContain(
      "echo first",
    )
    expect(noteInput.value).toBe("keep this note")

    // Retry succeeds: error clears and focus advances to g_2.
    client.call.mockResolvedValueOnce({
      id: "g_1",
      workspaceId: "ws_1",
      threadId: "th_1",
      turnId: "turn_1",
      kind: "permission",
      status: "resolved",
      title: "First gate",
      payload: { command: "echo first" },
      resolution: { outcome: "approved", note: "keep this note" },
      resolvedBy: "human",
      createdAt: NOW,
      resolvedAt: NOW,
    })
    fireEvent.click(screen.getByTestId("needs-you-approve"))

    await waitFor(() => {
      expect(screen.getByTestId("needs-you-command").textContent).toContain(
        "echo second",
      )
    })
    expect(screen.queryByTestId("needs-you-error")).toBeNull()
  })

  it("does not leak error or hijack focus when switching gates while gate.resolve is in flight", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores)
    for (const [id, title, command] of [
      ["g_1", "First gate", "echo first"],
      ["g_2", "Second gate", "echo second"],
      ["g_3", "Third gate", "echo third"],
    ] as const) {
      stores.applyEnvelope(
        envelope("gate.raised", {
          gate: {
            id,
            workspaceId: "ws_1",
            threadId: "th_1",
            turnId: "turn_1",
            kind: "permission",
            status: "pending",
            title,
            payload: { command },
            createdAt: NOW,
          },
        }),
      )
    }

    let rejectFirst!: (err: Error) => void
    let resolveSecond!: (value: unknown) => void
    let callCount = 0
    const client = mockClient()
    client.call.mockImplementation(() => {
      callCount += 1
      if (callCount === 1) {
        return new Promise((_, reject) => {
          rejectFirst = reject
        })
      }
      return new Promise((resolve) => {
        resolveSecond = resolve
      })
    })

    renderApp(stores, client, <NeedsYouInbox onClose={() => {}} />)

    // Start resolving g_1, switch to g_3, then reject g_1 -> no error leak.
    fireEvent.click(screen.getByTestId("needs-you-approve"))
    fireEvent.click(screen.getByTestId("needs-you-item-g_3"))
    expect(screen.getByTestId("needs-you-command").textContent).toContain(
      "echo third",
    )
    rejectFirst(new Error("stale g_1 error"))
    await waitFor(() => {
      expect(
        (screen.getByTestId("needs-you-approve") as HTMLButtonElement).disabled,
      ).toBe(false)
    })
    expect(screen.queryByTestId("needs-you-error")).toBeNull()
    expect(screen.getByTestId("needs-you-command").textContent).toContain(
      "echo third",
    )

    // Start resolving g_1, switch to g_3, type note, then resolve g_1 ->
    // store updates unconditionally while focus and note on g_3 stay intact.
    fireEvent.click(screen.getByTestId("needs-you-item-g_1"))
    fireEvent.click(screen.getByTestId("needs-you-approve"))
    fireEvent.click(screen.getByTestId("needs-you-item-g_3"))
    const noteInput = screen.getByTestId(
      "needs-you-note-input",
    ) as HTMLInputElement
    fireEvent.change(noteInput, { target: { value: "keep g3 note" } })

    const g1 = stores.gate.getSnapshot().find((g) => g.id === "g_1")
    resolveSecond({
      ...g1,
      status: "resolved",
      resolution: { outcome: "approved" },
      resolvedBy: "human",
      resolvedAt: NOW,
    })

    await waitFor(() => {
      expect(
        stores.gate.getSnapshot().find((g) => g.id === "g_1")?.status,
      ).toBe("resolved")
    })
    expect(screen.getByTestId("needs-you-command").textContent).toContain(
      "echo third",
    )
    expect(noteInput.value).toBe("keep g3 note")
  })

  it("wires Open Diff and clickable Thread jump inside WorkbenchShell", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, {
      channelKind: "channel",
      withWorktree: true,
      withPendingGate: true,
    })
    const client = mockClient()
    client.call.mockImplementation(async (method: string) =>
      method === "worktree.diff" ? "+const ok = true\n" : {},
    )
    render(
      <AppProvider client={client} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )

    fireEvent.click(screen.getByTestId("nav-needs-you"))
    expect(screen.getByTestId("needs-you-inbox")).toBeTruthy()

    fireEvent.click(screen.getByTestId("needs-you-open-diff"))
    expect(screen.getByTestId("diff-drawer")).toBeTruthy()

    fireEvent.click(screen.getByTestId("needs-you-jump-thread"))
    expect(screen.queryByTestId("needs-you-inbox")).toBeNull()
    expect(screen.getByText("please fix the bug")).toBeTruthy()
  })
})

describe("bilingual i18n toggle (zh-CN / en)", () => {
  it("switches sidebar copy between languages from Settings mode", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { withPendingGate: true })
    const client = mockClient()
    render(
      <AppProvider client={client} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )
    expect(screen.getByTestId("nav-needs-you").textContent).toContain(
      "Needs you",
    )
    // Main sidebar omits language switcher so daemon chip never truncates.
    expect(screen.queryByRole("tab", { name: "简体中文" })).toBeNull()
    expect(
      screen.getByTestId("sidebar-settings-button").getAttribute("data-active"),
    ).toBe("false")
    fireEvent.click(screen.getByTestId("sidebar-settings-button"))
    // Unified footer keeps sidebar-settings-button mounted with data-active="true".
    expect(
      screen.getByTestId("sidebar-settings-button").getAttribute("data-active"),
    ).toBe("true")
    expect(screen.getByTestId("nav-settings-preferences").textContent).toBe(
      "Appearance",
    )
    expect(screen.getByTestId("settings-preferences-view")).toBeTruthy()
    fireEvent.click(screen.getByRole("tab", { name: "简体中文" }))
    expect(screen.getByTestId("nav-settings-preferences").textContent).toBe(
      "外观与排版",
    )
    fireEvent.click(screen.getByTestId("sidebar-back-button"))
    expect(
      screen.getByTestId("sidebar-settings-button").getAttribute("data-active"),
    ).toBe("false")
    expect(screen.getByTestId("nav-needs-you").textContent).toContain("需要你")
    fireEvent.click(screen.getByTestId("sidebar-settings-button"))
    fireEvent.click(screen.getByRole("tab", { name: "English" }))
    expect(screen.getByTestId("nav-settings-preferences").textContent).toBe(
      "Appearance",
    )
  })
})

describe("AgentIcon v2 preset marks (BF-5)", () => {
  it("renders distinct brand SVGs for all 5 v2 preset IDs", () => {
    const { container } = render(
      <div>
        {BRANDED_PRESET_IDS.map((id) => (
          <span data-testid={`icon-${id}`} key={id}>
            <AgentIcon agentId={id} size="16" />
          </span>
        ))}
      </div>,
    )
    expect(BRANDED_PRESET_IDS).toEqual([
      "claude-code",
      "codex",
      "opencode",
      "pi",
      "antigravity",
    ])
    const marks = BRANDED_PRESET_IDS.map(
      (id) =>
        container.querySelector(`[data-testid="icon-${id}"] svg`)?.innerHTML,
    )
    expect(marks.every((markup) => typeof markup === "string")).toBe(true)
    expect(new Set(marks).size).toBe(BRANDED_PRESET_IDS.length)
    // The authored pi monogram documents itself via its <title>.
    expect(
      container.querySelector('[data-testid="icon-pi"] title')?.textContent,
    ).toBe("Pi")
  })
})

describe("BF-1: pending gates hydrate on reload", () => {
  function hydrateClient(gates: unknown[] = [], failGateList = false) {
    return {
      url: "http://127.0.0.1:0",
      call: vi.fn(async (method: string) => {
        if (method === "workspace.list") {
          return [
            { id: "ws_1", name: "demo", rootPath: "/tmp/demo", createdAt: NOW },
          ]
        }
        if (method === "gate.list" || method === "gate.listPending") {
          if (failGateList) {
            throw new Error(`rpc method "${method}" is not registered`)
          }
          return gates
        }
        return []
      }),
      uploadAttachment: vi.fn(async () => ({})),
      uploadAvatar: vi.fn(async () => ({
        avatarId: "a".repeat(32),
        mimeType: "image/png",
        size: 64,
      })),
      avatarUrl: vi.fn(
        (avatarId: string) =>
          `http://127.0.0.1:0/api/avatars/${encodeURIComponent(avatarId)}`,
      ),
      switchDaemon: vi.fn(),
      retry: vi.fn(),
      connect: vi.fn(),
    } as unknown as DaemonRpcClient & { call: ReturnType<typeof vi.fn> }
  }

  it("seeds stores.gate from gate.listPending so the inbox survives a refresh", async () => {
    const stores = createWorkbenchStores()
    const pendingGate = {
      id: "g_1",
      workspaceId: "ws_1",
      threadId: "th_1",
      kind: "permission",
      status: "pending",
      title: "run rm -rf build/",
      payload: {},
      createdAt: NOW,
    }
    await hydrateStores(hydrateClient([pendingGate]), stores)
    expect(stores.gate.getSnapshot()).toHaveLength(1)
    expect(stores.gate.getSnapshot()[0].id).toBe("g_1")
    expect(stores.workspace.getSnapshot()).toHaveLength(1)
  })

  it("stops writing to stores when isCurrent flips false mid-hydration", async () => {
    const stores = createWorkbenchStores()
    let resolveWorkspaces!: (value: unknown) => void
    const client = {
      url: "http://127.0.0.1:0",
      call: vi.fn((method: string) => {
        if (method === "workspace.list") {
          return new Promise((resolve) => {
            resolveWorkspaces = resolve
          })
        }
        return Promise.resolve([])
      }),
    } as unknown as DaemonRpcClient & { call: ReturnType<typeof vi.fn> }

    let current = true
    const pending = hydrateStores(client, stores, () => current)
    current = false
    resolveWorkspaces([
      { id: "ws_stale", name: "stale", rootPath: "/tmp/stale", createdAt: NOW },
    ])
    await pending

    expect(stores.workspace.getSnapshot()).toEqual([])
    expect(
      client.call.mock.calls.some(([method]) => method === "agent.list"),
    ).toBe(false)
  })

  it("completes hydration without gates on a minimal daemon without channel-bus", async () => {
    const stores = createWorkbenchStores()
    const client = hydrateClient([], true)
    await expect(hydrateStores(client, stores)).resolves.toBeUndefined()
    expect(stores.gate.getSnapshot()).toEqual([])
    expect(stores.workspace.getSnapshot()).toHaveLength(1)
  })

  it("renders the hydrated pending gate in the Needs-you inbox", async () => {
    const stores = createWorkbenchStores()
    const pendingGate = {
      id: "g_1",
      workspaceId: "ws_1",
      threadId: "th_1",
      kind: "question",
      status: "pending",
      title: "ship it?",
      payload: {},
      createdAt: NOW,
    }
    await hydrateStores(hydrateClient([pendingGate]), stores)
    const client = mockClient()
    renderApp(stores, client, <NeedsYouInbox onClose={() => {}} />)
    expect(screen.getByTestId("needs-you-inbox").textContent).toContain(
      "ship it?",
    )
  })
})

describe("BF-3: CommandMenu IME guard", () => {
  it("does not run the command or close the palette on IME-confirm Enter", () => {
    const run = vi.fn()
    const onClose = vi.fn()
    render(
      <CommandMenu
        items={[{ id: "cmd", label: "Do thing", run }]}
        onClose={onClose}
        open
      />,
    )
    const input = screen.getByPlaceholderText("Search…")
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229, isComposing: true })
    expect(run).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByPlaceholderText("Search…")).toBeTruthy()
    fireEvent.keyDown(input, { key: "Enter", isComposing: false })
    expect(run).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe("BF-4: DaemonSwitcher IME guard", () => {
  it("does not submit the connect form on IME-confirm Enter", () => {
    const stores = createWorkbenchStores()
    const client = mockClient()
    renderApp(stores, client, <DaemonSwitcher onClose={() => {}} />)
    const inputs = document.querySelectorAll("form input")
    expect(inputs.length).toBeGreaterThanOrEqual(2)
    fireEvent.change(inputs[0], {
      target: { value: "http://127.0.0.1:8787" },
    })
    fireEvent.change(inputs[1], { target: { value: "tok" } })
    fireEvent.keyDown(inputs[0], {
      key: "Enter",
      keyCode: 229,
      isComposing: true,
    })
    expect(client.switchDaemon).not.toHaveBeenCalled()
    fireEvent.submit(document.querySelector("form") as HTMLFormElement)
    expect(client.switchDaemon).toHaveBeenCalledWith(
      expect.objectContaining({ url: "http://127.0.0.1:8787", token: "tok" }),
    )
  })
})

describe("BF-6: endpoint persistence and unconfigured connect UI", () => {
  const originalLocation = window.location

  afterEach(() => {
    window.localStorage.clear()
  })

  it("persists the ?token= endpoint, strips it, and reconnects from storage after refresh", () => {
    window.history.replaceState(null, "", "/?token=abc123")
    const first = resolveBootstrap()
    expect(first).toEqual({ url: "http://localhost:3000", token: "abc123" })
    // Credential stripped from the address bar…
    expect(window.location.search).toBe("")
    // …but persisted, so a refresh after the strip still resolves.
    const second = resolveBootstrap()
    expect(second).toEqual({ url: "http://localhost:3000", token: "abc123" })
    clearStoredEndpoint()
    expect(resolveBootstrap()).toBeNull()
  })

  it("prefers the Electron preload injection over the URL and storage", () => {
    ;(globalThis as { __HEPH_DAEMON__?: unknown }).__HEPH_DAEMON__ = {
      url: "http://127.0.0.1:8787",
      token: "injected",
    }
    try {
      expect(resolveBootstrap()).toEqual({
        url: "http://127.0.0.1:8787",
        token: "injected",
      })
    } finally {
      delete (globalThis as { __HEPH_DAEMON__?: unknown }).__HEPH_DAEMON__
    }
  })

  it("auto-opens the DaemonSwitcher and shows the connect banner when unconfigured", () => {
    const stores = createWorkbenchStores()
    const client = mockClient()
    render(
      <AppProvider client={client} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )
    // Fresh stores: endpoint null, state idle → connect UI surfaces.
    expect(screen.getByTestId("connect-banner")).toBeTruthy()
    expect(screen.getByText(/Switch daemon|切换守护进程/)).toBeTruthy()
    void originalLocation
  })

  it("persists endpoints switched via the client hook", () => {
    const endpoint = { url: "http://remote:1", token: "t", label: "remote" }
    persistEndpoint(endpoint)
    expect(loadStoredEndpoint()).toEqual(endpoint)
    clearStoredEndpoint()
    expect(loadStoredEndpoint()).toBeNull()
  })

  it("renders live streaming text deltas and error events for unclaimed turns", () => {
    const stores = createWorkbenchStores()
    stores.agent.set(() => [
      {
        id: "ag-codex",
        workspaceId: "ws-1",
        name: "codex",
        providerId: "codex",
        permissionPolicy: "ask",
        hostToolsPolicy: "agent",
        createdAt: "2026-12-25T00:00:00.000Z",
      },
    ])
    stores.turn.set(() => [
      {
        id: "turn-live",
        threadId: "th-1",
        memberSessionId: "ms-1",
        agentProfileId: "ag-codex",
        triggerMessageId: "msg-1",
        triggerSequence: 1,
        status: "running",
        handedOff: false,
        createdAt: "2026-12-25T00:00:01.000Z",
      },
      {
        id: "turn-err",
        threadId: "th-1",
        memberSessionId: "ms-1",
        agentProfileId: "ag-codex",
        triggerMessageId: "msg-2",
        triggerSequence: 2,
        status: "failed",
        handedOff: false,
        createdAt: "2026-12-25T00:00:02.000Z",
      },
    ])
    stores.turnEvent.set(() => [
      {
        id: "te-1",
        turnId: "turn-live",
        sequence: 0,
        kind: "text_delta",
        payload: { text: "Streaming reply…" },
        createdAt: "2026-12-25T00:00:01.100Z",
      },
      {
        id: "te-2",
        turnId: "turn-err",
        sequence: 0,
        kind: "error",
        payload: { message: "Authentication required" },
        createdAt: "2026-12-25T00:00:02.100Z",
      },
    ])
    const client = mockClient()
    render(
      <AppProvider client={client} stores={stores}>
        <TurnStream gates={[]} threadId="th-1" />
      </AppProvider>,
    )
    expect(screen.getByText("Streaming reply…")).toBeTruthy()
    expect(screen.getByTestId("turn-error-turn-err").textContent).toContain(
      "Authentication required",
    )
  })
})

describe("workbench UI regressions & interactions", () => {
  it("lists DMs alongside group conversations", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_dm_codex",
          workspaceId: "ws_1",
          kind: "dm",
          name: "dm-codex",
          leadAgentId: "ag_2",
          memberAgentIds: ["ag_2"],
          maxAutoHops: 5,
        },
      }),
    )
    const client = mockClient()
    renderApp(stores, client, <WorkbenchShell />)
    expect(screen.getByTestId("nav-channel-ch_1")).toBeTruthy()
    expect(screen.getByTestId("nav-channel-ch_dm_codex")).toBeTruthy()
  })

  it("supports keyboard @mention navigation while keeping IME Enter guarded", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    const client = mockClient()
    renderApp(
      stores,
      client,
      <ChatComposer
        memberAgentIds={["ag_1", "ag_2"]}
        threadId="th_1"
        workspaceId="ws_1"
      />,
    )
    const textarea = screen.getByTestId("composer-input") as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: "@" } })
    expect(screen.getByTestId("mention-menu")).toBeTruthy()
    fireEvent.keyDown(textarea, { key: "ArrowDown" })
    // IME selection Enter must not accept a mention or post the message.
    fireEvent.keyDown(textarea, {
      key: "Enter",
      keyCode: 229,
      isComposing: true,
    })
    expect(textarea.value).toBe("@")
    expect(client.call).not.toHaveBeenCalledWith(
      "channels.postHumanMessage",
      expect.anything(),
    )
    // Real Enter inserts the highlighted mention (@codex) and does not submit.
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: false })
    expect(textarea.value).toBe("@codex ")
    expect(client.call).not.toHaveBeenCalledWith(
      "channels.postHumanMessage",
      expect.anything(),
    )
  })

  it("updates composer-access-select via agent.update without posting a message", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    const client = mockClient()
    renderApp(
      stores,
      client,
      <ChatComposer
        memberAgentIds={["ag_1"]}
        threadId="th_1"
        workspaceId="ws_1"
      />,
    )
    const select = screen.getByTestId("composer-access-select")
    expect(select.getAttribute("data-value")).toBe("ask")
    pickSelectOption("composer-access-select", "accept_edits")
    await waitFor(() => {
      expect(select.getAttribute("data-value")).toBe("accept_edits")
      expect(client.call).toHaveBeenCalledWith("agent.update", {
        agentId: "ag_1",
        permissionPolicy: "accept_edits",
      })
    })
    expect(client.call).not.toHaveBeenCalledWith(
      "channels.postHumanMessage",
      expect.anything(),
    )
  })

  it("shows Diff and Terminal via workspace fallback and displays agent name in DmView", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel", withWorktree: false })
    stores.daemon.set(() => ({
      endpoint: { url: "http://127.0.0.1:8787", label: "local" },
      state: "online",
      missedEvents: false,
    }))
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_dm_codex",
          workspaceId: "ws_1",
          kind: "dm",
          name: "dm-codex",
          leadAgentId: "ag_2",
          memberAgentIds: ["ag_2"],
          maxAutoHops: 5,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_dm_codex",
          channelId: "ch_dm_codex",
          workspaceId: "ws_1",
          createdAt: NOW,
        },
      }),
    )
    const client = mockClient()
    const nav = new NavService(stores)
    nav.setRoute({
      kind: "dm",
      channelId: "ch_dm_codex",
      threadId: "th_dm_codex",
    })
    const shell = render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )
    expect(shell.container.textContent).not.toContain("dm-codex")
    expect(shell.container.textContent).toContain("codex")
    fireEvent.click(screen.getByTestId("inspector-toggle-button"))
    expect(screen.getByTestId("resizable-inspector")).toBeTruthy()
    expect(screen.getByTestId("diff-drawer")).toBeTruthy()
    fireEvent.click(screen.getByTestId("inspector-terminal-button"))
    expect(
      screen.getByTestId("bottom-terminal-drawer").getAttribute("data-open"),
    ).toBe("true")
    expect(screen.getAllByTestId("terminal-drawer")).toHaveLength(1)
    fireEvent.click(screen.getByTestId("inspector-close"))
    fireEvent.click(screen.getByTestId("bottom-terminal-close"))
    expect(
      screen.getByTestId("bottom-terminal-drawer").getAttribute("data-open"),
    ).toBe("false")

    fireEvent.click(screen.getByTestId("nav-channel-ch_1"))
    fireEvent.click(screen.getByTestId("inspector-toggle-button"))
    expect(screen.getByTestId("resizable-inspector")).toBeTruthy()
    expect(screen.getByTestId("diff-drawer")).toBeTruthy()
    fireEvent.click(screen.getByTestId("inspector-terminal-button"))
    expect(
      screen.getByTestId("bottom-terminal-drawer").getAttribute("data-open"),
    ).toBe("true")
    expect(screen.getAllByTestId("terminal-drawer")).toHaveLength(2)
  })

  it("guards IME Enter in CreateEntityModal and creates a channel via RPC", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    const onClose = vi.fn()
    const client = {
      ...mockClient(),
      call: vi.fn(async (method: string) => {
        if (method === "channel.create") {
          return {
            id: "ch_new",
            workspaceId: "ws_1",
            kind: "channel",
            name: "design",
            leadAgentId: "ag_1",
            memberAgentIds: ["ag_1", "ag_2"],
            maxAutoHops: 5,
          }
        }
        if (method === "thread.create") {
          return {
            id: "th_new",
            channelId: "ch_new",
            workspaceId: "ws_1",
            createdAt: NOW,
          }
        }
        return {}
      }),
    } as unknown as DaemonRpcClient & { call: ReturnType<typeof vi.fn> }

    renderApp(
      stores,
      client,
      <CreateEntityModal mode="channel" onClose={onClose} />,
    )
    const input = screen.getByTestId("create-channel-name")
    fireEvent.change(input, { target: { value: "design" } })
    fireEvent.keyDown(input, {
      key: "Enter",
      keyCode: 229,
      isComposing: true,
    })
    expect(client.call).not.toHaveBeenCalled()

    fireEvent.submit(screen.getByTestId("create-modal-channel"))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith(
        "channel.create",
        expect.objectContaining({
          workspaceId: "ws_1",
          kind: "channel",
          name: "design",
          leadAgentId: "ag_1",
        }),
      )
      expect(client.call).toHaveBeenCalledWith(
        "thread.create",
        expect.objectContaining({
          workspaceId: "ws_1",
          channelId: "ch_new",
        }),
      )
      expect(onClose).toHaveBeenCalledTimes(1)
    })
  })

  it("renders Markdown, omits human label, and avoids duplicate Running badge during thinking", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    stores.applyEnvelope(
      envelope("message.appended", {
        message: {
          id: "msg_md",
          threadId: "th_1",
          sequence: 3,
          authorType: "agent",
          authorLabel: "claude",
          agentProfileId: "ag_1",
          body: "Check **bold** and `inline`\n\n```ts\nconst x = 1\n```",
          hopCount: 0,
          createdAt: NOW,
        },
      }),
    )
    const client = mockClient()
    const { container } = renderApp(
      stores,
      client,
      <TurnStream gates={[]} threadId="th_1" />,
    )
    expect(screen.getByTestId("human-msg-msg_1").textContent).toBe(
      "please fix the bug",
    )
    expect(container.querySelector("strong")?.textContent).toBe("bold")
    expect(container.querySelector("code")?.textContent).toBe("inline")
    expect(container.querySelector("pre code")?.textContent).toContain(
      "const x = 1",
    )
    // Active turn msg_2 shows shimmer ThinkingState without a duplicate Running badge.
    const activeTurn = screen.getByTestId("turn-turn_1")
    expect(activeTurn.textContent).toMatch(/Thinking|思考/)
    expect(activeTurn.textContent).not.toMatch(/\bRunning\b|运行中/)
  })
})

describe("Task 5: hydration extensions, avatar RPCs, AgentAvatar, and AvatarPicker", () => {
  it("hydrates agentTemplate.list, archived agents, and gate.list with fallback", async () => {
    const stores = createWorkbenchStores()
    const template = {
      id: "tpl_1",
      name: "Architect",
      providerId: "claude-code",
      permissionPolicy: "ask",
      createdAt: NOW,
      updatedAt: NOW,
    }
    const archivedAgent = {
      id: "ag_arch",
      workspaceId: "ws_1",
      name: "old-codex",
      providerId: "codex",
      permissionPolicy: "readonly",
      createdAt: NOW,
      archivedAt: NOW,
    }
    const resolvedGate = {
      id: "g_resolved",
      workspaceId: "ws_1",
      threadId: "th_1",
      kind: "question",
      status: "resolved",
      title: "Ship?",
      payload: {},
      resolvedBy: "human",
      createdAt: NOW,
    }

    const client = {
      url: "http://127.0.0.1:0",
      call: vi.fn(async (method: string) => {
        if (method === "workspace.list") {
          return [
            { id: "ws_1", name: "demo", rootPath: "/tmp/demo", createdAt: NOW },
          ]
        }
        if (method === "agentTemplate.list") {
          return [template]
        }
        if (method === "agent.list") {
          return [archivedAgent]
        }
        if (method === "gate.list") {
          throw new Error('rpc method "gate.list" is not registered')
        }
        if (method === "gate.listPending") {
          return [resolvedGate]
        }
        return []
      }),
    } as unknown as DaemonRpcClient & { call: ReturnType<typeof vi.fn> }

    await hydrateStores(client, stores)

    expect(stores.agentTemplate.getSnapshot()).toEqual([template])
    expect(stores.agent.getSnapshot()).toEqual([archivedAgent])
    expect(stores.gate.getSnapshot()).toEqual([resolvedGate])
    expect(client.call).toHaveBeenCalledWith("agentTemplate.list")
    expect(client.call).toHaveBeenCalledWith("agent.list", {
      workspaceId: "ws_1",
      includeArchived: true,
    })
    expect(client.call).toHaveBeenCalledWith("gate.list", {
      status: "all",
      limit: 100,
    })
    expect(client.call).toHaveBeenCalledWith("gate.listPending", {})
  })

  it("uploads avatar via POST /api/avatars and builds avatarUrl without token query", async () => {
    const client = new DaemonRpcClient({
      endpoint: { url: "http://127.0.0.1:8787", token: "secret-tok" },
    })
    expect(client.avatarUrl("a".repeat(32))).toBe(
      `http://127.0.0.1:8787/api/avatars/${"a".repeat(32)}`,
    )

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          avatarId: "b".repeat(32),
          mimeType: "image/png",
          size: 4,
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      ),
    )
    try {
      const blob = new Blob([new Uint8Array([1, 2, 3, 4])], {
        type: "image/png",
      })
      const result = await client.uploadAvatar(blob)
      expect(result).toEqual({
        avatarId: "b".repeat(32),
        mimeType: "image/png",
        size: 4,
      })
      expect(fetchSpy).toHaveBeenCalledWith(
        "http://127.0.0.1:8787/api/avatars",
        expect.objectContaining({
          method: "POST",
          headers: { authorization: "Bearer secret-tok" },
        }),
      )
      const init = fetchSpy.mock.calls[0]?.[1]
      expect(init?.body).toBeInstanceOf(FormData)
      expect((init?.body as FormData | undefined)?.get("file")).toBeTruthy()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("renders deterministic offline notionists AgentAvatar with size-gated badge and uploaded URL", () => {
    const first = render(
      <AgentAvatar name="architect" providerId="claude-code" size="md" />,
    )
    const firstImg = first.container.querySelector("img")
    const firstSrc = firstImg?.getAttribute("src") ?? ""
    const firstTone = first.container
      .querySelector('[data-testid="agent-avatar"]')
      ?.getAttribute("data-avatar-tone")
    expect(firstSrc.startsWith("data:image/svg+xml")).toBe(true)
    expect(first.getByTestId("agent-avatar-badge")).toBeTruthy()
    first.unmount()

    const second = render(
      <AgentAvatar name="architect" providerId="claude-code" size="md" />,
    )
    expect(second.container.querySelector("img")?.getAttribute("src")).toBe(
      firstSrc,
    )
    expect(
      second.container
        .querySelector('[data-testid="agent-avatar"]')
        ?.getAttribute("data-avatar-tone"),
    ).toBe(firstTone)
    second.unmount()

    const xs = render(
      <AgentAvatar name="architect" providerId="claude-code" size="xs" />,
    )
    expect(xs.queryByTestId("agent-avatar-badge")).toBeNull()
    xs.unmount()

    const lg = render(
      <AgentAvatar name="architect" providerId="codex" size="lg" />,
    )
    expect(lg.getByTestId("agent-avatar-badge")).toBeTruthy()
    lg.unmount()

    const uploadedId = "c".repeat(32)
    const uploaded = render(
      <AgentAvatar
        avatar={{
          kind: "uploaded",
          avatarId: uploadedId,
          mimeType: "image/png",
          bgTone: "teal",
        }}
        name="custom"
        providerId="opencode"
        size="md"
      />,
    )
    expect(uploaded.container.querySelector("img")?.getAttribute("src")).toBe(
      `/api/avatars/${uploadedId}`,
    )
    expect(uploaded.getByTestId("agent-avatar-badge")).toBeTruthy()
  })

  it("shuffles seed, switches 8 Morandi tones, and uploads custom avatar in AvatarPicker", async () => {
    const stores = createWorkbenchStores()
    const client = mockClient()
    const onChange = vi.fn()
    const uploadedId = "d".repeat(32)
    client.uploadAvatar.mockResolvedValueOnce({
      avatarId: uploadedId,
      mimeType: "image/webp",
      size: 256,
    })

    renderApp(
      stores,
      client,
      <AvatarPicker
        name="codex"
        onChange={onChange}
        providerId="codex"
        value={{ kind: "notionists", seed: "seed-1", bgTone: "violet" }}
      />,
    )

    // Large preview and no external faces.notion.com link inside the app UI
    expect(screen.getByTestId("agent-avatar").getAttribute("data-size")).toBe(
      "lg",
    )
    expect(screen.queryByTestId("avatar-faces-link")).toBeNull()

    // Shuffle seed
    fireEvent.click(screen.getByTestId("avatar-shuffle"))
    expect(onChange).toHaveBeenCalledTimes(1)
    const shuffled = onChange.mock.calls[0]?.[0]
    expect(shuffled.kind).toBe("notionists")
    expect(shuffled.bgTone).toBe("violet")
    expect(shuffled.seed).not.toBe("seed-1")

    // 8 Morandi tone swatches
    for (const tone of MORANDI_AVATAR_TONES) {
      expect(screen.getByTestId(`avatar-tone-${tone}`)).toBeTruthy()
    }
    fireEvent.click(screen.getByTestId("avatar-tone-teal"))
    expect(onChange).toHaveBeenLastCalledWith({
      kind: "notionists",
      seed: "seed-1",
      bgTone: "teal",
    })

    // Upload file through client.uploadAvatar
    const input = screen.getByTestId("avatar-upload-input") as HTMLInputElement
    const file = new File([new Uint8Array([1, 2, 3])], "face.webp", {
      type: "image/webp",
    })
    fireEvent.change(input, { target: { files: [file] } })

    await waitFor(() => {
      expect(client.uploadAvatar).toHaveBeenCalledWith(file)
      expect(onChange).toHaveBeenLastCalledWith({
        kind: "uploaded",
        avatarId: uploadedId,
        mimeType: "image/webp",
        bgTone: "violet",
      })
    })
  })

  it("keeps zh-CN and en dictionaries strictly aligned on all keys", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zhCN).sort())
  })
})

describe("Task 6: Project-First sidebar, modals, Role Library, and ProjectTeamPanel", () => {
  function seedProjectGraph(
    stores: ReturnType<typeof createWorkbenchStores>,
    opts: { extraWorkspaces?: number } = {},
  ) {
    stores.applyEnvelope(
      envelope("workspace.created", {
        workspace: {
          id: "ws_1",
          name: "alpha",
          rootPath: "/tmp/alpha",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_template.created", {
        agentTemplate: {
          id: "tpl_arch",
          name: "Architect",
          providerId: "claude-code",
          description: "System architect",
          systemPrompt: "Think before coding.",
          permissionPolicy: "ask",
          hostToolsPolicy: "agent",
          createdAt: NOW,
          updatedAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_template.created", {
        agentTemplate: {
          id: "tpl_rev",
          name: "Reviewer",
          providerId: "codex",
          description: "Read-only reviewer",
          systemPrompt: "Review carefully.",
          permissionPolicy: "readonly",
          hostToolsPolicy: "agent",
          createdAt: NOW,
          updatedAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_lead",
          workspaceId: "ws_1",
          templateId: "tpl_arch",
          name: "claude",
          providerId: "claude-code",
          systemPrompt: "Think before coding.",
          permissionPolicy: "ask",
          hostToolsPolicy: "agent",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_peer",
          workspaceId: "ws_1",
          name: "codex",
          providerId: "codex",
          permissionPolicy: "accept_edits",
          hostToolsPolicy: "agent",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_arch",
          workspaceId: "ws_1",
          templateId: "tpl_arch",
          name: "ghost",
          providerId: "opencode",
          permissionPolicy: "readonly",
          createdAt: NOW,
          archivedAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_main",
          workspaceId: "ws_1",
          kind: "channel",
          name: "main",
          leadAgentId: "ag_lead",
          memberAgentIds: ["ag_lead", "ag_peer", "ag_arch"],
          maxAutoHops: 5,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_legacy",
          workspaceId: "ws_1",
          kind: "channel",
          name: "design",
          leadAgentId: "ag_lead",
          memberAgentIds: ["ag_lead", "ag_peer"],
          maxAutoHops: 5,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_dm_lead",
          workspaceId: "ws_1",
          kind: "dm",
          name: "dm-claude",
          leadAgentId: "ag_lead",
          memberAgentIds: ["ag_lead"],
          maxAutoHops: 5,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_main",
          channelId: "ch_main",
          workspaceId: "ws_1",
          title: "Main",
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_task_1",
          channelId: "ch_main",
          workspaceId: "ws_1",
          title: "Fix sidebar",
          createdAt: "2026-12-24T00:01:00.000Z",
        },
      }),
    )

    const extra = opts.extraWorkspaces ?? 0
    for (let i = 2; i < 2 + extra; i += 1) {
      const wsId = `ws_${i}`
      const agId = `ag_ws_${i}`
      stores.applyEnvelope(
        envelope("workspace.created", {
          workspace: {
            id: wsId,
            name: `proj-${i}`,
            rootPath: `/tmp/proj-${i}`,
            createdAt: NOW,
          },
        }),
      )
      stores.applyEnvelope(
        envelope("agent_profile.added", {
          agentProfile: {
            id: agId,
            workspaceId: wsId,
            name: `bot-${i}`,
            providerId: "pi",
            permissionPolicy: "ask",
            createdAt: NOW,
          },
        }),
      )
      stores.applyEnvelope(
        envelope("channel.created", {
          channel: {
            id: `ch_main_${i}`,
            workspaceId: wsId,
            kind: "channel",
            name: "main",
            leadAgentId: agId,
            memberAgentIds: [agId],
            maxAutoHops: 5,
          },
        }),
      )
    }
  }

  it("runs sidebar actions from overflow menus and omits the old footer", async () => {
    const stores = createWorkbenchStores()
    seedProjectGraph(stores)
    const client = mockClient()
    renderApp(stores, client, <WorkbenchShell />)
    expect(screen.queryByTestId("daemon-chip")).toBeNull()
    expect(screen.queryByTestId("theme-toggle")).toBeNull()
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
    try {
      for (const [trigger, name, method, params] of [
        [
          "channel-more-ch_legacy",
          en.deleteConversation,
          "channel.delete",
          { channelId: "ch_legacy" },
        ],
        [
          "thread-more-th_task_1",
          en.deleteThread,
          "thread.delete",
          { threadId: "th_task_1" },
        ],
        [
          "project-more-ws_1",
          en.removeProject,
          "workspace.delete",
          { workspaceId: "ws_1" },
        ],
      ] as const) {
        const button = screen.getByTestId(trigger)
        fireEvent.click(button)
        fireEvent.click(screen.getByRole("menuitem", { name }))
        await waitFor(() =>
          expect(client.call).toHaveBeenCalledWith(method, params),
        )
      }
    } finally {
      confirm.mockRestore()
    }
  })
  it("switches sidebar actions at 256px and opens Quick Add outside the scroll area", () => {
    const stores = createWorkbenchStores()
    seedProjectGraph(stores)
    renderApp(stores, mockClient(), <WorkbenchShell />)
    const handle = screen.getByTestId("sidebar-resize-handle")
    const sidebar = screen.getByTestId("sidebar")
    function resize(clientX: number) {
      fireEvent.mouseDown(handle, {
        clientX: Number(handle.getAttribute("aria-valuenow")),
      })
      fireEvent.mouseMove(window, { clientX })
      fireEvent.mouseUp(window)
    }
    try {
      resize(180)
      expect(handle.getAttribute("aria-valuenow")).toBe("224")
      expect(sidebar.dataset.compact).toBe("true")
      resize(255)
      expect(sidebar.dataset.compact).toBe("true")
      fireEvent.click(screen.getByTestId("channel-compact-menu-ch_main"))
      const menu = within(screen.getByRole("menu"))
      expect(menu.getByText("claude")).toBeTruthy()
      expect(menu.getByText("codex")).toBeTruthy()
      fireEvent.click(menu.getByText(/Add agent/))
      expect(
        sidebar.contains(screen.getByTestId("quick-add-agent-popover")),
      ).toBe(false)
      fireEvent.keyDown(document, { key: "Escape" })
      resize(256)
      expect(sidebar.dataset.compact).toBe("false")
      expect(
        within(screen.getByTestId("nav-channel-ch_main")).getAllByTestId(
          "agent-avatar",
        ),
      ).toHaveLength(2)
      fireEvent.click(screen.getByTestId("channel-more-ch_main"))
      fireEvent.click(screen.getByRole("menuitem", { name: /Add agent/ }))
      expect(screen.getByTestId("quick-add-agent-popover")).toBeTruthy()
    } finally {
      fireEvent.doubleClick(handle)
    }
  })

  it("adds a project agent from the DM header and follows the upgraded channel", async () => {
    const stores = createWorkbenchStores()
    seedProjectGraph(stores)
    const nav = new NavService(stores)
    const channelId = "ch_dm_lead"
    const threadId = "th_dm_lead"
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: threadId,
          channelId,
          workspaceId: "ws_1",
          title: "DM",
          createdAt: NOW,
        },
      }),
    )
    nav.setRoute({ kind: "dm", channelId, threadId })
    const client = mockClient()
    const upgraded = {
      ...stores.channel.getSnapshot().find((c) => c.id === channelId),
      kind: "channel",
      memberAgentIds: ["ag_lead", "ag_peer"],
    }
    client.call.mockImplementation(async (method: string) =>
      method === "channel.addMember" ? upgraded : {},
    )
    render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )
    const stack = within(screen.getByTestId("conversation-team-stack"))
    expect(stack.getAllByTestId("agent-avatar")).toHaveLength(1)
    fireEvent.click(stack.getByTestId("channel-add-agent-button"))
    const picker = within(screen.getByTestId("quick-add-agent-popover"))
    fireEvent.click(picker.getByText("codex"))
    expect(client.call).toHaveBeenCalledWith("channel.addMember", {
      channelId,
      agentId: "ag_peer",
    })
    await waitFor(() =>
      expect(nav.route.getSnapshot()).toMatchObject({
        kind: "channel",
        channelId,
      }),
    )
    expect(screen.queryByTestId("quick-add-agent-popover")).toBeNull()
    expect(
      within(screen.getByTestId("conversation-team-stack")).getAllByTestId(
        "agent-avatar",
      ),
    ).toHaveLength(2)
  })

  it("renders collapsible Projects tree with peer conversations and toggles Settings mode", () => {
    const stores = createWorkbenchStores()
    seedProjectGraph(stores)
    const client = mockClient()
    renderApp(stores, client, <WorkbenchShell />)

    expect(screen.getByTestId("nav-tasks")).toBeTruthy()
    expect(screen.queryByTestId("nav-agents")).toBeNull()
    expect(screen.queryByRole("tab", { name: "简体中文" })).toBeNull()
    // Expanded by default (workspaces.length <= 3)
    const mainRow = screen.getByTestId("nav-channel-ch_main")
    expect(mainRow.textContent).toContain("main")
    expect(screen.getByTestId("nav-thread-th_task_1").textContent).toContain(
      "Fix sidebar",
    )
    expect(screen.getByTestId("nav-channel-ch_legacy").textContent).toContain(
      "design",
    )
    expect(screen.getByTestId("nav-channel-ch_dm_lead").textContent).toContain(
      "claude",
    )
    expect(screen.queryByTestId("nav-agent-ag_peer")).toBeNull()

    // Collapse & expand project tree
    fireEvent.click(screen.getByTestId("project-toggle-ws_1"))
    expect(screen.queryByTestId("nav-channel-ch_main")).toBeNull()
    fireEvent.click(screen.getByTestId("project-toggle-ws_1"))
    expect(screen.getByTestId("nav-channel-ch_main")).toBeTruthy()

    // Toggle into < Settings mode and back (5 grouped entries per spec §6.1)
    fireEvent.click(screen.getByTestId("sidebar-settings-button"))
    expect(
      screen.getByTestId("sidebar-settings-button").getAttribute("data-active"),
    ).toBe("true")
    expect(screen.getByTestId("sidebar-back-button")).toBeTruthy()
    expect(screen.getByTestId("nav-settings-preferences")).toBeTruthy()
    expect(screen.getByTestId("nav-settings-workspaces")).toBeTruthy()
    expect(screen.getByTestId("nav-settings-permissions")).toBeTruthy()
    expect(screen.getByTestId("nav-settings-plugins")).toBeTruthy()
    expect(screen.queryByTestId("nav-settings-mcp")).toBeNull()
    expect(screen.getByTestId("nav-settings-daemon")).toBeTruthy()
    fireEvent.click(screen.getByRole("tab", { name: "简体中文" }))
    expect(screen.getByTestId("nav-settings-preferences").textContent).toBe(
      "外观与排版",
    )
    fireEvent.click(screen.getByRole("tab", { name: "English" }))
    fireEvent.click(screen.getByTestId("sidebar-back-button"))
    expect(
      screen.getByTestId("sidebar-settings-button").getAttribute("data-active"),
    ).toBe("false")
    expect(screen.getByTestId("nav-channel-ch_main")).toBeTruthy()
    expect(screen.queryByTestId("nav-agents")).toBeNull()
  })

  it("defaults only the active project expanded when workspaces.length > 3", () => {
    const stores = createWorkbenchStores()
    seedProjectGraph(stores, { extraWorkspaces: 3 })
    const client = mockClient()
    renderApp(stores, client, <WorkbenchShell />)

    expect(screen.getByTestId("nav-channel-ch_main")).toBeTruthy()
    expect(screen.queryByTestId("nav-channel-ch_main_2")).toBeNull()
    expect(screen.queryByTestId("nav-channel-ch_main_3")).toBeNull()
    expect(screen.queryByTestId("nav-channel-ch_main_4")).toBeNull()
    fireEvent.click(screen.getByTestId("project-toggle-ws_2"))
    expect(screen.getByTestId("nav-channel-ch_main_2")).toBeTruthy()
  })

  it("guards IME Enter and Escape in CreateProjectModal and opens a draft after creating only the workspace", async () => {
    const stores = createWorkbenchStores()
    seedProjectGraph(stores)
    const onClose = vi.fn()
    const client = mockClient()
    client.call.mockImplementation(async (method: string, params: unknown) => {
      if (method === "workspace.create") {
        const p = params as { name: string; rootPath: string }
        return {
          id: "ws_new",
          name: p.name,
          rootPath: p.rootPath,
          createdAt: NOW,
        }
      }
      return {}
    })

    const nav = new NavService(stores)
    render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <CreateProjectModal onClose={onClose} />
      </AppProvider>,
    )
    const nameInput = screen.getByTestId("create-project-name")
    const pathInput = screen.getByTestId("create-project-path")
    fireEvent.change(nameInput, { target: { value: "新项目" } })
    fireEvent.change(pathInput, { target: { value: "/tmp/new-proj" } })

    // IME-confirm Enter and IME Escape must NOT submit or close.
    fireEvent.keyDown(nameInput, {
      key: "Enter",
      keyCode: 229,
      isComposing: true,
    })
    fireEvent.keyDown(window, {
      key: "Escape",
      keyCode: 229,
      isComposing: true,
    })
    expect(client.call).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.submit(screen.getByTestId("create-project-modal"))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("workspace.create", {
        name: "新项目",
        rootPath: "/tmp/new-proj",
      })
      expect(onClose).toHaveBeenCalledTimes(1)
    })
    expect(client.call).toHaveBeenCalledTimes(1)
    expect(nav.route.getSnapshot()).toEqual({
      kind: "start",
      workspaceId: "ws_new",
    })
  })

  it.each(["nav-new-conversation", "add-thread-ws_1"])(
    "leaves no rows after abandoning a draft from %s",
    (button) => {
      const stores = createWorkbenchStores()
      seedProjectGraph(stores)
      const snapshot = () => [
        stores.agent.getSnapshot(),
        stores.channel.getSnapshot(),
        stores.thread.getSnapshot(),
      ]
      const before = snapshot()
      const client = mockClient()
      renderApp(stores, client, <WorkbenchShell />)
      fireEvent.click(screen.getByTestId(button))
      expect(
        screen.getByTestId("start-project-switcher").textContent,
      ).toContain("alpha")
      expect(
        screen.getByTestId("nav-new-conversation").getAttribute("data-active"),
      ).toBe("true")
      fireEvent.click(screen.getByTestId("nav-tasks"))
      expect(screen.queryByTestId("start-project-switcher")).toBeNull()
      expect(snapshot()).toEqual(before)
      expect(
        client.call.mock.calls
          .map(([method]) => method)
          .filter((method) =>
            ["agent.create", "channel.create", "thread.create"].includes(
              method,
            ),
          ),
      ).toEqual([])
    },
  )

  function draftClient(failOnce = false) {
    const client = mockClient()
    client.call.mockImplementation(async (method: string, params: object) => {
      if (method === "acp.probePresets")
        return [{ id: "codex", available: true }]
      if (method === "channel.create" && failOnce) {
        failOnce = false
        throw new Error("channel unavailable")
      }
      if (method === "worktree.create") throw new Error("not a git repository")
      return { ...params, id: method.split(".")[0], createdAt: NOW }
    })
    client.uploadAttachment.mockResolvedValue({ id: "artifact" })
    return client
  }

  it.each([false, true])(
    "materializes a DM and staged file on send (retry %s)",
    async (retry) => {
      const stores = createWorkbenchStores()
      stores.applyEnvelope(
        envelope("workspace.created", {
          workspace: {
            id: "ws_1",
            name: "alpha",
            rootPath: "/tmp/alpha",
            createdAt: NOW,
          },
        }),
      )
      const client = draftClient(retry)
      renderApp(
        stores,
        client,
        <>
          <WorkbenchShell />
          <DraftRoute />
        </>,
      )
      await waitFor(() =>
        expect(screen.getByTestId("start-agent-picker").textContent).toContain(
          "codex",
        ),
      )
      const body = "Inspect logs\nFocus on failures"
      const input = screen.getByTestId("composer-input") as HTMLTextAreaElement
      fireEvent.change(input, { target: { value: body } })
      const file = new File(["log"], "trace.txt", { type: "text/plain" })
      fireEvent.drop(screen.getByTestId("composer-dropzone"), {
        dataTransfer: { files: [file] },
      })
      expect(client.uploadAttachment).not.toHaveBeenCalled()
      fireEvent.click(screen.getByTestId("composer-send"))
      if (retry) {
        expect(
          (await screen.findByTestId("composer-error")).textContent,
        ).toContain("channel unavailable")
        expect(input.value).toBe(body)
        expect(client.uploadAttachment).not.toHaveBeenCalled()
        fireEvent.click(screen.getByTestId("composer-send"))
      }
      await waitFor(() =>
        expect(screen.getByTestId("draft-route").textContent).toBe(
          JSON.stringify({
            kind: "dm",
            channelId: "channel",
            threadId: "thread",
          }),
        ),
      )
      const methods = client.call.mock.calls.map(([method]) => method)
      expect(methods.filter((m) => m === "agent.create")).toHaveLength(1)
      expect(client.call).toHaveBeenCalledWith(
        "agent.create",
        expect.objectContaining({ providerId: "codex", workspaceId: "ws_1" }),
      )
      expect(client.call).toHaveBeenCalledWith(
        "channel.create",
        expect.objectContaining({
          kind: "dm",
          leadAgentId: "agent",
          memberAgentIds: ["agent"],
          name: "Inspect logs",
        }),
      )
      expect(client.call).toHaveBeenCalledWith("thread.create", {
        channelId: "channel",
        workspaceId: "ws_1",
        title: "Inspect logs",
      })
      expect(client.uploadAttachment).toHaveBeenCalledTimes(1)
      expect(client.uploadAttachment).toHaveBeenCalledWith(
        file,
        expect.objectContaining({ threadId: "thread" }),
      )
      const upload = client.uploadAttachment.mock.invocationCallOrder[0]
      expect(upload).toBeGreaterThan(
        client.call.mock.invocationCallOrder[methods.indexOf("thread.create")],
      )
      expect(upload).toBeLessThan(
        client.call.mock.invocationCallOrder[
          methods.indexOf("channels.postHumanMessage")
        ],
      )
      expect(client.call).toHaveBeenCalledWith(
        "channels.postHumanMessage",
        expect.objectContaining({
          threadId: "thread",
          body,
          attachmentArtifactIds: ["artifact"],
        }),
      )
    },
  )

  it("navigates into the newly created conversation immediately without waiting for the ACP turn to finish", async () => {
    const stores = createWorkbenchStores()
    seedProjectGraph(stores)
    const client = mockClient()
    let posted = false
    client.call.mockImplementation((method: string, params: unknown) => {
      if (method === "acp.probePresets") {
        return Promise.resolve([{ id: "claude-code", available: true }])
      }
      if (method === "channels.postHumanMessage") {
        posted = true
        return new Promise(() => {})
      }
      return Promise.resolve({
        ...(params as Record<string, unknown>),
        id: method.split(".")[0],
        createdAt: NOW,
      })
    })

    renderApp(
      stores,
      client,
      <>
        <WorkbenchShell />
        <DraftRoute />
      </>,
    )
    fireEvent.click(screen.getByTestId("nav-new-conversation"))
    fireEvent.change(screen.getByTestId("composer-input"), {
      target: { value: "Run long analysis" },
    })
    fireEvent.click(screen.getByTestId("composer-send"))

    await waitFor(() =>
      expect(screen.getByTestId("draft-route").textContent).toBe(
        JSON.stringify({
          kind: "dm",
          channelId: "channel",
          threadId: "thread",
        }),
      ),
    )
    expect(posted).toBe(true)
  })

  it("adds a second teammate and posts despite non-Git worktree failure", async () => {
    const stores = createWorkbenchStores()
    seedProjectGraph(stores)
    const client = draftClient()
    renderApp(
      stores,
      client,
      <StartPageView workspaceId="ws_1" onOpenCreateProject={vi.fn()} />,
    )
    fireEvent.click(screen.getByTestId("start-agent-picker"))
    fireEvent.click(screen.getByLabelText(`${en.startPageAddTeammate} codex`))
    fireEvent.click(screen.getByTestId("start-worktree-toggle"))
    fireEvent.change(screen.getByTestId("composer-input"), {
      target: { value: "Review" },
    })
    fireEvent.click(screen.getByTestId("composer-send"))
    await waitFor(() =>
      expect(client.call).toHaveBeenCalledWith(
        "channels.postHumanMessage",
        expect.objectContaining({ threadId: "thread", body: "Review" }),
      ),
    )
    expect(client.call).toHaveBeenCalledWith(
      "channel.create",
      expect.objectContaining({
        kind: "channel",
        leadAgentId: "ag_lead",
        memberAgentIds: ["ag_lead", "ag_peer"],
      }),
    )
    expect(client.call).toHaveBeenCalledWith(
      "worktree.create",
      expect.objectContaining({ threadId: "thread" }),
    )
  })
  it("sets the default CLI from Settings and persists it", async ({
    onTestFinished,
  }) => {
    localStorage.removeItem(PREFERENCES_STORAGE_KEY)
    onTestFinished(() => localStorage.removeItem(PREFERENCES_STORAGE_KEY))
    const stores = createWorkbenchStores()
    seedProjectGraph(stores)
    const client = mockClient()
    client.call.mockImplementation(async (method: string) =>
      method === "acp.listAgentsConfig"
        ? ["claude-code", "codex"].map((id) => ({
            id,
            label: id,
            enabled: true,
            available: true,
            channel: "binary",
            hostToolsPolicy: "auto",
          }))
        : method === "acp.readNativeConfig"
          ? { path: "", exists: false, content: "", format: "toml" }
          : [],
    )
    renderApp(stores, client, <WorkbenchShell />)
    fireEvent.click(screen.getByTestId("sidebar-settings-button"))
    fireEvent.click(screen.getByTestId("nav-settings-acp-agents"))
    fireEvent.click(await screen.findByTestId("acp-agent-item-codex"))
    expect(screen.queryByTestId("default-agent-badge-codex")).toBeNull()
    fireEvent.click(screen.getByTestId("set-default-agent-codex"))
    expect(readPreferences().defaultAgentPresetId).toBe("codex")
    expect(
      screen.getAllByTestId("default-agent-badge-codex").length,
    ).toBeGreaterThan(0)
  })

  it("creates, edits and deletes a global role and intercepts IME Enter", async () => {
    const stores = createWorkbenchStores()
    seedProjectGraph(stores)
    const client = mockClient()
    client.call.mockImplementation(async (method: string, params: unknown) => {
      if (
        method === "agentTemplate.create" ||
        method === "agentTemplate.update"
      ) {
        return {
          ...(params as object),
          id: "tpl_new",
          createdAt: NOW,
          updatedAt: NOW,
        }
      }
      return []
    })
    const onKeyDown = vi.fn()
    renderApp(stores, client, <WorkbenchShell />)
    document.addEventListener("keydown", onKeyDown)
    fireEvent.click(screen.getByTestId("sidebar-settings-button"))
    fireEvent.click(screen.getByTestId("nav-settings-roles"))
    fireEvent.click(screen.getByTestId("settings-roles-create"))
    const name = screen.getByTestId("settings-role-name-input")
    fireEvent.change(name, { target: { value: "架构师" } })
    fireEvent.keyDown(name, { key: "Enter", isComposing: true })
    fireEvent.keyDown(screen.getByTestId("settings-role-prompt-input"), {
      key: "Enter",
      keyCode: 229,
    })
    document.removeEventListener("keydown", onKeyDown)
    expect(onKeyDown).not.toHaveBeenCalled()
    expect(client.call).not.toHaveBeenCalledWith(
      "agentTemplate.create",
      expect.anything(),
    )
    fireEvent.click(screen.getByTestId("settings-role-save"))
    const card = await screen.findByTestId("settings-role-card-tpl_new")
    expect(card.textContent).toContain("架构师")
    expect(client.call).toHaveBeenCalledWith(
      "agentTemplate.create",
      expect.objectContaining({ name: "架构师" }),
    )
    fireEvent.click(card)
    fireEvent.change(screen.getByTestId("settings-role-name-input"), {
      target: { value: "Designer" },
    })
    fireEvent.click(screen.getByTestId("settings-role-save"))
    await waitFor(() => expect(card.textContent).toContain("Designer"))
    expect(client.call).toHaveBeenCalledWith(
      "agentTemplate.update",
      expect.objectContaining({ id: "tpl_new", name: "Designer" }),
    )
    fireEvent.click(screen.getByTestId("settings-role-delete-tpl_new"))
    fireEvent.click(screen.getByText(en.confirmRemove))
    await waitFor(() =>
      expect(screen.queryByTestId("settings-role-card-tpl_new")).toBeNull(),
    )
    expect(client.call).toHaveBeenCalledWith("agentTemplate.delete", {
      id: "tpl_new",
    })
  })

  it("supports pull, edit, save-as-template, reset, and lead archive guard in ProjectTeamPanel", async () => {
    const stores = createWorkbenchStores()
    seedProjectGraph(stores)
    const client = mockClient()
    client.call.mockImplementation(async (method: string, params: unknown) => {
      if (method === "agent.create") {
        const p = params as { workspaceId: string; templateId?: string }
        return {
          id: "ag_pulled",
          workspaceId: p.workspaceId,
          templateId: p.templateId,
          name: "Reviewer",
          providerId: "codex",
          permissionPolicy: "readonly",
          createdAt: NOW,
        }
      }
      if (method === "channel.addMember") {
        const ch = stores.channel
          .getSnapshot()
          .find((c) => c.id === (params as { channelId: string }).channelId)
        return {
          ...ch,
          memberAgentIds: [
            ...(ch?.memberAgentIds ?? []),
            (params as { agentId: string }).agentId,
          ],
        }
      }
      if (method === "agent.update") {
        const p = params as { agentId: string } & Record<string, unknown>
        const existing = stores.agent
          .getSnapshot()
          .find((a) => a.id === p.agentId)
        const { agentId: _agentId, ...patch } = p
        return { ...existing, ...patch, updatedAt: NOW }
      }
      if (method === "agentTemplate.create") {
        return {
          id: "tpl_saved",
          ...(params as Record<string, unknown>),
          createdAt: NOW,
          updatedAt: NOW,
        }
      }
      if (method === "agent.archive") {
        const p = params as { agentId: string }
        const existing = stores.agent
          .getSnapshot()
          .find((a) => a.id === p.agentId)
        return { ...existing, archivedAt: NOW }
      }
      return {}
    })

    renderApp(
      stores,
      client,
      <ProjectTeamPanel channelId="ch_main" workspaceId="ws_1" />,
    )

    // Archived agent hidden
    expect(screen.queryByTestId("team-member-ag_arch")).toBeNull()
    expect(screen.getByTestId("team-member-ag_lead").textContent).toContain(
      "From template",
    )
    expect(screen.getByTestId("team-member-ag_peer").textContent).toContain(
      "Project custom",
    )

    // Pull from global library
    fireEvent.click(screen.getByTestId("team-pull-template"))
    fireEvent.click(screen.getByTestId("team-pull-tpl_rev"))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("agent.create", {
        workspaceId: "ws_1",
        templateId: "tpl_rev",
      })
      expect(client.call).toHaveBeenCalledWith("channel.addMember", {
        channelId: "ch_main",
        agentId: "ag_pulled",
      })
    })

    // Edit project prompt, save via agent.update (agentId param), save as template, reset from template
    fireEvent.click(screen.getByTestId("team-member-ag_lead"))
    const promptArea = screen.getByTestId("team-prompt-ag_lead")
    fireEvent.change(promptArea, { target: { value: "Custom project prompt" } })
    fireEvent.click(screen.getByTestId("team-save-ag_lead"))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith(
        "agent.update",
        expect.objectContaining({
          agentId: "ag_lead",
          systemPrompt: "Custom project prompt",
        }),
      )
    })

    fireEvent.click(screen.getByTestId("team-member-more-ag_lead"))
    fireEvent.click(screen.getByRole("menuitem", { name: en.saveAsTemplate }))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith(
        "agentTemplate.create",
        expect.objectContaining({
          name: "claude",
          providerId: "claude-code",
          systemPrompt: "Custom project prompt",
        }),
      )
    })

    fireEvent.click(screen.getByTestId("team-member-more-ag_lead"))
    fireEvent.click(
      screen.getByRole("menuitem", { name: en.resetFromTemplate }),
    )
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith(
        "agent.update",
        expect.objectContaining({
          agentId: "ag_lead",
          name: "Architect",
          systemPrompt: "Think before coding.",
        }),
      )
    })

    // Active Leads cannot be archived.
    fireEvent.click(screen.getByTestId("team-member-more-ag_lead"))
    expect(
      screen
        .getByRole("menuitem", { name: en.archiveMember })
        .hasAttribute("disabled"),
    ).toBe(true)
    fireEvent.click(screen.getByTestId("team-member-more-ag_lead"))

    expect(client.call).not.toHaveBeenCalledWith(
      "agent.archive",
      expect.anything(),
    )

    // Non-Lead archive succeeds
    fireEvent.click(screen.getByTestId("team-member-ag_peer"))
    fireEvent.click(screen.getByTestId("team-member-more-ag_peer"))
    fireEvent.click(screen.getByRole("menuitem", { name: en.archiveMember }))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("agent.archive", {
        agentId: "ag_peer",
      })
    })
  })

  it("filters archived agents out of the ChatComposer mention menu", () => {
    const stores = createWorkbenchStores()
    seedProjectGraph(stores)
    const client = mockClient()
    renderApp(
      stores,
      client,
      <ChatComposer
        leadAgentId="ag_lead"
        memberAgentIds={["ag_lead", "ag_peer", "ag_arch"]}
        threadId="th_main"
        workspaceId="ws_1"
      />,
    )
    expect(screen.queryByText("ghost")).toBeNull()
    const textarea = screen.getByTestId("composer-input")
    fireEvent.change(textarea, { target: { value: "@" } })
    expect(screen.getByTestId("mention-menu").textContent).not.toContain(
      "ghost",
    )
    expect(screen.getByTestId("mention-menu").textContent).toContain("codex")
  })

  it("navigates the main conversation to root thread th_main instead of newer task thread th_task_1", () => {
    const stores = createWorkbenchStores()
    seedProjectGraph(stores)
    const kernel = createClientKernel(stores)
    const client = mockClient()
    render(
      <AppProvider
        client={client}
        nav={kernel.nav}
        shellLayout={kernel.shellLayout}
        stores={stores}
        ui={kernel.ui}
      >
        <WorkbenchShell />
      </AppProvider>,
    )

    fireEvent.click(screen.getByTestId("nav-thread-th_task_1"))
    expect(kernel.nav.route.getSnapshot()).toEqual({
      kind: "channel",
      channelId: "ch_main",
      threadId: "th_task_1",
    })
    fireEvent.click(screen.getByTestId("nav-channel-ch_main"))
    expect(kernel.nav.route.getSnapshot()).toEqual({
      kind: "channel",
      channelId: "ch_main",
      threadId: "th_main",
    })
  })

  it("serializes empty strings when clearing description and systemPrompt on update and reset", async () => {
    const stores = createWorkbenchStores()
    seedProjectGraph(stores)
    // Add a bare template without description/systemPrompt to verify reset clears them.
    stores.applyEnvelope(
      envelope("agent_template.created", {
        agentTemplate: {
          id: "tpl_bare",
          name: "Minimal",
          providerId: "pi",
          permissionPolicy: "ask",
          createdAt: NOW,
          updatedAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_bare",
          workspaceId: "ws_1",
          templateId: "tpl_bare",
          name: "minimal",
          providerId: "pi",
          description: "old desc",
          systemPrompt: "old prompt",
          permissionPolicy: "ask",
          createdAt: NOW,
        },
      }),
    )
    const client = mockClient()
    client.call.mockImplementation(async (method: string, params: unknown) => {
      if (method === "agentTemplate.update") {
        const p = params as Record<string, unknown>
        return {
          ...stores.agentTemplate.getSnapshot().find((tpl) => tpl.id === p.id),
          ...p,
          updatedAt: NOW,
        }
      }
      if (method === "agent.update") {
        const p = params as { agentId: string } & Record<string, unknown>
        const existing = stores.agent
          .getSnapshot()
          .find((a) => a.id === p.agentId)
        const { agentId: _agentId, ...patch } = p
        return { ...existing, ...patch, updatedAt: NOW }
      }
      return {}
    })

    const roster = renderApp(stores, client, <SettingsRolesView />)
    fireEvent.click(screen.getByTestId("settings-role-card-tpl_arch"))
    fireEvent.change(screen.getByTestId("settings-role-description-input"), {
      target: { value: "   " },
    })
    fireEvent.change(screen.getByTestId("settings-role-prompt-input"), {
      target: { value: "" },
    })
    fireEvent.click(screen.getByTestId("settings-role-save"))
    await waitFor(() => {
      const call = client.call.mock.calls.find(
        ([method]) => method === "agentTemplate.update",
      )
      expect(call).toBeDefined()
      const payload = call?.[1] as Record<string, unknown>
      expect("description" in payload).toBe(true)
      expect(payload.description).toBe("")
      expect("systemPrompt" in payload).toBe(true)
      expect(payload.systemPrompt).toBe("")
    })
    roster.unmount()

    renderApp(
      stores,
      client,
      <ProjectTeamPanel channelId="ch_main" workspaceId="ws_1" />,
    )
    fireEvent.click(screen.getByTestId("team-member-ag_bare"))
    fireEvent.change(screen.getByTestId("team-prompt-ag_bare"), {
      target: { value: "" },
    })
    fireEvent.click(screen.getByTestId("team-save-ag_bare"))
    await waitFor(() => {
      const calls = client.call.mock.calls.filter(
        ([method]) => method === "agent.update",
      )
      const payload = calls[0]?.[1] as Record<string, unknown>
      expect("systemPrompt" in payload).toBe(true)
      expect(payload.systemPrompt).toBe("")
    })

    fireEvent.click(screen.getByTestId("team-member-more-ag_bare"))
    fireEvent.click(
      screen.getByRole("menuitem", { name: en.resetFromTemplate }),
    )
    await waitFor(() => {
      const calls = client.call.mock.calls.filter(
        ([method]) => method === "agent.update",
      )
      const payload = calls[1]?.[1] as Record<string, unknown>
      expect("description" in payload).toBe(true)
      expect(payload.description).toBe("")
      expect("systemPrompt" in payload).toBe(true)
      expect(payload.systemPrompt).toBe("")
    })
  })

  it("resets ProjectTeamPanel local state when switching inspector workspace", () => {
    const stores = createWorkbenchStores()
    seedProjectGraph(stores, { extraWorkspaces: 1 })
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_main_2",
          channelId: "ch_main_2",
          workspaceId: "ws_2",
          title: "Main",
          createdAt: NOW,
        },
      }),
    )
    const kernel = createClientKernel(stores)
    const client = mockClient()
    render(
      <AppProvider
        client={client}
        nav={kernel.nav}
        shellLayout={kernel.shellLayout}
        stores={stores}
        ui={kernel.ui}
      >
        <WorkbenchShell />
      </AppProvider>,
    )

    fireEvent.click(screen.getByTestId("nav-channel-ch_main"))
    fireEvent.click(screen.getByTestId("inspector-toggle-button"))
    fireEvent.click(screen.getByRole("tab", { name: "Team" }))
    fireEvent.click(screen.getByTestId("team-member-ag_lead"))
    fireEvent.click(screen.getByTestId("team-member-more-ag_lead"))
    expect(
      screen
        .getByRole("menuitem", { name: en.archiveMember })
        .hasAttribute("disabled"),
    ).toBe(true)
    fireEvent.click(screen.getByTestId("team-member-more-ag_lead"))

    expect(screen.getByTestId("team-member-editor-ag_lead")).toBeTruthy()

    // Switch to workspace 2 and open its Team panel via thread-more-menu: stale error/editor must clear.
    fireEvent.click(screen.getByTestId("nav-channel-ch_main_2"))
    fireEvent.click(screen.getByTestId("thread-more-menu"))
    fireEvent.click(screen.getByRole("menuitem", { name: en.team }))
    expect(screen.queryByTestId("team-error")).toBeNull()
    expect(screen.queryByTestId("team-member-editor-ag_lead")).toBeNull()
    expect(screen.getByTestId("team-member-ag_ws_2")).toBeTruthy()
  })
})

describe("Task 7: ResizableInspector, ActivityDrawer, and upgraded TurnStream", () => {
  afterEach(() => {
    window.localStorage.clear()
  })
  it("summarizes gate resolutions and preserves hidden terminal tabs away from threads", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel", withWorktree: true })
    const uuid = "01234567-89ab-cdef-0123-456789abcdef"
    stores.applyEnvelope(
      envelope("message.appended", {
        message: {
          id: "msg_gate",
          threadId: "th_1",
          sequence: 3,
          authorType: "gate_resolution",
          authorLabel: "System",
          body: `Gate ${uuid} (permission) resolved: {"outcome":"approved"}`,
          hopCount: 0,
          createdAt: NOW,
        },
      }),
    )
    renderApp(stores, mockClient(), <WorkbenchShell />)
    fireEvent.click(screen.getByTestId("nav-channel-ch_1"))
    expect(screen.queryByTestId("gate-resolved-notice")).toBeNull()
    act(() =>
      stores.applyEnvelope(
        envelope("message.appended", {
          message: {
            id: "msg_question",
            threadId: "th_1",
            sequence: 4,
            authorType: "gate_resolution",
            authorLabel: "System",
            body: `Gate ${uuid} (question) resolved: {"outcome":"answered","answer":"private"}`,
            hopCount: 0,
            createdAt: NOW,
          },
        }),
      ),
    )
    expect(screen.getByTestId("gate-resolved-notice").textContent?.trim()).toBe(
      "Question resolved",
    )
    expect(document.body.textContent).not.toContain("private")
    expect(document.body.textContent).not.toContain(uuid)
    expect(document.body.textContent).not.toContain('"outcome"')
    fireEvent.click(screen.getByTestId("inspector-terminal-button"))
    const tab = screen.getByTestId("terminal-drawer")
    for (const route of ["nav-tasks", "sidebar-settings-button"]) {
      fireEvent.click(screen.getByTestId(route))
      expect(screen.getByTestId("terminal-drawer")).toBe(tab)
      expect(tab.closest(".hidden[inert]")).toBeTruthy()
    }
  })

  it("switches Diff/Activity/Team tabs, mounts plugin inspectorTab, clamps drag width [320, 760], and resizes BottomTerminalDrawer [160, 520]", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, {
      channelKind: "channel",
      withWorktree: true,
      withToolTrace: true,
    })
    const kernel = createClientKernel(stores)
    const mountedEl = vi.fn()
    kernel.ui.register("inspectorTab", {
      id: "metrics",
      title: "Metrics",
      mount(container) {
        mountedEl(container)
        const el = document.createElement("div")
        el.textContent = "Plugin metrics panel"
        container.appendChild(el)
        return () => el.remove()
      },
    })
    const client = mockClient()
    client.call.mockImplementation(async (method: string) => {
      if (method === "worktree.diff") {
        return "+hello\n-world\n"
      }
      return {}
    })

    render(
      <AppProvider
        client={client}
        nav={kernel.nav}
        shellLayout={kernel.shellLayout}
        stores={stores}
        ui={kernel.ui}
      >
        <WorkbenchShell />
      </AppProvider>,
    )

    fireEvent.click(screen.getByTestId("nav-channel-ch_1"))
    fireEvent.click(screen.getByTestId("inspector-toggle-button"))

    // Single unified close button and vertical icon rail; Terminal lives in bottom drawer.
    expect(screen.getAllByTestId("inspector-close")).toHaveLength(1)
    expect(screen.queryByRole("tab", { name: "Terminal" })).toBeNull()
    expect(screen.getByTestId("inspector-rail-diff")).toBeTruthy()
    expect(screen.getByTestId("inspector-rail-activity")).toBeTruthy()
    expect(screen.getByTestId("inspector-rail-team")).toBeTruthy()
    expect(screen.getByTestId("inspector-rail-plugin:metrics")).toBeTruthy()
    expect(screen.getByTestId("diff-drawer")).toBeTruthy()
    await waitFor(() => {
      expect(screen.getByTestId("diff-drawer").textContent).toContain("+hello")
    })

    // Switch across Activity, Team, and plugin inspectorTab via vertical icon rail.
    fireEvent.click(screen.getByTestId("inspector-rail-activity"))
    expect(screen.getByTestId("activity-drawer")).toBeTruthy()
    expect(screen.getAllByTestId("inspector-close")).toHaveLength(1)

    fireEvent.click(screen.getByTestId("inspector-rail-team"))
    expect(screen.getByTestId("project-team-panel")).toBeTruthy()
    expect(screen.getAllByTestId("inspector-close")).toHaveLength(1)

    fireEvent.click(screen.getByTestId("inspector-rail-plugin:metrics"))
    expect(screen.getByTestId("inspector-plugin-panel-metrics")).toBeTruthy()
    expect(screen.getByText("Plugin metrics panel")).toBeTruthy()
    expect(mountedEl).toHaveBeenCalledTimes(1)

    // Drag left past max -> clamp to 760px and persist to localStorage.
    const handle = screen.getByTestId("inspector-resize-handle")
    const inspector = screen.getByTestId("resizable-inspector")
    fireEvent.mouseDown(handle, { clientX: 900 })
    fireEvent.mouseMove(window, { clientX: 200 })
    fireEvent.mouseUp(window)
    expect(inspector.getAttribute("data-width")).toBe(
      String(INSPECTOR_MAX_WIDTH),
    )
    expect(window.localStorage.getItem(INSPECTOR_WIDTH_STORAGE_KEY)).toBe(
      String(INSPECTOR_MAX_WIDTH),
    )

    // Drag right past min -> clamp to 320px and persist to localStorage.
    fireEvent.mouseDown(handle, { clientX: 500 })
    fireEvent.mouseMove(window, { clientX: 1200 })
    fireEvent.mouseUp(window)
    expect(inspector.getAttribute("data-width")).toBe(
      String(INSPECTOR_MIN_WIDTH),
    )
    expect(window.localStorage.getItem(INSPECTOR_WIDTH_STORAGE_KEY)).toBe(
      String(INSPECTOR_MIN_WIDTH),
    )

    // Keyboard resize widens by 16px and persists.
    fireEvent.keyDown(handle, { key: "ArrowLeft" })
    expect(inspector.getAttribute("data-width")).toBe(
      String(INSPECTOR_MIN_WIDTH + 16),
    )

    // Reselect-to-collapse: clicking active rail tab closes Inspector.
    fireEvent.click(screen.getByTestId("inspector-rail-plugin:metrics"))
    expect(screen.queryByTestId("resizable-inspector")).toBeNull()

    // BottomTerminalDrawer opens from inspector-terminal-button, clamps [160, 520], and persists.
    fireEvent.click(screen.getByTestId("inspector-terminal-button"))
    const bottomTerminal = screen.getByTestId("bottom-terminal-drawer")
    expect(bottomTerminal.getAttribute("data-open")).toBe("true")
    expect(screen.getAllByTestId("terminal-drawer")).toHaveLength(1)
    const termHandle = screen.getByTestId("bottom-terminal-resize-handle")

    fireEvent.mouseDown(termHandle, { clientY: 600 })
    fireEvent.mouseMove(window, { clientY: 50 })
    fireEvent.mouseUp(window)
    expect(bottomTerminal.getAttribute("data-height")).toBe(
      String(BOTTOM_TERMINAL_MAX_HEIGHT),
    )
    expect(
      window.localStorage.getItem(BOTTOM_TERMINAL_HEIGHT_STORAGE_KEY),
    ).toBe(String(BOTTOM_TERMINAL_MAX_HEIGHT))

    fireEvent.mouseDown(termHandle, { clientY: 200 })
    fireEvent.mouseMove(window, { clientY: 900 })
    fireEvent.mouseUp(window)
    expect(bottomTerminal.getAttribute("data-height")).toBe(
      String(BOTTOM_TERMINAL_MIN_HEIGHT),
    )
    expect(
      window.localStorage.getItem(BOTTOM_TERMINAL_HEIGHT_STORAGE_KEY),
    ).toBe(String(BOTTOM_TERMINAL_MIN_HEIGHT))

    fireEvent.keyDown(termHandle, { key: "ArrowUp" })
    expect(bottomTerminal.getAttribute("data-height")).toBe(
      String(BOTTOM_TERMINAL_MIN_HEIGHT + 16),
    )
    expect(
      window.localStorage.getItem(BOTTOM_TERMINAL_HEIGHT_STORAGE_KEY),
    ).toBe(String(BOTTOM_TERMINAL_MIN_HEIGHT + 16))

    // Multi-tab keep-alive: add 2nd tab, hide without unmounting, reopen, then close all tabs.
    fireEvent.click(screen.getByTestId("bottom-terminal-add-tab"))
    expect(screen.getAllByTestId("terminal-drawer")).toHaveLength(2)
    expect(screen.getAllByTestId(/^terminal-tab-close-/)).toHaveLength(2)

    fireEvent.click(screen.getByTestId("bottom-terminal-close"))
    expect(
      screen.getByTestId("bottom-terminal-drawer").getAttribute("data-open"),
    ).toBe("false")
    expect(screen.getAllByTestId("terminal-drawer")).toHaveLength(2)

    fireEvent.click(screen.getByTestId("inspector-terminal-button"))
    expect(
      screen.getByTestId("bottom-terminal-drawer").getAttribute("data-open"),
    ).toBe("true")
    expect(screen.getAllByTestId("terminal-drawer")).toHaveLength(2)

    for (const closeButton of screen.getAllByTestId(/^terminal-tab-close-/)) {
      fireEvent.click(closeButton)
    }
    expect(screen.queryByTestId("bottom-terminal-drawer")).toBeNull()
  })

  it("renders real turn_events in sequence order with duration ms and zero fake cost in ActivityDrawer", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    stores.turn.set(() => [
      {
        id: "turn_act",
        threadId: "th_1",
        memberSessionId: "ms_1",
        agentProfileId: "ag_1",
        triggerMessageId: "msg_1",
        triggerSequence: 1,
        status: "completed",
        handedOff: false,
        durationMs: 2450,
        createdAt: "2026-12-25T00:00:00.000Z",
        completedAt: "2026-12-25T00:00:02.450Z",
      },
    ])
    // Deliberately insert out of sequence order to prove sorting.
    stores.turnEvent.set(() => [
      {
        id: "ev_err",
        turnId: "turn_act",
        sequence: 4,
        kind: "error",
        payload: { message: "lint warning" },
        createdAt: "2026-12-25T00:00:02.450Z",
      },
      {
        id: "ev_think",
        turnId: "turn_act",
        sequence: 0,
        kind: "thinking",
        payload: { summary: "Inspecting layout" },
        createdAt: "2026-12-25T00:00:00.300Z",
      },
      {
        id: "ev_diff",
        turnId: "turn_act",
        sequence: 3,
        kind: "diff",
        payload: { path: "src/app.tsx" },
        createdAt: "2026-12-25T00:00:02.000Z",
      },
      {
        id: "ev_res",
        turnId: "turn_act",
        sequence: 2,
        kind: "tool_result",
        payload: { tool: "read_file", summary: "ok", durationMs: 420 },
        createdAt: "2026-12-25T00:00:01.200Z",
      },
      {
        id: "ev_call",
        turnId: "turn_act",
        sequence: 1,
        kind: "tool_call",
        payload: { tool: "read_file", summary: "src/app.tsx" },
        createdAt: "2026-12-25T00:00:00.780Z",
      },
    ])
    const client = mockClient()
    const onOpenDiff = vi.fn()
    renderApp(
      stores,
      client,
      <ActivityDrawer
        embedded
        onOpenDiff={onOpenDiff}
        threadId="th_1"
        title="Main"
      />,
    )

    const drawer = screen.getByTestId("activity-drawer")
    const items = [...drawer.querySelectorAll("[data-sequence]")].map((el) =>
      el.getAttribute("data-kind"),
    )
    expect(items).toEqual([
      "thinking",
      "tool_call",
      "tool_result",
      "diff",
      "error",
    ])
    expect(drawer.textContent).toContain("2.5s")
    expect(drawer.textContent).toContain("420ms")
    expect(drawer.textContent).not.toContain("$")
    expect(drawer.textContent?.toLowerCase()).not.toContain("cost")

    fireEvent.click(screen.getByText("src/app.tsx", { selector: "button" }))
    expect(onOpenDiff).toHaveBeenCalledTimes(1)
  })

  it("renders archived agent avatar/name in TurnStream while excluding it from ChatComposer", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_old",
          workspaceId: "ws_1",
          name: "legacy-bot",
          providerId: "opencode",
          permissionPolicy: "readonly",
          avatar: { kind: "notionists", seed: "legacy-seed", bgTone: "moss" },
          createdAt: NOW,
          archivedAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("message.appended", {
        message: {
          id: "msg_arch",
          threadId: "th_1",
          sequence: 3,
          authorType: "agent",
          authorLabel: "legacy-bot",
          agentProfileId: "ag_old",
          body: "historical reply mentioning @codex",
          hopCount: 0,
          createdAt: NOW,
        },
      }),
    )
    const client = mockClient()
    const stream = renderApp(
      stores,
      client,
      <TurnStream
        channelId="ch_1"
        gates={[]}
        leadAgentId="ag_1"
        threadId="th_1"
        workspaceId="ws_1"
        worktreePath="/tmp/demo/.heph/wt_1"
      />,
    )
    const msgRow = screen.getByTestId("agent-msg-msg_arch")
    expect(msgRow.textContent).toContain("legacy-bot")
    const avatars = [...msgRow.querySelectorAll('[data-testid="agent-avatar"]')]
    expect(avatars[0]?.getAttribute("data-size")).toBe("md")
    expect(avatars[0]?.getAttribute("data-avatar-tone")).toBe("moss")
    // Inline @codex chip renders AgentAvatar xs.
    expect(avatars[1]?.getAttribute("data-size")).toBe("xs")
    stream.unmount()

    renderApp(
      stores,
      client,
      <ChatComposer
        channelId="ch_1"
        leadAgentId="ag_1"
        memberAgentIds={["ag_1", "ag_2", "ag_old"]}
        threadId="th_1"
        workspaceId="ws_1"
      />,
    )
    expect(screen.queryByTestId("composer-member-ag_old")).toBeNull()
    expect(screen.queryByText("legacy-bot")).toBeNull()
    const input = screen.getByTestId("composer-input")
    fireEvent.change(input, { target: { value: "@" } })
    expect(screen.getByTestId("mention-menu").textContent).not.toContain(
      "legacy-bot",
    )
  })

  it("formats Ran N tools · Xs with real timestamps, keeps Stopped on cancelled turns, and opens Diff from artifact chips", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel", withWorktree: true })
    stores.turn.set(() => [
      {
        id: "turn_done",
        threadId: "th_1",
        memberSessionId: "ms_1",
        agentProfileId: "ag_1",
        triggerMessageId: "msg_1",
        triggerSequence: 1,
        status: "completed",
        handedOff: false,
        createdAt: "2026-12-25T00:00:00.000Z",
        completedAt: "2026-12-25T00:00:01.800Z",
      },
      {
        id: "turn_cancelled",
        threadId: "th_1",
        memberSessionId: "ms_2",
        agentProfileId: "ag_2",
        triggerMessageId: "msg_1",
        triggerSequence: 1,
        status: "cancelled",
        handedOff: false,
        createdAt: "2026-12-25T00:00:03.000Z",
      },
    ])
    stores.turnEvent.set(() => [
      {
        id: "t_c1",
        turnId: "turn_done",
        sequence: 0,
        kind: "tool_call",
        payload: { tool: "read_file", summary: "a.ts" },
        createdAt: "2026-12-25T00:00:00.200Z",
      },
      {
        id: "t_r1",
        turnId: "turn_done",
        sequence: 1,
        kind: "tool_result",
        payload: { tool: "read_file", summary: "ok" },
        createdAt: "2026-12-25T00:00:00.500Z",
      },
      {
        id: "t_c2",
        turnId: "turn_done",
        sequence: 2,
        kind: "tool_call",
        payload: { tool: "edit_file", summary: "b.ts" },
        createdAt: "2026-12-25T00:00:01.100Z",
      },
      {
        id: "t_d1",
        turnId: "turn_done",
        sequence: 3,
        kind: "diff",
        payload: { path: "src/b.ts" },
        createdAt: "2026-12-25T00:00:01.600Z",
      },
    ])
    stores.applyEnvelope(
      envelope("message.appended", {
        message: {
          id: "msg_post_cancel",
          threadId: "th_1",
          sequence: 3,
          authorType: "agent",
          authorLabel: "codex",
          agentProfileId: "ag_2",
          body: "later reply",
          hopCount: 0,
          createdAt: NOW,
        },
      }),
    )

    const client = mockClient()
    client.call.mockImplementation(async (method: string) =>
      method === "worktree.diff" ? "+const b = 2\n" : {},
    )
    renderApp(stores, client, <WorkbenchShell />)
    fireEvent.click(screen.getByTestId("nav-channel-ch_1"))

    const trace = screen.getByTestId("tool-trace-turn_done")
    expect(trace.textContent).toContain("✓")
    expect(trace.textContent).toContain("Ran 2 tools · 1.8s")

    // Cancelled turn must stay unclaimed and show Stopped (not fuzzy-claimed).
    expect(screen.getByTestId("turn-turn_cancelled").textContent).toContain(
      "Stopped",
    )

    // Clicking diff artifact chip opens ResizableInspector on Diff tab.
    fireEvent.click(screen.getByTestId("artifact-chip-diff-t_d1"))
    expect(screen.getByTestId("diff-drawer")).toBeTruthy()
    expect(screen.getByTestId("resizable-inspector")).toBeTruthy()
    await waitFor(() => {
      expect(screen.getByTestId("diff-drawer").textContent).toContain(
        "+const b = 2",
      )
    })
  })

  it("honors explicit threadId prop in DmView and wires context fields to Inspector", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "dm", withWorktree: true })
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_dm_older",
          channelId: "ch_1",
          workspaceId: "ws_1",
          title: "Older",
          createdAt: "2026-12-23T00:00:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("message.appended", {
        message: {
          id: "msg_older",
          threadId: "th_dm_older",
          sequence: 1,
          authorType: "human",
          authorLabel: "human",
          body: "older dm message",
          hopCount: 0,
          createdAt: "2026-12-23T00:00:01.000Z",
        },
      }),
    )
    const client = mockClient()
    const nav = new NavService(stores)
    nav.setRoute({
      kind: "dm",
      channelId: "ch_1",
      threadId: "th_dm_older",
    })
    render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <RightEdgeChrome onBackToApp={() => {}} />
        <DmView channelId="ch_1" threadId="th_dm_older" />
        <InspectorProbe />
        <BottomTerminalProbe />
      </AppProvider>,
    )
    expect(screen.getByText("older dm message")).toBeTruthy()
    fireEvent.click(screen.getByTestId("thread-more-menu"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Diff" }))
    expect(screen.getByTestId("inspector-probe").textContent).toContain(
      '"kind":"diff"',
    )
    expect(screen.getByTestId("inspector-probe").textContent).toContain(
      '"threadId":"th_dm_older"',
    )
    expect(screen.getByTestId("inspector-probe").textContent).toContain(
      '"channelId":"ch_1"',
    )
    expect(screen.getByTestId("inspector-probe").textContent).toContain(
      '"workspaceId":"ws_1"',
    )

    fireEvent.click(screen.getByTestId("inspector-terminal-button"))
    const bottomTerminalState = JSON.parse(
      screen.getByTestId("bottom-terminal-probe").textContent ?? "{}",
    ) as {
      open: boolean
      tabs: Array<{ threadId: string }>
      channelId?: string
      workspaceId?: string
    }
    expect(bottomTerminalState.open).toBe(true)
    expect(bottomTerminalState.tabs[0]?.threadId).toBe("th_dm_older")
    expect(bottomTerminalState.channelId).toBe("ch_1")
    expect(bottomTerminalState.workspaceId).toBe("ws_1")
  })
})

describe("Settings suite (Task 9)", () => {
  it("shows one localized Saved toast only for explicit settings changes", () => {
    const stores = createWorkbenchStores()
    seedStores(stores)
    renderApp(stores, mockClient(), <WorkbenchShell />)

    const tab = (name: string) =>
      fireEvent.click(screen.getByRole("tab", { name }))
    const saved = (title: string) => {
      const card = within(screen.getByTestId("toaster")).getByRole("status")
      expect(card.getAttribute("data-toast-id")).toBe("settings-saved")
      expect(card.getAttribute("data-tone")).toBe("done")
      expect(card.textContent).toBe(title)
      return card
    }
    const dismiss = () =>
      fireEvent.click(within(screen.getByTestId("toaster")).getByRole("button"))

    fireEvent.click(screen.getByTestId("sidebar-settings-button"))
    expect(screen.queryByTestId("toaster")).toBeNull()
    tab("English")
    expect(screen.queryByTestId("toaster")).toBeNull()
    tab("简体中文")
    saved("已保存")
    dismiss()
    tab(zhCN.themeDark)
    const card = saved("已保存")
    tab("English")
    expect(saved("Saved")).toBe(card)
    dismiss()

    fireEvent.click(screen.getByTestId("nav-settings-chat"))
    expect(screen.queryByTestId("toaster")).toBeNull()
    tab("24-hour")
    saved("Saved")
    dismiss()

    fireEvent.click(screen.getByTestId("nav-settings-notifications"))
    expect(screen.queryByTestId("toaster")).toBeNull()
    fireEvent.click(screen.getByRole("switch", { name: "Notification sound" }))
    saved("Saved")
  })

  it("syncs fixed theme mode, respects Light and refreshes after uninstall", async () => {
    const stores = createWorkbenchStores()
    const client = mockClient()
    const listThemes = vi.fn().mockResolvedValue({
      themes: [
        {
          pluginId: "sample",
          id: "night",
          label: "Night",
          appearance: "dark",
          tokens: { "--bg-canvas": "#123" },
        },
      ],
    })
    client.listThemes = listThemes
    renderApp(stores, client, <SettingsPreferencesView />)
    const selectNight = () =>
      pickSelectOption("color-theme", "theme:sample:night")
    await waitFor(() => expect(screen.queryByText("Discover")).toBeNull())
    selectNight()
    expect(window.localStorage.getItem("heph.theme")).toBe("dark")
    expect(document.getElementById("heph-plugin-theme")?.textContent).toContain(
      "#123",
    )
    fireEvent.click(screen.getByRole("tab", { name: "Light" }))
    expect(screen.getByText("Heph Default")).toBeTruthy()
    expect(document.getElementById("heph-plugin-theme")).toBeNull()
    selectNight()
    listThemes.mockResolvedValue({ themes: [] })
    act(() =>
      stores.applyEnvelope({
        type: "plugins.themesChanged",
      }),
    )
    await screen.findByText("Heph Default")
    expect(document.getElementById("heph-plugin-theme")).toBeNull()
  })

  it("SettingsPreferencesView toggles zh-CN/en and theme mode", () => {
    const stores = createWorkbenchStores()
    const client = mockClient()
    renderApp(stores, client, <SettingsPreferencesView />)

    expect(screen.getByTestId("settings-preferences-view")).toBeTruthy()
    expect(screen.getByText("Interface density")).toBeTruthy()
    expect(screen.getByText("Code & terminal font size")).toBeTruthy()
    expect(screen.getByText("Reading width")).toBeTruthy()

    fireEvent.click(screen.getByRole("tab", { name: "简体中文" }))
    expect(document.documentElement.lang).toBe("zh-CN")
    expect(screen.getByText("外观与排版")).toBeTruthy()
    fireEvent.click(screen.getByRole("tab", { name: "English" }))
    expect(document.documentElement.lang).toBe("en")

    fireEvent.click(screen.getByRole("tab", { name: "Dark" }))
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark")
    fireEvent.click(screen.getByRole("tab", { name: "Light" }))
    expect(document.documentElement.getAttribute("data-theme")).toBe("light")
    fireEvent.click(screen.getByRole("tab", { name: "System" }))
    expect(document.documentElement.getAttribute("data-theme")).toBeNull()
  })

  it("SettingsWorkspacesView renames projects with IME guard and keeps rootPath read-only", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores)
    const client = mockClient()
    client.call.mockImplementation(async (method: string, params: unknown) => {
      if (method === "workspace.update") {
        const { id, name } = params as { id: string; name: string }
        return {
          id,
          name,
          rootPath: "/tmp/demo",
          createdAt: NOW,
        }
      }
      return {}
    })

    renderApp(stores, client, <SettingsWorkspacesView />)
    expect(screen.getByTestId("workspace-path-ws_1").textContent).toBe(
      "/tmp/demo",
    )
    fireEvent.click(screen.getByTestId("workspace-rename-ws_1"))
    const input = screen.getByTestId(
      "workspace-name-input-ws_1",
    ) as HTMLInputElement
    fireEvent.change(input, { target: { value: "demo-renamed" } })

    // IME Enter must not submit.
    fireEvent.keyDown(input, {
      key: "Enter",
      keyCode: 229,
      isComposing: true,
    })
    expect(client.call).not.toHaveBeenCalled()

    // Plain Enter calls workspace.update with strict { id, name }.
    fireEvent.keyDown(input, { key: "Enter", isComposing: false })
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("workspace.update", {
        id: "ws_1",
        name: "demo-renamed",
      })
    })
    expect(stores.workspace.getSnapshot()[0].name).toBe("demo-renamed")
  })

  it("Review Focus #5: blocks active worktree removal, confirms dirty removal, and removes clean idle worktree", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores)
    stores.applyEnvelope(
      envelope("worktree.created", {
        worktree: {
          id: "wt_busy",
          workspaceId: "ws_1",
          repoPath: "/tmp/demo",
          path: "/tmp/demo/.heph/worktrees/busy",
          branch: "heph/busy",
          status: "active",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("worktree.created", {
        worktree: {
          id: "wt_dirty",
          workspaceId: "ws_1",
          repoPath: "/tmp/demo",
          path: "/tmp/demo/.heph/worktrees/dirty",
          branch: "heph/dirty",
          status: "active",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("worktree.created", {
        worktree: {
          id: "wt_clean",
          workspaceId: "ws_1",
          repoPath: "/tmp/demo",
          path: "/tmp/demo/.heph/worktrees/clean",
          branch: "heph/clean",
          status: "active",
          createdAt: NOW,
        },
      }),
    )

    const client = mockClient()
    client.call.mockImplementation(async (method: string, params: unknown) => {
      if (method === "worktree.status") {
        const { worktreeId } = params as { worktreeId: string }
        if (worktreeId === "wt_busy") {
          return {
            worktreeId,
            path: "/tmp/demo/.heph/worktrees/busy",
            branch: "heph/busy",
            dirty: false,
            changedFiles: 0,
            activeTurns: 1,
            isGit: true,
          }
        }
        if (worktreeId === "wt_dirty") {
          return {
            worktreeId,
            path: "/tmp/demo/.heph/worktrees/dirty",
            branch: "heph/dirty",
            dirty: true,
            changedFiles: 3,
            activeTurns: 0,
            isGit: true,
          }
        }
        return {
          worktreeId,
          path: "/tmp/demo/.heph/worktrees/clean",
          branch: "heph/clean",
          dirty: false,
          changedFiles: 0,
          activeTurns: 0,
          isGit: true,
        }
      }
      if (method === "worktree.remove") {
        return { ok: true }
      }
      return {}
    })

    renderApp(stores, client, <SettingsWorkspacesView />)

    await waitFor(() => {
      expect(
        screen.getByTestId("worktree-blocked-wt_busy").textContent,
      ).toContain("1 active turn")
    })

    const busyBtn = screen.getByTestId(
      "worktree-remove-wt_busy",
    ) as HTMLButtonElement
    expect(busyBtn.disabled).toBe(true)
    fireEvent.click(busyBtn)
    expect(client.call).not.toHaveBeenCalledWith("worktree.remove", {
      worktreeId: "wt_busy",
    })

    // Dirty idle worktree requires inline confirmation before removal.
    fireEvent.click(screen.getByTestId("worktree-remove-wt_dirty"))
    expect(
      screen.getByTestId("worktree-confirm-wt_dirty").textContent,
    ).toContain("3 uncommitted changes")
    expect(client.call).not.toHaveBeenCalledWith("worktree.remove", {
      worktreeId: "wt_dirty",
    })
    fireEvent.click(screen.getByTestId("worktree-confirm-cancel-wt_dirty"))
    expect(screen.queryByTestId("worktree-confirm-wt_dirty")).toBeNull()

    fireEvent.click(screen.getByTestId("worktree-remove-wt_dirty"))
    fireEvent.click(screen.getByTestId("worktree-confirm-remove-wt_dirty"))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("worktree.remove", {
        worktreeId: "wt_dirty",
      })
      expect(screen.queryByTestId("worktree-row-wt_dirty")).toBeNull()
    })

    // Clean idle worktree removes cleanly without extra confirmation.
    fireEvent.click(screen.getByTestId("worktree-remove-wt_clean"))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("worktree.remove", {
        worktreeId: "wt_clean",
      })
      expect(screen.queryByTestId("worktree-row-wt_clean")).toBeNull()
    })
  })

  it("SettingsPermissionsView batch-applies accept_edits to active project agents and lists resolved gates", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { withPendingGate: true })
    stores.applyEnvelope(
      envelope("workspace.created", {
        workspace: {
          id: "ws_2",
          name: "other",
          rootPath: "/tmp/other",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_arch",
          workspaceId: "ws_1",
          name: "archived-bot",
          providerId: "pi",
          permissionPolicy: "ask",
          createdAt: NOW,
          archivedAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_other",
          workspaceId: "ws_2",
          name: "other-bot",
          providerId: "codex",
          permissionPolicy: "ask",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("gate.resolved", {
        gate: {
          id: "g_resolved",
          workspaceId: "ws_1",
          threadId: "th_1",
          turnId: "turn_1",
          kind: "permission",
          status: "resolved",
          title: "Run vitest",
          payload: { command: "pnpm test" },
          resolution: { outcome: "approved", note: "safe" },
          resolvedBy: "human",
          createdAt: NOW,
          resolvedAt: NOW,
        },
      }),
    )

    const client = mockClient()
    client.call.mockImplementation(async (method: string, params: unknown) => {
      if (method === "agent.update") {
        const patch = params as {
          agentId: string
          permissionPolicy?: "ask" | "accept_edits" | "full_access"
          hostToolsPolicy?: "agent" | "host"
        }
        const existing = stores.agent
          .getSnapshot()
          .find((a) => a.id === patch.agentId)
        return existing ? { ...existing, ...patch } : {}
      }
      return {}
    })

    renderApp(stores, client, <SettingsPermissionsView />)

    expect(screen.getByTestId("audit-gate-g_resolved").textContent).toContain(
      "Run vitest",
    )
    expect(screen.queryByTestId("audit-gate-g_1")).toBeNull()

    fireEvent.click(screen.getByTestId("policy-preset-accept_edits"))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("agent.update", {
        agentId: "ag_1",
        permissionPolicy: "accept_edits",
      })
      expect(client.call).toHaveBeenCalledWith("agent.update", {
        agentId: "ag_2",
        permissionPolicy: "accept_edits",
      })
    })
    expect(client.call).not.toHaveBeenCalledWith(
      "agent.update",
      expect.objectContaining({ agentId: "ag_arch" }),
    )
    expect(client.call).not.toHaveBeenCalledWith(
      "agent.update",
      expect.objectContaining({ agentId: "ag_other" }),
    )

    pickSelectOption("agent-host-tools-ag_1", "host")
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("agent.update", {
        agentId: "ag_1",
        hostToolsPolicy: "host",
      })
    })
  })

  it("updates plugin manager contributions, isolates failures and restores Installed on disposal", async () => {
    const stores = createWorkbenchStores()
    const { ui } = createClientKernel(stores)
    const client = mockClient()
    client.call.mockImplementation(async (method: string) =>
      method === "plugin.list"
        ? [
            { id: "first", enabled: true },
            { id: "second", enabled: true },
          ]
        : [],
    )
    render(
      <AppProvider client={client} stores={stores} ui={ui} initialLocale="en">
        <SettingsPluginsView />
      </AppProvider>,
    )
    await screen.findByTestId("plugin-row-first")
    const pluginId = "tools"
    const dispose: (() => void)[] = []
    act(() => {
      dispose.push(
        ui.registerPluginManagerAction({
          id: "add",
          pluginId,
          render: () => <button type="button">Import package</button>,
        }),
        ui.registerPluginManagerDetailSection({
          id: "metadata",
          pluginId,
          render: (plugin) => <span>Info for {plugin.id}</span>,
        }),
        ui.registerPluginManagerTab({
          id: "plugins",
          pluginId,
          label: "Catalog",
          icon: <span>★</span>,
          render: () => <p>Package catalog</p>,
        }),
      )
    })
    expect(screen.getByText("Import package")).toBeTruthy()
    const panel = within(screen.getByTestId("plugins-detail-panel"))
    expect(panel.getByText("Info for first")).toBeTruthy()
    fireEvent.click(screen.getByTestId("plugin-row-second"))
    expect(panel.getByText("Info for second")).toBeTruthy()
    const broken = {
      id: "broken",
      pluginId,
      render: () => {
        throw new Error("render failed")
      },
    }
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      act(() => {
        dispose.push(
          ui.registerPluginManagerAction(broken),
          ui.registerPluginManagerDetailSection(broken),
          ui.registerPluginManagerTab({ ...broken, label: "Broken tab" }),
        )
      })
      expect(screen.getAllByText(en.pluginClientError)).toHaveLength(2)
      expect(screen.getByText("Import package")).toBeTruthy()
      expect(panel.getByText("Info for second")).toBeTruthy()
      fireEvent.click(screen.getByText("Broken tab"))
      expect(screen.getByText(en.pluginClientError)).toBeTruthy()
      fireEvent.click(screen.getByText("Catalog"))
      expect(screen.getByText("Package catalog")).toBeTruthy()
      expect(screen.getByText("★")).toBeTruthy()
      act(() => {
        for (const remove of dispose) remove()
      })
      expect(screen.getByTestId("plugin-row-first")).toBeTruthy()
      expect(screen.queryByText("Import package")).toBeNull()
      expect(screen.queryByText("Info for first")).toBeNull()
      expect(screen.queryByText("Catalog")).toBeNull()
    } finally {
      errorLog.mockRestore()
    }
  })

  it.each([
    ["en", "Active", "Blocked", "Degraded", "Host failed", "Client failed"],
    [
      "zh-CN",
      "已启用",
      "等待依赖",
      "部分功能不可用",
      "主机加载失败",
      "客户端加载失败",
    ],
  ] as const)(
    "shows plugin health and live client failures in %s",
    async (locale, active, blocked, degraded, hostFailed, clientFailed) => {
      const stores = createWorkbenchStores()
      const { ui } = createClientKernel(stores)
      const client = mockClient()
      const base = {
        host: "active",
        client: "absent",
        missingServices: [],
        capabilityGaps: [],
        contributions: [],
      }
      const gap = { side: "host", capability: "sync", reason: "offline" }
      const plugins = [
        {
          id: "local",
          health: { ...base, hostOnly: true },
          adoptedBy: "adapter",
        },
        {
          id: "waiting",
          health: {
            ...base,
            host: "blocked",
            missingServices: ["credentials", "connection"],
          },
        },
        { id: "partial", health: { ...base, capabilityGaps: [gap] } },
        {
          id: "broken",
          health: { ...base, host: "failed", error: "Invalid entry" },
        },
        {
          id: "browser",
          health: { ...base, client: "pending" },
          adoptedBy: "adapter",
        },
        { id: "failed", health: { ...base, client: "failed" } },
      ]
      client.call.mockImplementation(async (method: string) =>
        method === "plugin.list"
          ? plugins.map((plugin) => ({
              ...plugin,
              enabled: true,
              status: "active",
            }))
          : [],
      )
      render(
        <AppProvider
          client={client}
          stores={stores}
          ui={ui}
          initialLocale={locale}
        >
          <SettingsPluginsView />
        </AppProvider>,
      )
      await screen.findByTestId("plugin-row-local")
      const row = (name: string) => screen.getByTestId(`plugin-row-${name}`)
      const detail = () =>
        screen.getByTestId("plugins-detail-panel").textContent
      expect(row("waiting").textContent).toContain(blocked)
      fireEvent.click(row("waiting"))
      expect(detail()).toContain("credentials, connection")
      expect(row("partial").textContent).toContain(degraded)
      fireEvent.click(row("partial"))
      expect(detail()).toContain("sync · offline")
      expect(row("broken").textContent).toContain(hostFailed)
      fireEvent.click(row("broken"))
      expect(detail()).toContain("Invalid entry")
      expect(row("failed").textContent).toContain(clientFailed)
      fireEvent.click(row("browser"))
      const mounted = locale === "en" ? "Mounted" : "已挂载"
      expect(detail()).toContain(locale === "en" ? en.pending : zhCN.pending)
      act(() => {
        ui.markClientPluginMounted("browser")
      })
      expect(detail()).toContain(mounted)
      act(() =>
        stores.clientPluginErrors.set(() => ({
          "adapter/client": "Adapter unavailable",
        })),
      )
      expect(row("local").textContent).toContain(active)
      expect(row("browser").textContent).toContain(clientFailed)
      expect(detail()).toContain("Adapter unavailable")
      expect(detail()).not.toContain(mounted)
      act(() => stores.clientPluginErrors.set(() => ({ browser: "Rejected" })))
      expect(row("browser").textContent).toContain(clientFailed)
      expect(detail()).toContain("Rejected")
      act(() => stores.clientPluginErrors.set(() => ({})))
      expect(row("browser").textContent).toContain(active)
    },
  )

  it("SettingsPluginsView switches tabs, renders binary/npx/missing badges, re-probes, and omits env secrets", async () => {
    const stores = createWorkbenchStores()
    const client = mockClient()
    let probeCalls = 0
    client.call.mockImplementation(async (method: string) => {
      if (method === "plugin.list") {
        return [{ id: "@core/worktree", enabled: true }]
      }
      if (method === "mcp.list") {
        return [
          {
            id: "docs-mcp",
            command: "npx",
            args: ["-y", "@org/docs-mcp"],
            workspaceId: "ws_1",
            env: { API_KEY: "super-secret-value" },
          },
        ]
      }
      if (method === "acp.probePresets") {
        probeCalls += 1
        return [
          {
            id: "claude-code",
            label: "Claude Code",
            available: true,
            channel: "binary",
            command: "claude-code-acp",
          },
          {
            id: "codex",
            label: "Codex",
            available: true,
            channel: "npx",
            command: "npx",
          },
          {
            id: "pi",
            label: "Pi",
            available: false,
            channel: "missing",
          },
        ]
      }
      return []
    })

    const { container } = renderApp(stores, client, <SettingsPluginsView />)
    await waitFor(() => {
      expect(screen.getByTestId("plugin-row-@core/worktree")).toBeTruthy()
    })

    fireEvent.click(screen.getByRole("tab", { name: en.mcpServers }))
    expect(screen.getByTestId("mcp-row-docs-mcp")).toBeTruthy()
    expect(container.textContent).not.toContain("super-secret-value")
    expect(container.textContent).not.toContain("API_KEY")

    fireEvent.click(screen.getByRole("tab", { name: en.acpClis }))
    expect(screen.getByTestId("cli-row-claude-code").textContent).toContain(
      "binary",
    )
    expect(screen.getByTestId("cli-row-codex").textContent).toContain("npx")
    expect(screen.getByTestId("cli-row-pi").textContent).toContain("missing")

    const before = probeCalls
    fireEvent.click(screen.getByTestId("acp-reprobe-button"))
    await waitFor(() => {
      expect(probeCalls).toBe(before + 1)
    })
  })

  it("SettingsDaemonView renders endpoint info and opens DaemonSwitcher inline", () => {
    const stores = createWorkbenchStores()
    stores.daemon.set(() => ({
      endpoint: { url: "http://127.0.0.1:8787", label: "local" },
      state: "online",
      missedEvents: false,
    }))
    const client = mockClient()
    renderApp(stores, client, <SettingsDaemonView />)

    expect(screen.getByTestId("daemon-status-badge").textContent).toContain(
      "Online",
    )
    expect(screen.getByTestId("daemon-endpoint-url").textContent).toBe(
      "http://127.0.0.1:8787",
    )
    fireEvent.click(screen.getByTestId("settings-daemon-switch-button"))
    expect(screen.getByLabelText("URL")).toBeTruthy()
  })

  it("routes settings-mcp deep link to SettingsPluginsView on the MCP tab", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores)
    stores.daemon.set(() => ({
      endpoint: { url: "http://127.0.0.1:8787", label: "local" },
      state: "online",
      missedEvents: false,
    }))
    const client = mockClient()
    client.call.mockImplementation(async (method: string) => {
      if (method === "mcp.list") {
        return [{ id: "srv-1", command: "node", args: ["server.js"] }]
      }
      return []
    })
    const nav = new NavService(stores)
    nav.setRoute({ kind: "settings-mcp" })
    render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )
    await waitFor(() => {
      expect(screen.getByTestId("settings-plugins-view")).toBeTruthy()
      expect(screen.getByTestId("mcp-row-srv-1")).toBeTruthy()
    })
    expect(
      screen.getByTestId("nav-settings-plugins").getAttribute("data-active"),
    ).toBe("true")
  })

  it("SettingsPermissionsView upserts fulfilled profiles on partial batch failure and surfaces rejected error", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores)
    const client = mockClient()
    client.call.mockImplementation(async (method: string, params: unknown) => {
      if (method === "agent.update") {
        const patch = params as {
          agentId: string
          permissionPolicy?: "ask" | "accept_edits" | "full_access"
        }
        if (patch.agentId === "ag_2") {
          throw new Error("ag_2 write failed")
        }
        const existing = stores.agent
          .getSnapshot()
          .find((a) => a.id === patch.agentId)
        return existing ? { ...existing, ...patch } : {}
      }
      return {}
    })

    renderApp(stores, client, <SettingsPermissionsView />)
    fireEvent.click(screen.getByTestId("policy-preset-full_access"))

    await waitFor(() => {
      expect(screen.getByTestId("permissions-error").textContent).toContain(
        "ag_2 write failed",
      )
    })
    expect(screen.queryByTestId("permissions-feedback")).toBeNull()
    const byId = new Map(
      stores.agent.getSnapshot().map((agent) => [agent.id, agent]),
    )
    expect(byId.get("ag_1")?.permissionPolicy).toBe("full_access")
    expect(byId.get("ag_2")?.permissionPolicy).toBe("accept_edits")
  })

  it("SettingsPermissionsView tracks concurrent per-agent locks with a Set and disables selects during batch apply", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores)
    const deferred = new Map<string, { resolve: (value: unknown) => void }>()
    const client = mockClient()
    client.call.mockImplementation((method: string, params: unknown) => {
      if (method === "agent.update") {
        const patch = params as { agentId: string; permissionPolicy?: string }
        const key = `${patch.agentId}:${patch.permissionPolicy ?? ""}`
        return new Promise((resolve) => {
          deferred.set(key, { resolve })
        })
      }
      return Promise.resolve({})
    })

    renderApp(stores, client, <SettingsPermissionsView />)
    const policy1 = screen.getByTestId("agent-policy-ag_1") as HTMLButtonElement
    const policy2 = screen.getByTestId("agent-policy-ag_2") as HTMLButtonElement
    const tools1 = screen.getByTestId(
      "agent-host-tools-ag_1",
    ) as HTMLButtonElement
    const tools2 = screen.getByTestId(
      "agent-host-tools-ag_2",
    ) as HTMLButtonElement
    const presetAsk = screen.getByTestId(
      "policy-preset-ask",
    ) as HTMLButtonElement

    pickSelectOption("agent-policy-ag_1", "accept_edits")
    pickSelectOption("agent-policy-ag_2", "full_access")
    expect(policy1.disabled).toBe(true)
    expect(policy2.disabled).toBe(true)
    expect(presetAsk.disabled).toBe(true)

    const ag1 = stores.agent.getSnapshot().find((a) => a.id === "ag_1")
    const ag2 = stores.agent.getSnapshot().find((a) => a.id === "ag_2")
    deferred.get("ag_1:accept_edits")?.resolve({
      ...ag1,
      permissionPolicy: "accept_edits",
    })
    await waitFor(() => {
      expect(policy1.disabled).toBe(false)
    })
    expect(policy2.disabled).toBe(true)
    expect(presetAsk.disabled).toBe(true)

    deferred.get("ag_2:full_access")?.resolve({
      ...ag2,
      permissionPolicy: "full_access",
    })
    await waitFor(() => {
      expect(policy2.disabled).toBe(false)
      expect(presetAsk.disabled).toBe(false)
    })

    // Batch apply disables every per-agent select until all settle.
    fireEvent.click(presetAsk)
    expect(policy1.disabled).toBe(true)
    expect(policy2.disabled).toBe(true)
    expect(tools1.disabled).toBe(true)
    expect(tools2.disabled).toBe(true)

    deferred.get("ag_1:ask")?.resolve({ ...ag1, permissionPolicy: "ask" })
    deferred.get("ag_2:ask")?.resolve({ ...ag2, permissionPolicy: "ask" })
    await waitFor(() => {
      expect(policy1.disabled).toBe(false)
      expect(policy2.disabled).toBe(false)
      expect(tools1.disabled).toBe(false)
      expect(tools2.disabled).toBe(false)
    })
  })

  it("SettingsPluginsView reports plugin/probe errors per tab without empty copy and clears stale error on Re-probe", async () => {
    const stores = createWorkbenchStores()
    const client = mockClient()
    let failProbes = true
    client.call.mockImplementation(async (method: string) => {
      if (method === "plugin.list") {
        throw new Error("plugins boom")
      }
      if (method === "mcp.list") {
        return [{ id: "srv-ok", command: "node", args: ["mcp.js"] }]
      }
      if (method === "acp.probePresets") {
        if (failProbes) {
          throw new Error("probe boom")
        }
        return [
          {
            id: "claude-code",
            label: "Claude Code",
            available: true,
            channel: "binary",
            command: "claude-code-acp",
          },
        ]
      }
      return []
    })

    renderApp(stores, client, <SettingsPluginsView />)
    await waitFor(() => {
      expect(screen.getByTestId("plugins-tab-error").textContent).toContain(
        "plugins boom",
      )
    })
    expect(screen.queryByText(en.noHostPlugins)).toBeNull()
    expect(screen.getByText(en.statusUnavailable)).toBeTruthy()

    // Error is scoped per tab: healthy MCP tab shows no banner.
    fireEvent.click(screen.getByRole("tab", { name: en.mcpServers }))
    expect(screen.queryByTestId("plugins-tab-error")).toBeNull()
    expect(screen.getByTestId("mcp-row-srv-ok")).toBeTruthy()

    // ACP CLIs tab shows its own error instead of empty-list copy.
    fireEvent.click(screen.getByRole("tab", { name: en.acpClis }))
    expect(screen.getByTestId("plugins-tab-error").textContent).toContain(
      "probe boom",
    )
    expect(screen.queryByText(en.noPresets)).toBeNull()

    // Successful Re-probe clears the stale ACP CLIs error banner.
    failProbes = false
    fireEvent.click(screen.getByTestId("acp-reprobe-button"))
    await waitFor(() => {
      expect(screen.getByTestId("cli-row-claude-code")).toBeTruthy()
    })
    expect(screen.queryByTestId("plugins-tab-error")).toBeNull()
  })
})

describe("OnboardingView (Task 10)", () => {
  function onlineDaemon(
    stores: ReturnType<typeof createWorkbenchStores>,
    url = "http://127.0.0.1:8787",
  ) {
    stores.daemon.set(() => ({
      endpoint: { url, label: "local" },
      state: "online",
      missedEvents: false,
    }))
  }

  function onboardingClient(overrides?: { failProbe?: boolean }) {
    const calls: Array<{ method: string; params: unknown }> = []
    const client = {
      ...mockClient(),
      call: vi.fn(async (method: string, params: unknown) => {
        calls.push({ method, params })
        if (method === "acp.probePresets") {
          if (overrides?.failProbe) {
            throw new Error("probe unavailable")
          }
          return [
            {
              id: "claude-code",
              label: "Claude Code",
              available: true,
              channel: "binary",
              command: "claude-code-acp",
            },
            {
              id: "codex",
              label: "Codex",
              available: true,
              channel: "npx",
              command: "npx",
            },
            {
              id: "opencode",
              label: "OpenCode",
              available: false,
              channel: "missing",
            },
          ]
        }
        if (method === "workspace.create") {
          const p = params as { name: string; rootPath: string }
          const workspace = {
            id: "ws_onb",
            name: p.name,
            rootPath: p.rootPath,
            createdAt: NOW,
          }
          return workspace
        }
        return {}
      }),
    } as unknown as DaemonRpcClient & {
      call: ReturnType<typeof vi.fn>
      calls: Array<{ method: string; params: unknown }>
    }
    client.calls = calls
    return client
  }

  it("does not flash OnboardingView while unconfigured or before hydration finishes", async () => {
    const stores = createWorkbenchStores()
    const client = onboardingClient()
    const unconfigured = render(
      <AppProvider client={client} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )
    expect(screen.queryByTestId("onboarding-view")).toBeNull()
    expect(screen.getByTestId("connect-banner")).toBeTruthy()
    unconfigured.unmount()

    onlineDaemon(stores)
    const hydratedStore = createStore(false)
    render(
      <AppProvider
        client={client}
        hydratedStore={hydratedStore}
        stores={stores}
      >
        <WorkbenchShell />
      </AppProvider>,
    )
    expect(screen.queryByTestId("onboarding-view")).toBeNull()
    hydratedStore.set(() => true)
    await waitFor(() => {
      expect(screen.getByTestId("onboarding-view")).toBeTruthy()
    })
  })

  it("guards IME Enter in Step 1, saves one CLI in Step 2 and opens a draft", async () => {
    const stores = createWorkbenchStores()
    onlineDaemon(stores)
    const client = onboardingClient()
    const nav = new NavService(stores)

    render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )

    expect(screen.getByTestId("onboarding-view")).toBeTruthy()
    const nameInput = screen.getByTestId("onboarding-project-name")
    const pathInput = screen.getByTestId("onboarding-project-path")

    // Empty submit shows inline validation and stays on Step 1.
    fireEvent.click(screen.getByTestId("onboarding-next"))
    expect(screen.getByTestId("onboarding-error")).toBeTruthy()
    expect(screen.getByTestId("onboarding-project-name")).toBeTruthy()

    fireEvent.change(nameInput, { target: { value: "新项目" } })
    fireEvent.change(pathInput, { target: { value: "/tmp/heph-new" } })

    // CJK IME Enter on both inputs must NOT advance.
    fireEvent.keyDown(nameInput, {
      key: "Enter",
      keyCode: 229,
      isComposing: true,
    })
    fireEvent.keyDown(pathInput, {
      key: "Enter",
      keyCode: 229,
      isComposing: true,
    })
    fireEvent.keyDown(pathInput, { key: "Process" })
    expect(screen.getByTestId("onboarding-project-name")).toBeTruthy()

    // Plain Enter advances to Step 2 and auto-probes presets.
    fireEvent.keyDown(pathInput, { key: "Enter", isComposing: false })
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("acp.probePresets")
    })
    fireEvent.click(screen.getByTestId("onboarding-preset-codex"))
    fireEvent.click(screen.getByTestId("onboarding-finish"))
    await waitFor(() => {
      expect(screen.queryByTestId("onboarding-view")).toBeNull()
    })

    expect(client.call).toHaveBeenCalledWith("workspace.create", {
      name: "新项目",
      rootPath: "/tmp/heph-new",
    })
    expect(
      client.calls
        .filter((c) => c.method.endsWith(".create"))
        .map((c) => c.method),
    ).toEqual(["workspace.create"])
    expect(stores.workspace.getSnapshot()).toHaveLength(1)
    expect(nav.route.getSnapshot()).toEqual({
      kind: "start",
      workspaceId: "ws_onb",
    })
    expect(screen.getByTestId("start-agent-picker")).toBeTruthy()
    expect(
      JSON.parse(window.localStorage.getItem("heph.preferences.v1") ?? "{}")
        .defaultAgentPresetId,
    ).toBe("codex")
  })

  it("allows manual CLI selection when probing fails", async () => {
    const stores = createWorkbenchStores()
    onlineDaemon(stores)
    const client = onboardingClient({ failProbe: true })
    render(
      <AppProvider client={client} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )

    fireEvent.change(screen.getByTestId("onboarding-project-name"), {
      target: { value: "demo" },
    })
    fireEvent.change(screen.getByTestId("onboarding-project-path"), {
      target: { value: "/tmp/demo" },
    })
    fireEvent.click(screen.getByTestId("onboarding-next"))

    const finish = screen.getByTestId("onboarding-finish") as HTMLButtonElement
    await waitFor(() => expect(finish.disabled).toBe(false))
    const codex = screen.getByTestId(
      "onboarding-preset-codex",
    ) as HTMLInputElement
    fireEvent.click(codex)
    expect(codex.checked).toBe(true)
  })

  it("dismisses OnboardingView when Skip is clicked", () => {
    const stores = createWorkbenchStores()
    onlineDaemon(stores)
    const client = onboardingClient()
    render(
      <AppProvider client={client} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )

    expect(screen.getByTestId("onboarding-view")).toBeTruthy()
    fireEvent.click(screen.getByTestId("onboarding-skip"))
    expect(screen.queryByTestId("onboarding-view")).toBeNull()
    expect(client.calls.map((call) => call.method)).toEqual([
      "acp.probePresets",
    ])
  })
})

describe("TasksBoardView (Task 11)", () => {
  function seedBoardStores(stores: ReturnType<typeof createWorkbenchStores>) {
    stores.daemon.set(() => ({
      endpoint: { url: "http://127.0.0.1:8787", label: "local" },
      state: "online",
      missedEvents: false,
    }))

    stores.applyEnvelope(
      envelope("workspace.created", {
        workspace: {
          id: "ws_alpha",
          name: "Alpha",
          rootPath: "/tmp/alpha",
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("workspace.created", {
        workspace: {
          id: "ws_beta",
          name: "Beta",
          rootPath: "/tmp/beta",
          createdAt: "2026-12-24T00:01:00.000Z",
        },
      }),
    )

    // Active agent in Alpha + archived historical agent in Alpha
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_alpha_lead",
          workspaceId: "ws_alpha",
          name: "Claude Lead",
          providerId: "claude-code",
          permissionPolicy: "ask",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_alpha_arch",
          workspaceId: "ws_alpha",
          name: "Legacy Codex",
          providerId: "codex",
          permissionPolicy: "ask",
          createdAt: NOW,
          archivedAt: "2026-12-24T05:00:00.000Z",
        },
      }),
    )
    // Active agent in Beta
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_beta_lead",
          workspaceId: "ws_beta",
          name: "Pi Worker",
          providerId: "pi",
          permissionPolicy: "ask",
          createdAt: NOW,
        },
      }),
    )

    // Channels: Alpha group channel, Beta DM + group channel
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_alpha_main",
          workspaceId: "ws_alpha",
          kind: "channel",
          name: "main",
          leadAgentId: "ag_alpha_lead",
          memberAgentIds: ["ag_alpha_lead", "ag_alpha_arch"],
          maxAutoHops: 5,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_beta_dm",
          workspaceId: "ws_beta",
          kind: "dm",
          name: "dm-pi",
          leadAgentId: "ag_beta_lead",
          memberAgentIds: ["ag_beta_lead"],
          maxAutoHops: 5,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_beta_main",
          workspaceId: "ws_beta",
          kind: "channel",
          name: "main",
          leadAgentId: "ag_beta_lead",
          memberAgentIds: ["ag_beta_lead"],
          maxAutoHops: 5,
        },
      }),
    )

    // Worktree for child thread in Beta
    stores.applyEnvelope(
      envelope("worktree.created", {
        worktree: {
          id: "wt_beta_1",
          workspaceId: "ws_beta",
          repoPath: "/tmp/beta",
          path: "/tmp/beta/.wt/feat-a",
          branch: "feat/a",
          status: "active",
          createdAt: "2026-12-24T02:00:00.000Z",
        },
      }),
    )

    // 1) Alpha thread with pending gate + running turn -> Needs you ONLY
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_gate",
          channelId: "ch_alpha_main",
          workspaceId: "ws_alpha",
          title: "Deploy migration",
          createdAt: "2026-12-24T01:00:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("turn.started", {
        turn: {
          id: "tr_gate",
          threadId: "th_gate",
          memberSessionId: "ms_gate",
          agentProfileId: "ag_alpha_lead",
          triggerSequence: 1,
          status: "running",
          handedOff: false,
          createdAt: "2026-12-24T01:01:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("gate.raised", {
        gate: {
          id: "gt_1",
          workspaceId: "ws_alpha",
          threadId: "th_gate",
          turnId: "tr_gate",
          kind: "permission",
          title: "Run database migration",
          payload: { command: "pnpm db:migrate" },
          status: "pending",
          createdAt: "2026-12-24T01:02:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("message.appended", {
        message: {
          id: "msg_gate",
          threadId: "th_gate",
          sequence: 1,
          authorType: "agent",
          authorLabel: "Claude Lead",
          agentProfileId: "ag_alpha_lead",
          body: "Ready to apply pending schema changes.",
          hopCount: 0,
          createdAt: "2026-12-24T01:01:30.000Z",
        },
      }),
    )

    // 2) Beta DM thread with running turn -> Running
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_run",
          channelId: "ch_beta_dm",
          workspaceId: "ws_beta",
          title: "Fix flaky parser",
          createdAt: "2026-12-24T02:00:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("turn.started", {
        turn: {
          id: "tr_run",
          threadId: "th_run",
          memberSessionId: "ms_run",
          agentProfileId: "ag_beta_lead",
          triggerSequence: 1,
          status: "running",
          handedOff: false,
          createdAt: "2026-12-24T02:01:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("message.appended", {
        message: {
          id: "msg_run",
          threadId: "th_run",
          sequence: 1,
          authorType: "agent",
          authorLabel: "Pi Worker",
          agentProfileId: "ag_beta_lead",
          body: "Reproducing test failure in lexer.",
          hopCount: 0,
          createdAt: "2026-12-24T02:01:15.000Z",
        },
      }),
    )

    // 3) Alpha older completed thread with archived agent -> Done (older)
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_done_old",
          channelId: "ch_alpha_main",
          workspaceId: "ws_alpha",
          title: "Audit dependencies",
          createdAt: "2026-12-24T00:30:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("turn.completed", {
        turn: {
          id: "tr_done_old",
          threadId: "th_done_old",
          memberSessionId: "ms_done_old",
          agentProfileId: "ag_alpha_arch",
          triggerSequence: 1,
          status: "completed",
          completedReply: "All dependencies verified.",
          handedOff: false,
          createdAt: "2026-12-24T00:31:00.000Z",
          completedAt: "2026-12-24T00:35:00.000Z",
        },
      }),
    )

    // 4) Beta newer child worktree thread -> Done (newest first)
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_done_child",
          channelId: "ch_beta_main",
          workspaceId: "ws_beta",
          parentThreadId: "th_beta_root",
          worktreeId: "wt_beta_1",
          title: "Implement feature A",
          createdAt: "2026-12-24T03:00:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("turn.completed", {
        turn: {
          id: "tr_done_child",
          threadId: "th_done_child",
          memberSessionId: "ms_done_child",
          agentProfileId: "ag_beta_lead",
          triggerSequence: 1,
          status: "completed",
          handedOff: false,
          createdAt: "2026-12-24T03:01:00.000Z",
          completedAt: "2026-12-24T03:10:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("message.appended", {
        message: {
          id: "msg_done_child",
          threadId: "th_done_child",
          sequence: 1,
          authorType: "agent",
          authorLabel: "Pi Worker",
          agentProfileId: "ag_beta_lead",
          body: "Feature A implemented and tested.",
          hopCount: 0,
          createdAt: "2026-12-24T03:10:00.000Z",
        },
      }),
    )

    // 5) Failed thread -> excluded from Needs you / Running / Done
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_failed",
          channelId: "ch_alpha_main",
          workspaceId: "ws_alpha",
          title: "Broken build",
          createdAt: "2026-12-24T04:00:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("turn.completed", {
        turn: {
          id: "tr_failed",
          threadId: "th_failed",
          memberSessionId: "ms_failed",
          agentProfileId: "ag_alpha_lead",
          triggerSequence: 1,
          status: "failed",
          handedOff: false,
          createdAt: "2026-12-24T04:01:00.000Z",
          completedAt: "2026-12-24T04:02:00.000Z",
        },
      }),
    )
  }

  it("renders project-grouped collapsible list, accurate counts, newest-first Done ordering, status filter, and Project filter", () => {
    const stores = createWorkbenchStores()
    seedBoardStores(stores)
    const client = mockClient()
    const nav = new NavService(stores)
    nav.setRoute({ kind: "tasks" })

    render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )

    expect(screen.getByTestId("tasks-board-view")).toBeTruthy()
    expect(screen.getByTestId("tasks-total-count").textContent).toBe("4")
    expect(screen.getByTestId("tasks-summary-needs-you").textContent).toContain(
      "1",
    )
    expect(screen.getByTestId("tasks-summary-running").textContent).toContain(
      "1",
    )

    // Needs you excludes duplicate placement in Running; each card lives under its project group
    const alphaGroup = screen.getByTestId("tasks-group-ws_alpha")
    const betaGroup = screen.getByTestId("tasks-group-ws_beta")
    const gateCard = screen.getByTestId("task-card-th_gate")
    const runCard = screen.getByTestId("task-card-th_run")
    expect(alphaGroup.contains(gateCard)).toBe(true)
    expect(gateCard.getAttribute("data-status")).toBe("needs-you")
    expect(screen.getAllByTestId("task-card-th_gate")).toHaveLength(1)
    expect(betaGroup.contains(runCard)).toBe(true)
    expect(runCard.getAttribute("data-status")).toBe("running")
    expect(screen.queryByTestId("task-card-th_failed")).toBeNull()

    // Status filter: Done shows only completed cards ordered newest first (th_done_child before th_done_old)
    fireEvent.click(screen.getByRole("tab", { name: /^Done/ }))
    expect(screen.queryByTestId("task-card-th_gate")).toBeNull()
    expect(screen.queryByTestId("task-card-th_run")).toBeNull()
    const doneCards = screen
      .getAllByTestId(/^task-card-/)
      .map((el) => el.getAttribute("data-testid"))
    expect(doneCards).toEqual([
      "task-card-th_done_child",
      "task-card-th_done_old",
    ])
    for (const el of screen.getAllByTestId(/^task-card-/)) {
      expect(el.getAttribute("data-status")).toBe("done")
    }

    // Status filter: Active shows only needs-you and running cards
    fireEvent.click(screen.getByRole("tab", { name: /^Active/ }))
    expect(screen.getByTestId("task-card-th_gate")).toBeTruthy()
    expect(screen.getByTestId("task-card-th_run")).toBeTruthy()
    expect(screen.queryByTestId("task-card-th_done_child")).toBeNull()
    expect(screen.queryByTestId("task-card-th_done_old")).toBeNull()

    // Reset status filter to All
    fireEvent.click(screen.getByRole("tab", { name: /^All/ }))

    // Project filter combobox narrows to Beta
    expect(
      screen.getByTestId("tasks-project-filter").getAttribute("data-value"),
    ).toBe("all")
    pickSelectOption("tasks-project-filter", "ws_beta")
    expect(
      screen.getByTestId("tasks-project-filter").getAttribute("data-value"),
    ).toBe("ws_beta")
    expect(screen.getByTestId("tasks-total-count").textContent).toBe("2")
    expect(screen.queryByTestId("tasks-summary-needs-you")).toBeNull()
    expect(screen.getByTestId("tasks-summary-running").textContent).toContain(
      "1",
    )
    expect(screen.queryByTestId("tasks-group-ws_alpha")).toBeNull()
    expect(screen.getByTestId("tasks-group-ws_beta")).toBeTruthy()
    expect(screen.queryByTestId("task-card-th_gate")).toBeNull()
    expect(screen.queryByTestId("task-card-th_done_old")).toBeNull()
    expect(screen.getByTestId("task-card-th_run")).toBeTruthy()
    expect(screen.getByTestId("task-card-th_done_child")).toBeTruthy()

    // Collapsing and expanding project group hides/restores its rows
    fireEvent.click(screen.getByTestId("tasks-group-toggle-ws_beta"))
    expect(screen.queryByTestId("task-card-th_run")).toBeNull()
    fireEvent.click(screen.getByTestId("tasks-group-toggle-ws_beta"))
    expect(screen.getByTestId("task-card-th_run")).toBeTruthy()

    // Reset project filter to All
    pickSelectOption("tasks-project-filter", "all")
    expect(screen.getByTestId("tasks-total-count").textContent).toBe("4")
    expect(screen.getByTestId("tasks-summary-needs-you").textContent).toContain(
      "1",
    )
    expect(screen.getByTestId("tasks-group-ws_alpha")).toBeTruthy()
    expect(screen.getByTestId("tasks-group-ws_beta")).toBeTruthy()
  })

  it("opens slide-over preview, resolves gate with double-submit & error guards, and keeps archived agents visible", async () => {
    const stores = createWorkbenchStores()
    seedBoardStores(stores)
    const client = mockClient()

    let rejectResolve!: (err: Error) => void
    let resolveGate!: (val: unknown) => void
    let mode: "fail" | "deferred-fail" | "succeed" = "fail"
    client.call.mockImplementation((method: string) => {
      if (method === "gate.resolve") {
        if (mode === "fail") {
          return Promise.reject(new Error("gate conflict"))
        }
        if (mode === "deferred-fail") {
          return new Promise((_, reject) => {
            rejectResolve = reject
          })
        }
        return new Promise((resolve) => {
          resolveGate = resolve
        })
      }
      return Promise.resolve({})
    })

    renderApp(stores, client, <TasksBoardView />)

    // Click Needs you card -> preview opens with AgentAvatar md + snippet
    fireEvent.click(screen.getByTestId("task-card-th_gate"))
    const panel = screen.getByTestId("task-preview-panel")
    expect(
      panel
        .querySelector('[data-testid="agent-avatar"]')
        ?.getAttribute("data-size"),
    ).toBe("md")
    expect(screen.getByTestId("task-preview-snippet").textContent).toContain(
      "Ready to apply pending schema changes.",
    )
    expect(screen.getByTestId("task-preview-gate").textContent).toContain(
      "pnpm db:migrate",
    )

    // Failure keeps gate pending and renders inline error
    fireEvent.click(screen.getByTestId("task-preview-approve"))
    await waitFor(() => {
      expect(screen.getByTestId("task-preview-error").textContent).toContain(
        "gate conflict",
      )
    })
    expect(stores.gate.getSnapshot().find((g) => g.id === "gt_1")?.status).toBe(
      "pending",
    )

    // Stale selection guard: start Approve, switch to archived-agent Done card, then reject
    mode = "deferred-fail"
    fireEvent.click(screen.getByTestId("task-preview-approve"))
    fireEvent.click(screen.getByTestId("task-card-th_done_old"))
    expect(screen.getByTestId("task-preview-panel").textContent).toContain(
      "Legacy Codex",
    )
    expect(screen.getByTestId("task-preview-panel").textContent).toContain(
      en.archived,
    )
    expect(screen.getByTestId("task-preview-snippet").textContent).toContain(
      "All dependencies verified.",
    )

    rejectResolve(new Error("stale failure"))
    await waitFor(() => {
      expect(screen.queryByTestId("task-preview-error")).toBeNull()
    })

    // Switch back to th_gate: in-flight cleared, click Approve -> disabled while in-flight, double-click ignored
    mode = "succeed"
    fireEvent.click(screen.getByTestId("task-card-th_gate"))
    await waitFor(() => {
      expect(
        (screen.getByTestId("task-preview-approve") as HTMLButtonElement)
          .disabled,
      ).toBe(false)
    })
    const callsBefore = client.call.mock.calls.length
    const approveBtn = screen.getByTestId(
      "task-preview-approve",
    ) as HTMLButtonElement
    fireEvent.click(approveBtn)
    expect(approveBtn.disabled).toBe(true)
    expect(
      (screen.getByTestId("task-preview-deny") as HTMLButtonElement).disabled,
    ).toBe(true)
    fireEvent.click(approveBtn)
    expect(client.call.mock.calls.length).toBe(callsBefore + 1)

    const existingGate = stores.gate.getSnapshot().find((g) => g.id === "gt_1")
    resolveGate({
      ...existingGate,
      status: "resolved",
      resolution: { outcome: "approved" },
      resolvedBy: "human",
      resolvedAt: NOW,
    })

    await waitFor(() => {
      expect(
        stores.gate.getSnapshot().find((g) => g.id === "gt_1")?.status,
      ).toBe("resolved")
    })
    expect(screen.queryByTestId("tasks-summary-needs-you")).toBeNull()
    expect(screen.getByTestId("tasks-summary-running").textContent).toContain(
      "2",
    )
    const updatedGateCard = screen.getByTestId("task-card-th_gate")
    expect(updatedGateCard.getAttribute("data-status")).toBe("running")
    expect(
      screen.getByTestId("tasks-group-ws_alpha").contains(updatedGateCard),
    ).toBe(true)
  })

  it("renders a Needs you navigation action instead of Approve/Deny for question gates", () => {
    const stores = createWorkbenchStores()
    seedBoardStores(stores)
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_question",
          channelId: "ch_alpha_main",
          workspaceId: "ws_alpha",
          title: "Pick strategy",
          createdAt: "2026-12-24T03:00:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("gate.raised", {
        gate: {
          id: "gt_q",
          workspaceId: "ws_alpha",
          threadId: "th_question",
          kind: "question",
          title: "Choose rollout strategy",
          payload: {
            question: "Which strategy?",
            options: ["Canary", "Blue/Green"],
          },
          status: "pending",
          createdAt: "2026-12-24T03:01:00.000Z",
        },
      }),
    )
    const client = mockClient()
    const nav = new NavService(stores)
    nav.setRoute({ kind: "tasks" })

    render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )

    fireEvent.click(screen.getByTestId("task-card-th_question"))
    expect(screen.queryByTestId("task-preview-approve")).toBeNull()
    expect(screen.queryByTestId("task-preview-deny")).toBeNull()
    const answerBtn = screen.getByTestId("task-preview-answer")
    expect(answerBtn.textContent).toBe(en.needsYou)
    fireEvent.click(answerBtn)
    expect(nav.route.getSnapshot()).toEqual({ kind: "needs-you" })
    expect(client.call).not.toHaveBeenCalledWith(
      "gate.resolve",
      expect.anything(),
    )
  })

  it("stops running thread via channels.stopThread, opens Diff inspector, and jumps to DM vs Channel threads", async () => {
    const stores = createWorkbenchStores()
    seedBoardStores(stores)
    const client = mockClient()
    let failStop = true
    client.call.mockImplementation(async (method: string) => {
      if (method === "channels.stopThread" && failStop) {
        throw new Error("stop failed")
      }
      if (method === "worktree.diff") {
        return "+added line"
      }
      return {}
    })

    const nav = new NavService(stores)
    nav.setRoute({ kind: "tasks" })

    render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )

    // Running DM card: Stop error surfaces cleanly, then succeeds
    fireEvent.click(screen.getByTestId("task-card-th_run"))
    fireEvent.click(screen.getByTestId("task-preview-stop"))
    await waitFor(() => {
      expect(screen.getByTestId("task-preview-error").textContent).toContain(
        "stop failed",
      )
    })

    failStop = false
    fireEvent.click(screen.getByTestId("task-preview-stop"))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("channels.stopThread", {
        threadId: "th_run",
      })
    })
    expect(screen.queryByTestId("task-preview-error")).toBeNull()

    // Child worktree Done card: Open Diff opens Diff inspector, Open thread navigates to channel
    fireEvent.click(screen.getByTestId("task-card-th_done_child"))
    fireEvent.click(screen.getByTestId("task-preview-open-diff"))
    expect(screen.getByTestId("resizable-inspector")).toBeTruthy()
    expect(screen.getByTestId("diff-drawer").textContent).toContain("wt/feat-a")
    expect(client.call).toHaveBeenCalledWith("worktree.diff", {
      worktreePath: "/tmp/beta/.wt/feat-a",
    })

    fireEvent.click(screen.getByTestId("task-preview-open-thread"))
    expect(nav.route.getSnapshot()).toEqual({
      kind: "channel",
      channelId: "ch_beta_main",
      threadId: "th_done_child",
    })

    // Navigate back to Tasks, pick DM card, Open thread navigates to dm route
    fireEvent.click(screen.getByTestId("nav-tasks"))
    fireEvent.click(screen.getByTestId("task-card-th_run"))
    fireEvent.click(screen.getByTestId("task-preview-open-thread"))
    expect(nav.route.getSnapshot()).toEqual({
      kind: "dm",
      channelId: "ch_beta_dm",
      threadId: "th_run",
    })
  })
})

describe("HandoffsView / DelegationsView (Task 12)", () => {
  function seedDelegationStores(
    stores: ReturnType<typeof createWorkbenchStores>,
  ) {
    stores.applyEnvelope(
      envelope("workspace.created", {
        workspace: {
          id: "ws_1",
          name: "alpha",
          rootPath: "/tmp/alpha",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_1",
          workspaceId: "ws_1",
          name: "claude",
          providerId: "claude-code",
          permissionPolicy: "ask",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_2",
          workspaceId: "ws_1",
          name: "codex",
          providerId: "codex",
          permissionPolicy: "accept_edits",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_1",
          workspaceId: "ws_1",
          kind: "channel",
          name: "main",
          leadAgentId: "ag_1",
          memberAgentIds: ["ag_1", "ag_2"],
          maxAutoHops: 5,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_parent",
          channelId: "ch_1",
          workspaceId: "ws_1",
          title: "Fix retry loop",
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_empty",
          channelId: "ch_1",
          workspaceId: "ws_1",
          title: "Quick status check",
          createdAt: "2026-12-24T00:01:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("worktree.created", {
        worktree: {
          id: "wt_sub",
          workspaceId: "ws_1",
          repoPath: "/tmp/alpha",
          path: "/tmp/alpha/.heph/wt-sub",
          branch: "heph/sub-1",
          status: "active",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_child_1",
          channelId: "ch_1",
          workspaceId: "ws_1",
          parentThreadId: "th_parent",
          relationshipToParent: "subagent",
          title: "Verify retry tests",
          worktreeId: "wt_sub",
          createdAt: "2026-12-24T00:00:02.000Z",
        },
      }),
    )
    stores.delegatedTask.set(() => [
      {
        id: "dt_1",
        workspaceId: "ws_1",
        parentThreadId: "th_parent",
        childThreadId: "th_child_1",
        targetAgentProfileId: "ag_2",
        title: "Verify retry tests",
        prompt: "Run unit tests for retry backoff",
        isolation: "worktree",
        mode: "async",
        status: "waiting_question",
        completionWake: "always",
        permissionPolicy: "accept_edits",
        worktreeId: "wt_sub",
        handoffVersion: 1,
        createdAt: "2026-12-24T00:00:02.000Z",
        updatedAt: "2026-12-24T00:00:05.000Z",
      },
    ])
    stores.delegatedQuestion.set(() => [
      {
        id: "dq_1",
        workspaceId: "ws_1",
        taskId: "dt_1",
        parentThreadId: "th_parent",
        childThreadId: "th_child_1",
        question: "Should retries cap at 5s or 30s?",
        status: "pending",
        createdAt: "2026-12-24T00:00:05.000Z",
      },
    ])
  }

  it("toggles Thread | Delegations, renders task cards, worktree badge, question banner, and cancels active tasks", async () => {
    const stores = createWorkbenchStores()
    seedDelegationStores(stores)
    const client = mockClient()
    client.call.mockResolvedValue({ status: "cancelled" })
    const nav = new NavService(stores)
    nav.setRoute({ kind: "channel", channelId: "ch_1", threadId: "th_parent" })

    const { rerender } = render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <ChannelThreadView channelId="ch_1" threadId="th_parent" />
      </AppProvider>,
    )

    expect(screen.queryByTestId("delegations-view")).toBeNull()
    expect(screen.getByTestId("channel-view-toggle")).toBeTruthy()

    const delegationsTab = screen.getByRole("tab", { name: /^Delegations/ })
    expect(delegationsTab.textContent).toContain("1")
    fireEvent.click(delegationsTab)
    expect(screen.getByTestId("delegations-view")).toBeTruthy()

    const card = screen.getByTestId("delegation-card-dt_1")
    expect(card.textContent).toContain("Verify retry tests")
    expect(card.textContent).toContain("codex")
    expect(card.textContent).toContain("wt/heph/sub-1")
    expect(
      screen.getByTestId("delegation-question-dt_1").textContent,
    ).toContain("Should retries cap at 5s or 30s?")

    fireEvent.click(screen.getByTestId("delegation-cancel-dt_1"))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("delegation.cancel", {
        taskId: "dt_1",
      })
    })

    // Switching back to Thread hides delegations view; switching threads resets view mode.
    fireEvent.click(screen.getByRole("tab", { name: en.threadLabel }))
    expect(screen.queryByTestId("delegations-view")).toBeNull()

    fireEvent.click(screen.getByRole("tab", { name: /^Delegations/ }))
    expect(screen.getByTestId("delegations-view")).toBeTruthy()
    rerender(
      <AppProvider client={client} nav={nav} stores={stores}>
        <ChannelThreadView channelId="ch_1" threadId="th_empty" />
      </AppProvider>,
    )
    expect(screen.queryByTestId("delegations-view")).toBeNull()
    expect(screen.queryByTestId("delegations-empty")).toBeNull()
  })

  it("renders clean empty state in DelegationsView when a thread has no delegated tasks", () => {
    const stores = createWorkbenchStores()
    seedDelegationStores(stores)
    const client = mockClient()

    renderApp(
      stores,
      client,
      <HandoffsView channelId="ch_1" threadId="th_empty" />,
    )

    expect(screen.getByTestId("delegations-empty").textContent).toContain(
      en.noDelegations,
    )
    expect(screen.queryByTestId("delegations-view")).toBeNull()
  })
})

describe("Batch 2 UI & functional fixes", () => {
  it("merges ACP tool events by toolCallId and renders real names, shortened paths, and thinking text", () => {
    const events = [
      {
        id: "ev_1",
        turnId: "turn_acp",
        sequence: 1,
        kind: "thinking" as const,
        payload: { content: { text: "Checking repository layout" } },
        createdAt: NOW,
      },
      {
        id: "ev_2",
        turnId: "turn_acp",
        sequence: 2,
        kind: "tool_call" as const,
        payload: {
          toolCallId: "tc_1",
          kind: "read",
          status: "pending",
        },
        createdAt: NOW,
      },
      {
        id: "ev_3",
        turnId: "turn_acp",
        sequence: 3,
        kind: "tool_call" as const,
        payload: {
          toolCallId: "tc_1",
          title: "read",
          status: "in_progress",
          locations: [{ path: "/Users/dev/repo/src/app.ts" }],
        },
        createdAt: NOW,
      },
      {
        id: "ev_4",
        turnId: "turn_acp",
        sequence: 4,
        kind: "tool_result" as const,
        payload: {
          toolCallId: "tc_1",
          status: "completed",
          content: [{ content: { text: "export const ok = true\nline 2" } }],
        },
        createdAt: NOW,
      },
    ]

    const summarized = summarizeToolTrace(events)
    expect(summarized).toEqual([
      {
        id: "tc_1",
        name: "read",
        target: "src/app.ts",
        status: "completed",
        resultExcerpt: "export const ok = true",
        rawInputPreview: null,
        resultDetail: "export const ok = true\nline 2",
      },
    ])

    expect(summarizeActivityEvent(events[0])).toEqual({
      title: "thinking",
      detail: "Checking repository layout",
    })
    expect(
      summarizeActivityEvent({
        id: "ev_dup",
        turnId: "turn_acp",
        sequence: 5,
        kind: "tool_call",
        payload: { kind: "read", summary: "read" },
        createdAt: NOW,
      }),
    ).toEqual({
      title: "read",
      detail: null,
    })

    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    stores.turnEvent.set(() => events)
    stores.turn.set(() => [
      {
        id: "turn_acp",
        threadId: "th_1",
        memberSessionId: "ms_1",
        agentProfileId: "ag_1",
        triggerMessageId: "msg_1",
        triggerSequence: 1,
        status: "completed",
        handedOff: false,
        createdAt: NOW,
      },
    ])
    const client = mockClient()

    const stream = renderApp(
      stores,
      client,
      <TurnStream gates={[]} threadId="th_1" />,
    )
    const trace = screen.getByTestId("tool-trace-turn_acp")
    expect(trace.textContent).toContain("Ran 1 tool")
    fireEvent.click(trace.querySelector("button") as HTMLButtonElement)
    const row = screen.getByTestId("tool-trace-item-tc_1")
    expect(row.textContent).toContain("✓")
    expect(row.textContent).toContain("read")
    expect(row.textContent).toContain("src/app.ts")
    expect(row.textContent).not.toContain("tool_call")
    expect(row.textContent).not.toContain("tool_result")
    stream.unmount()

    renderApp(stores, client, <ActivityDrawer threadId="th_1" />)
    expect(screen.getByTestId("activity-event-ev_1").textContent).toContain(
      "Checking repository layout",
    )
    expect(screen.getByTestId("activity-event-ev_3").textContent).toContain(
      "src/app.ts",
    )
  })

  it("renders nested bold code, horizontal rules, nested bullets, and strips Markdown on TasksBoardView cards", () => {
    const sample = [
      "### Summary",
      "**训练框架 `jaxtrainer/`** ready",
      "---",
      "- top level",
      "  - nested one",
      "    - nested two",
    ].join("\n")

    const { container, unmount } = render(
      <div>{renderMarkdown(sample, [], "md_t")}</div>,
    )
    const strong = container.querySelector("strong")
    expect(strong?.querySelector("code")?.textContent).toBe("jaxtrainer/")
    expect(container.querySelector("hr")).toBeTruthy()
    const items = [...container.querySelectorAll("li")]
    expect(items[0]?.className).toContain("ml-0")
    expect(items[1]?.className).toContain("ml-4")
    expect(items[2]?.className).toContain("ml-8")
    unmount()

    expect(
      stripMarkdown("### Hi\n**bold `foo_bar`**\n---\n- item 1\n1. item 2"),
    ).toBe("Hi bold foo_bar item 1 item 2")

    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    stores.turn.set(() => [
      {
        id: "turn_done_md",
        threadId: "th_1",
        memberSessionId: "ms_1",
        agentProfileId: "ag_1",
        triggerMessageId: "msg_1",
        triggerSequence: 1,
        status: "completed",
        handedOff: false,
        createdAt: NOW,
        completedAt: NOW,
      },
    ])
    stores.message.set((prev) => [
      ...prev,
      {
        id: "msg_md",
        threadId: "th_1",
        sequence: 3,
        authorType: "agent",
        authorLabel: "claude",
        agentProfileId: "ag_1",
        body: sample,
        hopCount: 0,
        createdAt: NOW,
      },
    ])

    renderApp(stores, mockClient(), <TasksBoardView />)
    const card = screen.getByTestId("task-card-th_1")
    expect(card.textContent).not.toContain("###")
    expect(card.textContent).not.toContain("**")
    expect(card.textContent).toContain("jaxtrainer/")

    fireEvent.click(card)
    const preview = screen.getByTestId("task-preview-snippet")
    expect(preview.querySelector("strong code")?.textContent).toBe(
      "jaxtrainer/",
    )
    expect(preview.querySelector("hr")).toBeTruthy()
  })

  it("auto-closes ResizableInspector on non-thread route transitions while keeping Open Diff on Needs you", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, {
      channelKind: "channel",
      withWorktree: true,
      withPendingGate: true,
    })
    const client = mockClient()
    client.call.mockResolvedValue("+ok\n")
    renderApp(stores, client, <WorkbenchShell />)

    fireEvent.click(screen.getByTestId("nav-channel-ch_1"))
    fireEvent.click(screen.getByTestId("inspector-toggle-button"))
    expect(screen.getByTestId("resizable-inspector")).toBeTruthy()
    expect(
      screen.getByTestId("inspector-close").getAttribute("aria-label"),
    ).toBe(en.close)

    fireEvent.click(screen.getByTestId("nav-tasks"))
    await waitFor(() => {
      expect(screen.queryByTestId("resizable-inspector")).toBeNull()
    })

    fireEvent.click(screen.getByTestId("nav-needs-you"))
    fireEvent.click(screen.getByRole("button", { name: en.openDiff }))
    expect(screen.getByTestId("resizable-inspector")).toBeTruthy()

    fireEvent.click(screen.getByTestId("nav-tasks"))
    await waitFor(() => {
      expect(screen.queryByTestId("resizable-inspector")).toBeNull()
    })
  })

  it("preserves dropped files on send failure and supports image previews, access changes, ACP icons and mentions", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "dm", withWorktree: true })
    stores.agent.set((prev) => [
      ...prev,
      {
        id: "ag_3",
        workspaceId: "ws_1",
        name: "claude-helper",
        providerId: "claude-code",
        permissionPolicy: "ask",
        createdAt: NOW,
      },
    ])
    const client = mockClient()
    client.uploadAttachment.mockResolvedValue({
      id: "art_9",
      workspaceId: "ws_1",
      threadId: "th_1",
      kind: "file",
      label: "spec.md",
      uri: "file:///tmp/spec.md",
      createdAt: NOW,
    })

    const dm = renderApp(stores, client, <DmView channelId="ch_1" />)
    expect(screen.queryByTestId("composer-member-ag_1")).toBeNull()
    dm.unmount()

    const { container } = renderApp(
      stores,
      client,
      <ChatComposer
        leadAgentId="ag_1"
        memberAgentIds={["ag_1", "ag_2", "ag_3"]}
        threadId="th_1"
        workspaceId="ws_1"
        workspacePath="/tmp/demo"
      />,
    )

    // Connected ACP icons deduped by providerId: ag_1 & ag_3 share claude-code -> 2 icons total.
    const acpStrip = screen.getByText(en.connectedAcp).parentElement
    expect(acpStrip?.querySelectorAll("svg").length).toBe(2)

    // No fake package.json / README.md in @ mention menu.
    const editor = screen.getByTestId("composer-input") as HTMLElement & {
      value: string
    }
    fireEvent.change(editor, { target: { value: "@" } })
    const menuText = screen.getByTestId("mention-menu").textContent ?? ""
    expect(menuText).not.toContain("package.json")
    expect(menuText).not.toContain("README.md")
    expect(menuText).toContain("codex")

    const fileInput = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement
    const image = new File(["image"], "photo.png", { type: "image/png" })
    fireEvent.change(fileInput, { target: { files: [image] } })
    const remove = await screen.findByTestId("remove-image-art_9")
    await screen.findByRole("img", { name: "photo.png" })
    fireEvent.click(screen.getByTitle("photo.png"))
    const dialog = screen.getByRole("dialog", { name: en.imagePreview })
    expect(dialog.querySelector("img")?.alt).toBe("photo.png")
    fireEvent.keyDown(dialog, { key: "Escape" })
    fireEvent.click(remove)
    expect(screen.queryByTitle("photo.png")).toBeNull()

    fireEvent.change(editor, { target: { value: "Review spec " } })
    const file = new File(["hello"], "spec.md", { type: "text/markdown" })
    fireEvent.drop(screen.getByTestId("composer-dropzone"), {
      dataTransfer: { files: [file], types: ["Files"] },
    })
    await screen.findByText("spec.md")

    // Update access level via composer-access-select, then fail postHumanMessage -> preserve draft & show error.
    pickSelectOption("composer-access-select", "accept_edits")
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("agent.update", {
        agentId: "ag_1",
        permissionPolicy: "accept_edits",
      })
    })

    client.call.mockRejectedValueOnce(new Error("daemon busy"))
    fireEvent.click(screen.getByTestId("composer-send"))

    await waitFor(() => {
      expect(screen.getByTestId("composer-error").textContent).toContain(
        "daemon busy",
      )
      expect(editor.value.trim()).toBe("Review spec file:///tmp/spec.md")
      expect(screen.getByText("spec.md")).toBeTruthy()
    })
    expect(client.call).toHaveBeenCalledWith("channels.postHumanMessage", {
      threadId: "th_1",
      body: "Review spec file:///tmp/spec.md",
      mode: "steer",
      attachmentArtifactIds: ["art_9"],
    })
  })

  it("falls back from DM channelId to mainChannel and hides Reset when unmodified in ProjectTeamPanel", async () => {
    const stores = createWorkbenchStores()
    stores.applyEnvelope(
      envelope("workspace.created", {
        workspace: {
          id: "ws_1",
          name: "alpha",
          rootPath: "/tmp/alpha",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_template.created", {
        agentTemplate: {
          id: "tpl_arch",
          name: "Architect",
          providerId: "claude-code",
          description: "System architect",
          systemPrompt: "Think before coding.",
          permissionPolicy: "ask",
          hostToolsPolicy: "agent",
          createdAt: NOW,
          updatedAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_lead",
          workspaceId: "ws_1",
          templateId: "tpl_arch",
          name: "Architect",
          providerId: "claude-code",
          description: "System architect",
          systemPrompt: "Think before coding.",
          permissionPolicy: "ask",
          hostToolsPolicy: "agent",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_peer",
          workspaceId: "ws_1",
          name: "codex",
          providerId: "codex",
          permissionPolicy: "ask",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_main",
          workspaceId: "ws_1",
          kind: "channel",
          name: "main",
          leadAgentId: "ag_lead",
          memberAgentIds: ["ag_lead", "ag_peer"],
          maxAutoHops: 5,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_dm_1",
          workspaceId: "ws_1",
          kind: "dm",
          name: "dm-codex",
          leadAgentId: "ag_peer",
          memberAgentIds: ["ag_peer"],
          maxAutoHops: 5,
        },
      }),
    )
    const client = mockClient()
    client.call.mockImplementation(async (method: string, params: unknown) => ({
      ...stores.channel.getSnapshot().find((c) => c.id === "ch_main"),
      ...(params as Record<string, unknown>),
      method,
    }))

    renderApp(
      stores,
      client,
      <ProjectTeamPanel channelId="ch_dm_1" workspaceId="ws_1" />,
    )

    // Lead matches mainChannel (ag_lead), not DM lead (ag_peer).
    expect(screen.getByTestId("team-member-ag_lead").textContent).toContain(
      en.lead,
    )
    fireEvent.click(screen.getByTestId("team-member-ag_lead"))
    expect(
      screen.getByTestId("team-save-ag_lead").hasAttribute("disabled"),
    ).toBe(true)
    fireEvent.click(screen.getByTestId("team-member-more-ag_lead"))
    expect(
      screen.queryByRole("menuitem", { name: en.resetFromTemplate }),
    ).toBeNull()
    fireEvent.click(screen.getByTestId("team-member-more-ag_lead"))

    // Modifying draft reveals Reset from template.
    fireEvent.change(screen.getByTestId("team-prompt-ag_lead"), {
      target: { value: "Modified prompt" },
    })
    fireEvent.click(screen.getByTestId("team-member-more-ag_lead"))
    expect(
      screen.getByRole("menuitem", { name: en.resetFromTemplate }),
    ).toBeTruthy()
    fireEvent.click(screen.getByTestId("team-member-more-ag_lead"))

    // Reassigning Lead targets mainChannel, never the DM channel.
    fireEvent.click(screen.getByTestId("team-member-ag_peer"))
    fireEvent.click(screen.getByTestId("team-member-more-ag_peer"))
    fireEvent.click(screen.getByRole("menuitem", { name: en.setLead }))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("channel.reassignLead", {
        channelId: "ch_main",
        leadAgentId: "ag_peer",
      })
    })
  })

  it("opens a sidebar DM from Tasks and disables Stop when idle", async () => {
    const stores = createWorkbenchStores()
    stores.applyEnvelope(
      envelope("workspace.created", {
        workspace: {
          id: "ws_1",
          name: "alpha",
          rootPath: "/tmp/alpha",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_lead",
          workspaceId: "ws_1",
          name: "claude",
          providerId: "claude-code",
          permissionPolicy: "ask",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_peer",
          workspaceId: "ws_1",
          name: "codex",
          providerId: "codex",
          permissionPolicy: "ask",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_main",
          workspaceId: "ws_1",
          kind: "channel",
          name: "main",
          leadAgentId: "ag_lead",
          memberAgentIds: ["ag_lead", "ag_peer"],
          maxAutoHops: 5,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_main",
          channelId: "ch_main",
          workspaceId: "ws_1",
          title: "Main",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_dm_peer",
          workspaceId: "ws_1",
          kind: "dm",
          name: "dm-codex",
          leadAgentId: "ag_peer",
          memberAgentIds: ["ag_peer"],
          maxAutoHops: 5,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_dm_peer",
          channelId: "ch_dm_peer",
          workspaceId: "ws_1",
          title: "DM",
          createdAt: NOW,
        },
      }),
    )
    const client = mockClient()
    renderApp(stores, client, <WorkbenchShell />)

    fireEvent.click(screen.getByTestId("nav-tasks"))
    expect(screen.getByTestId("nav-channel-ch_main").textContent).toContain(
      "main",
    )
    fireEvent.click(screen.getByTestId("nav-tasks"))
    fireEvent.click(screen.getByTestId("nav-channel-ch_dm_peer"))

    // Idle DM thread -> Stop button is disabled.
    const dmStop = screen.getByTestId("stop-button") as HTMLButtonElement
    expect(dmStop.disabled).toBe(true)

    // Add a running turn -> Stop button becomes enabled.
    act(() => {
      stores.applyEnvelope(
        envelope("turn.started", {
          turn: {
            id: "turn_active_dm",
            threadId: "th_dm_peer",
            memberSessionId: "ms_dm",
            agentProfileId: "ag_peer",
            triggerMessageId: "msg_dm",
            triggerSequence: 1,
            status: "running",
            handedOff: false,
            createdAt: NOW,
          },
        }),
      )
    })
    await waitFor(() => {
      expect(
        (screen.getByTestId("stop-button") as HTMLButtonElement).disabled,
      ).toBe(false)
    })

    // Localized CommandMenu placeholder and emptyText.
    render(
      <CommandMenu
        emptyText={zhCN.noMatches}
        items={[]}
        onClose={() => {}}
        open
        placeholder={zhCN.search}
      />,
    )
    expect(screen.getByPlaceholderText(zhCN.search)).toBeTruthy()
    expect(screen.getByText(zhCN.noMatches)).toBeTruthy()
  })
})

describe("Wave 1 & 2 polish and interactive features", () => {
  it("renders rich Markdown safely with copyable code blocks and rejects javascript links", async () => {
    const writeText = vi.fn(async () => {})
    const originalClipboard = navigator.clipboard
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })
    try {
      const md = [
        "| Col | Val |",
        "| --- | --- |",
        "| A | *hi* |",
        "",
        "> quoted note",
        "",
        "Safe [docs](https://example.com) and bad [xss](javascript:alert(1)).",
        "",
        "```ts",
        "const ok = true",
        "```",
      ].join("\n")

      const { container } = render(
        <div>
          {renderMarkdown(md, [], "rich", { copy: en.copy, copied: en.copied })}
        </div>,
      )

      expect(container.querySelector("table th")?.textContent).toBe("Col")
      expect(container.querySelector("table td em")?.textContent).toBe("hi")
      expect(container.querySelector("blockquote")?.textContent).toContain(
        "quoted note",
      )
      const links = [...container.querySelectorAll("a")]
      expect(links).toHaveLength(1)
      expect(links[0].getAttribute("href")).toBe("https://example.com")
      expect(links[0].getAttribute("rel")).toBe("noopener noreferrer")
      expect(container.textContent).toContain("[xss](javascript:alert(1))")

      const copyBtn = screen.getByTestId("code-copy-btn")
      fireEvent.click(copyBtn)
      expect(writeText).toHaveBeenCalledWith("const ok = true")
      await waitFor(() => {
        expect(copyBtn.textContent).toBe(en.copied)
      })
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      })
    }
  })

  it("renders ThinkingBlock, expandable tool details, tokens, copy, retry and auth hint in TurnStream", async () => {
    const writeText = vi.fn(async () => {})
    const originalClipboard = navigator.clipboard
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })
    try {
      const stores = createWorkbenchStores()
      seedStores(stores, { channelKind: "channel" })
      stores.turn.set(() => [
        {
          id: "turn_run",
          threadId: "th_1",
          memberSessionId: "ms_1",
          agentProfileId: "ag_1",
          triggerMessageId: "msg_1",
          triggerSequence: 1,
          status: "running",
          handedOff: false,
          tokenUsage: { inputTokens: 1200, outputTokens: 300 },
          createdAt: NOW,
        },
        {
          id: "turn_fail",
          threadId: "th_1",
          memberSessionId: "ms_1",
          agentProfileId: "ag_1",
          triggerMessageId: "msg_1",
          triggerSequence: 1,
          status: "failed",
          handedOff: false,
          createdAt: NOW,
        },
      ])
      stores.turnEvent.set(() => [
        {
          id: "ev_think",
          turnId: "turn_run",
          sequence: 1,
          kind: "thinking",
          payload: { content: { text: "Tracing imports" } },
          createdAt: NOW,
        },
        {
          id: "ev_tc",
          turnId: "turn_run",
          sequence: 2,
          kind: "tool_call",
          payload: {
            toolCallId: "tc_detail",
            title: "bash",
            status: "in_progress",
            rawInput: { command: "pnpm test" },
          },
          createdAt: NOW,
        },
        {
          id: "ev_tr",
          turnId: "turn_run",
          sequence: 3,
          kind: "tool_result",
          payload: {
            toolCallId: "tc_detail",
            status: "completed",
            content: [{ content: { text: "PASS 10 tests" } }],
          },
          createdAt: NOW,
        },
        {
          id: "ev_err",
          turnId: "turn_fail",
          sequence: 1,
          kind: "error",
          payload: { message: "Unauthorized: missing API key" },
          createdAt: NOW,
        },
      ])

      const client = mockClient()
      renderApp(
        stores,
        client,
        <TurnStream gates={[]} threadId="th_1" workspaceId="ws_1" />,
      )

      // Running turn expands ThinkingBlock by default.
      expect(
        screen.getByTestId("thinking-block-turn_run").textContent,
      ).toContain("Tracing imports")

      // Expand tool trace and item to inspect rawInputPreview and resultDetail.
      const traceRoot = screen.getByTestId("tool-trace-turn_run")
      fireEvent.click(traceRoot.querySelector("button") as HTMLButtonElement)
      const traceItem = screen.getByTestId("tool-trace-item-tc_detail")
      fireEvent.click(traceItem.querySelector("button") as HTMLButtonElement)
      expect(traceItem.textContent).toContain("pnpm test")
      expect(traceItem.textContent).toContain("PASS 10 tests")

      // Copy message button copies message body and updates label after resolve.
      fireEvent.click(screen.getByTestId("copy-msg-msg_2"))
      expect(writeText).toHaveBeenCalledWith("on it — tracing the bug now")
      await waitFor(() => {
        expect(screen.getByTestId("copy-msg-msg_2").textContent).toBe(en.copied)
      })

      // Failed turn shows auth hint and Retry calls channels.postHumanMessage.
      expect(screen.getByTestId("turn-error-turn_fail")).toBeTruthy()
      expect(screen.getByTestId("turn-turn_fail").textContent).toContain(
        "claude login",
      )
      fireEvent.click(screen.getByTestId("turn-retry-turn_fail"))
      expect(client.call).toHaveBeenCalledWith("channels.postHumanMessage", {
        threadId: "th_1",
        body: "please fix the bug",
        mode: "queue",
      })

      // Completing the running turn collapses ThinkingBlock and shows token pill.
      act(() => {
        stores.turn.set((prev) =>
          prev.map((tr) =>
            tr.id === "turn_run" ? { ...tr, status: "completed" } : tr,
          ),
        )
      })
      await waitFor(() => {
        expect(screen.queryByTestId("thinking-block-turn_run")).toBeNull()
        expect(screen.getByTestId("turn-tokens-turn_run").textContent).toBe(
          en.tokensShort(1200, 300),
        )
      })
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      })
    }
  })

  it("supports member chip insertion, @file and /command autocomplete, and Model/Mode selects in ChatComposer", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    const client = mockClient()
    client.call.mockImplementation(async (method: string) => {
      if (method === "acp.getSessionMeta") {
        return {
          models: {
            currentModelId: "sonnet-4",
            availableModels: [
              { modelId: "sonnet-4", name: "Sonnet 4" },
              { modelId: "opus-4", name: "Opus 4" },
            ],
          },
          modes: {
            currentModeId: "ask",
            availableModes: [
              { id: "ask", name: "Ask" },
              { id: "code", name: "Code" },
            ],
          },
          availableCommands: [
            { name: "review", description: "Review diff" },
            { name: "plan", description: "Plan work" },
          ],
        }
      }
      if (method === "workspace.listFiles") {
        return [{ path: "src/app.ts", name: "app.ts" }]
      }
      if (method === "acp.setSessionConfig") {
        return null
      }
      return {}
    })

    renderApp(
      stores,
      client,
      <ChatComposer
        leadAgentId="ag_1"
        memberAgentIds={["ag_1", "ag_2"]}
        threadId="th_1"
        workspaceId="ws_1"
      />,
    )

    // Model and Mode selects hydrate from acp.getSessionMeta and persist edits.
    await waitFor(() => {
      expect(screen.getByTestId("composer-model-select")).toBeTruthy()
      expect(screen.getByTestId("composer-mode-select")).toBeTruthy()
    })
    expect(
      screen.getByTestId("composer-model-select").getAttribute("data-value"),
    ).toBe("sonnet-4")
    expect(
      screen.getByTestId("composer-mode-select").getAttribute("data-value"),
    ).toBe("ask")
    pickSelectOption("composer-model-select", "opus-4")
    expect(client.call).toHaveBeenCalledWith("acp.setSessionConfig", {
      threadId: "th_1",
      agentProfileId: "ag_1",
      modelId: "opus-4",
    })
    pickSelectOption("composer-mode-select", "code")
    expect(client.call).toHaveBeenCalledWith("acp.setSessionConfig", {
      threadId: "th_1",
      agentProfileId: "ag_1",
      modeId: "code",
    })

    const editor = screen.getByTestId("composer-input") as HTMLElement & {
      value: string
    }
    expect(editor.getAttribute("contenteditable")).toBe("true")
    fireEvent.change(editor, { target: { value: "@" } })
    expect(screen.getByTestId("mention-menu").textContent).toContain(
      "claude-code",
    )
    fireEvent.click(screen.getByRole("option", { name: /codex/ }))
    expect(editor.value).toBe("@codex ")
    expect(
      (await screen.findByText("@codex")).classList.contains("bg-accent-soft"),
    ).toBe(true)

    // @file autocomplete calls workspace.listFiles after debounce.
    fireEvent.change(editor, { target: { value: "@app" } })
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("workspace.listFiles", {
        workspaceId: "ws_1",
        threadId: "th_1",
        query: "app",
        limit: 8,
      })
    })
    const fileOption = await screen.findByRole("option", { name: /app\.ts/ })
    expect(fileOption.textContent?.match(/app\.ts/g)).toHaveLength(1)
    fireEvent.click(fileOption)
    expect(await screen.findByTitle("src/app.ts")).toBeTruthy()
    expect(editor.value).toBe("@src/app.ts ")

    // Slash command autocomplete populates from availableCommands.
    fireEvent.change(editor, { target: { value: "/re" } })
    expect(screen.getByTestId("slash-menu").textContent).toContain("/review")
    fireEvent.click(screen.getByRole("option", { name: /\/review/ }))
    expect(editor.value).toBe("/review ")
  })

  it("filters permission and writable modes out of composer-mode-select when target agent is readonly", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    stores.applyEnvelope(
      envelope("agent_profile.added", {
        agentProfile: {
          id: "ag_ro",
          workspaceId: "ws_1",
          name: "reviewer",
          providerId: "claude-code",
          permissionPolicy: "readonly",
          createdAt: NOW,
        },
      }),
    )
    const client = mockClient()
    let modeSet: Array<{ id: string; name: string }> = [
      { id: "build", name: "Build" },
      { id: "auto", name: "Auto" },
      { id: "bypassPermissions", name: "Bypass Permissions" },
      { id: "read-only", name: "Read Only" },
      { id: "full-access", name: "Full Access" },
      { id: "yolo", name: "Yolo" },
      { id: "plan", name: "Plan" },
      { id: "ask-only", name: "Ask Only" },
    ]
    client.call.mockImplementation(async (method: string) => {
      if (method === "acp.getSessionMeta") {
        return {
          modes: {
            currentModeId: "build",
            availableModes: modeSet,
          },
        }
      }
      return {}
    })

    const first = renderApp(
      stores,
      client,
      <ChatComposer
        leadAgentId="ag_ro"
        memberAgentIds={["ag_ro", "ag_1"]}
        threadId="th_1"
        workspaceId="ws_1"
      />,
    )

    await waitFor(() => {
      const select = screen.getByTestId(
        "composer-mode-select",
      ) as HTMLButtonElement
      expect(select.getAttribute("data-value")).toBe("plan")
      expect(select.disabled).toBe(false)
    })
    fireEvent.click(screen.getByTestId("composer-mode-select"))
    const optionValues = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ).map((opt) => opt.getAttribute("data-value"))
    expect(optionValues).toEqual(["plan", "ask-only"])
    first.unmount()

    // Single remaining pure readonly mode disables the selector.
    modeSet = [
      { id: "build", name: "Build" },
      { id: "read-only", name: "Read Only" },
      { id: "plan", name: "Plan" },
    ]
    const second = renderApp(
      stores,
      client,
      <ChatComposer
        leadAgentId="ag_ro"
        memberAgentIds={["ag_ro"]}
        threadId="th_1"
        workspaceId="ws_1"
      />,
    )
    await waitFor(() => {
      const select = screen.getByTestId(
        "composer-mode-select",
      ) as HTMLButtonElement
      expect(select.getAttribute("data-value")).toBe("plan")
      expect(select.textContent).toContain("Plan")
      expect(select.disabled).toBe(true)
    })
    fireEvent.click(screen.getByTestId("composer-mode-select"))
    expect(document.body.querySelector('[role="listbox"]')).toBeNull()
    second.unmount()

    // Zero remaining readonly interaction modes hides the selector.
    modeSet = [
      { id: "build", name: "Build" },
      { id: "auto", name: "Auto" },
      { id: "read-only", name: "Read Only" },
      { id: "full-access", name: "Full Access" },
      { id: "yolo", name: "Yolo" },
    ]
    client.call.mockClear()
    renderApp(
      stores,
      client,
      <ChatComposer
        leadAgentId="ag_ro"
        memberAgentIds={["ag_ro"]}
        threadId="th_1"
        workspaceId="ws_1"
      />,
    )
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("acp.getSessionMeta", {
        threadId: "th_1",
        agentProfileId: "ag_ro",
        hydrate: true,
      })
    })
    expect(screen.queryByTestId("composer-mode-select")).toBeNull()
  })

  it("parses multi-file diffs, toggles per-file cards, and refreshes in DiffDrawer", async () => {
    const sampleDiff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1,2 @@",
      "-oldA",
      "+newA",
      "+extraA",
      "diff --git a/src/b.ts b/src/b.ts",
      "--- a/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -1 +1 @@",
      "-oldB",
      "+newB",
    ].join("\n")

    const parsed = parseDiffFiles(sampleDiff)
    expect(parsed).toHaveLength(2)
    expect(parsed[0]).toMatchObject({ path: "src/a.ts", added: 2, removed: 1 })
    expect(parsed[1]).toMatchObject({ path: "src/b.ts", added: 1, removed: 1 })

    const client = mockClient()
    let calls = 0
    client.call.mockImplementation(async (method: string) => {
      if (method === "worktree.diff") {
        calls += 1
        return sampleDiff
      }
      return {}
    })
    const stores = createWorkbenchStores()
    renderApp(
      stores,
      client,
      <DiffDrawer
        embedded
        onClose={() => {}}
        title="wt"
        worktreePath="/tmp/demo"
      />,
    )

    await waitFor(() => {
      expect(screen.getByText("src/a.ts")).toBeTruthy()
      expect(screen.getByText("src/b.ts")).toBeTruthy()
    })
    const fileBtn = screen.getByRole("button", { name: /src\/a\.ts/ })
    expect(fileBtn.getAttribute("aria-expanded")).toBe("true")
    fireEvent.click(fileBtn)
    expect(fileBtn.getAttribute("aria-expanded")).toBe("false")
    expect(screen.queryByText("+extraA")).toBeNull()

    fireEvent.click(screen.getByTestId("diff-refresh"))
    await waitFor(() => {
      expect(calls).toBe(2)
      expect(
        screen
          .getByRole("button", { name: /src\/a\.ts/ })
          .getAttribute("aria-expanded"),
      ).toBe("false")
    })
  })

  it("renders DmView multi-thread tabs and forks threads from ChannelThreadView", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    stores.applyEnvelope(
      envelope("channel.created", {
        channel: {
          id: "ch_dm",
          workspaceId: "ws_1",
          kind: "dm",
          name: "dm-claude",
          leadAgentId: "ag_1",
          memberAgentIds: ["ag_1"],
          maxAutoHops: 5,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_dm_1",
          channelId: "ch_dm",
          workspaceId: "ws_1",
          title: "First DM",
          createdAt: "2026-12-24T00:00:00.000Z",
        },
      }),
    )
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_dm_2",
          channelId: "ch_dm",
          workspaceId: "ws_1",
          title: "Second DM",
          createdAt: "2026-12-24T00:01:00.000Z",
        },
      }),
    )
    stores.turn.set(() => [
      {
        id: "turn_done",
        threadId: "th_1",
        memberSessionId: "ms_1",
        agentProfileId: "ag_1",
        triggerMessageId: "msg_1",
        triggerSequence: 1,
        status: "completed",
        handedOff: false,
        createdAt: NOW,
        completedAt: NOW,
      },
    ])

    const nav = new NavService(stores)
    const client = mockClient()
    client.call.mockImplementation(async (method: string) => {
      if (method === "thread.fork") {
        return {
          thread: {
            id: "th_forked",
            channelId: "ch_1",
            workspaceId: "ws_1",
            title: "Forked thread",
            createdAt: NOW,
          },
        }
      }
      return {}
    })

    const dmRender = render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <DmView channelId="ch_dm" threadId="th_dm_2" />
      </AppProvider>,
    )
    fireEvent.click(screen.getByTestId("thread-tab-th_dm_1"))
    expect(nav.route.getSnapshot()).toEqual({
      kind: "dm",
      channelId: "ch_dm",
      threadId: "th_dm_1",
    })
    dmRender.unmount()

    render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <ChannelThreadView channelId="ch_1" threadId="th_1" />
      </AppProvider>,
    )
    fireEvent.click(screen.getByTestId("fork-thread-button"))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("thread.fork", {
        threadId: "th_1",
        forkFromTurnId: "turn_done",
      })
      expect(nav.route.getSnapshot()).toEqual({
        kind: "channel",
        channelId: "ch_1",
        threadId: "th_forked",
      })
      expect(
        stores.thread.getSnapshot().some((th) => th.id === "th_forked"),
      ).toBe(true)
    })
  })

  it("browses directories with DirectoryPicker and allows closing CreateProjectModal on workspace error", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    const onClose = vi.fn()
    const client = mockClient()
    client.call.mockImplementation(async (method: string, params: unknown) => {
      if (method === "fs.listDirs") {
        const p = (params as { path?: string } | undefined)?.path
        if (p === "/Users/dev/my-repo") {
          return {
            currentPath: "/Users/dev/my-repo",
            parentPath: "/Users/dev",
            exists: true,
            dirs: [],
          }
        }
        return {
          currentPath: "/Users/dev",
          parentPath: "/Users",
          exists: true,
          dirs: [
            { name: "my-repo", path: "/Users/dev/my-repo", isGit: true },
            { name: "docs", path: "/Users/dev/docs", isGit: false },
          ],
        }
      }
      if (method === "workspace.create") {
        throw new Error("workspace setup failed")
      }
      return {}
    })

    renderApp(stores, client, <CreateProjectModal onClose={onClose} />)
    fireEvent.click(screen.getByTestId("dir-picker-browse"))
    await waitFor(() => {
      expect(screen.getByTestId("dir-picker-panel")).toBeTruthy()
      expect(screen.getByTestId("dir-picker-up")).toBeTruthy()
    })

    const repoBtn = screen.getByTestId("dir-entry-my-repo")
    expect(repoBtn.textContent).toContain(en.gitRepo)
    expect(screen.getByTestId("dir-entry-docs").textContent).not.toContain(
      en.gitRepo,
    )

    fireEvent.click(repoBtn)
    expect(
      (screen.getByTestId("create-project-path") as HTMLInputElement).value,
    ).toBe("/Users/dev/my-repo")
    expect(
      (screen.getByTestId("create-project-name") as HTMLInputElement).value,
    ).toBe("my-repo")
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("fs.listDirs", {
        path: "/Users/dev/my-repo",
      })
      expect(screen.getByTestId("dir-picker-panel").textContent).toContain(
        en.noSubdirs,
      )
    })

    fireEvent.submit(screen.getByTestId("create-project-modal"))
    await waitFor(() => {
      expect(screen.getByTestId("create-project-modal").textContent).toContain(
        "workspace setup failed",
      )
    })
    fireEvent.keyDown(window, { key: "Escape" })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("removes window drag listeners when ResizableInspector unmounts mid-drag", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    const client = mockClient()

    // Unmounting ResizableInspector mid-drag removes window drag listeners.
    const removeSpy = vi.spyOn(window, "removeEventListener")
    try {
      const inspRender = renderApp(
        stores,
        client,
        <ResizableInspector
          inspector={{
            kind: "diff",
            worktreePath: "/tmp/demo",
            title: "demo",
            threadId: "th_1",
            workspaceId: "ws_1",
            channelId: "ch_1",
          }}
          onClose={() => {}}
        />,
      )
      fireEvent.mouseDown(screen.getByTestId("inspector-resize-handle"), {
        clientX: 400,
      })
      inspRender.unmount()
      expect(removeSpy).toHaveBeenCalledWith("mousemove", expect.any(Function))
      expect(removeSpy).toHaveBeenCalledWith("mouseup", expect.any(Function))
    } finally {
      removeSpy.mockRestore()
    }
  })

  it("preserves sibling worktree statuses on removal and respects isCurrent before gate.listPending", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    stores.worktree.set(() => [
      {
        id: "wt_a",
        workspaceId: "ws_1",
        repoPath: "/tmp/demo",
        path: "/tmp/demo/.heph/wt_a",
        branch: "heph/a",
        status: "active",
        createdAt: NOW,
      },
      {
        id: "wt_b",
        workspaceId: "ws_1",
        repoPath: "/tmp/demo",
        path: "/tmp/demo/.heph/wt_b",
        branch: "heph/b",
        status: "active",
        createdAt: NOW,
      },
    ])
    const statusCalls: string[] = []
    const client = mockClient()
    client.call.mockImplementation(async (method: string, params: unknown) => {
      if (method === "worktree.status") {
        const { worktreeId } = params as { worktreeId: string }
        statusCalls.push(worktreeId)
        return {
          worktreeId,
          path: `/tmp/demo/.heph/${worktreeId}`,
          branch: `heph/${worktreeId}`,
          dirty: worktreeId === "wt_b",
          changedFiles: worktreeId === "wt_b" ? 2 : 0,
          activeTurns: 0,
          isGit: true,
        }
      }
      if (method === "worktree.remove") {
        return { ok: true }
      }
      return {}
    })

    renderApp(stores, client, <SettingsWorkspacesView />)
    await waitFor(() => {
      expect(statusCalls).toEqual(["wt_a", "wt_b"])
    })
    fireEvent.click(screen.getByTestId("worktree-remove-wt_a"))
    await waitFor(() => {
      expect(screen.queryByTestId("worktree-row-wt_a")).toBeNull()
    })
    // Removing wt_a must not re-fetch wt_b status.
    expect(statusCalls).toEqual(["wt_a", "wt_b"])

    // Explicit Refresh clears dirty confirmation banner and re-fetches wt_b.
    fireEvent.click(screen.getByTestId("worktree-remove-wt_b"))
    expect(screen.getByTestId("worktree-confirm-wt_b")).toBeTruthy()
    fireEvent.click(screen.getByTestId("worktrees-refresh"))
    await waitFor(() => {
      expect(screen.queryByTestId("worktree-confirm-wt_b")).toBeNull()
      expect(statusCalls).toEqual(["wt_a", "wt_b", "wt_b"])
    })

    // hydration.ts skips gate.listPending when isCurrent() turns false after gate.list fails.
    let current = true
    const hydClient = mockClient()
    hydClient.call.mockImplementation(async (method: string) => {
      if (method === "gate.list") {
        current = false
        throw new Error("unsupported")
      }
      return []
    })
    await hydrateStores(hydClient, createWorkbenchStores(), () => current)
    expect(hydClient.call).not.toHaveBeenCalledWith(
      "gate.listPending",
      expect.anything(),
    )
  })

  it("handles review-fix regressions across diff parsing, markdown tables, composer rollback, and TurnStream retry", async () => {
    // Quoted git paths with spaces and ++ / -- lines inside hunk bodies.
    const trickyDiff = [
      'diff --git "a/src/my file.ts" "b/src/my file.ts"',
      '--- "a/src/my file.ts"',
      '+++ "b/src/my file.ts"',
      "@@ -1,2 +1,2 @@",
      "---oldFlag",
      "+++newFlag",
    ].join("\n")
    expect(parseDiffFiles(trickyDiff)).toMatchObject([
      { path: "src/my file.ts", added: 1, removed: 1 },
    ])

    // Header separator without pipe must not be detected as a GFM table.
    const nonTable = render(
      <div>{renderMarkdown("a | b\n---", [], "non-tbl")}</div>,
    )
    expect(nonTable.container.querySelectorAll("table")).toHaveLength(0)
    nonTable.unmount()

    // ChatComposer rolls back select value and surfaces error when setSessionConfig rejects.
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    const client = mockClient()
    client.call.mockImplementation(async (method: string) => {
      if (method === "acp.getSessionMeta") {
        return {
          models: {
            currentModelId: "sonnet-4",
            availableModels: [
              { modelId: "sonnet-4", name: "Sonnet 4" },
              { modelId: "opus-4", name: "Opus 4" },
            ],
          },
        }
      }
      if (method === "acp.setSessionConfig") {
        throw new Error("model unsupported")
      }
      return {}
    })
    const composerRender = renderApp(
      stores,
      client,
      <ChatComposer
        leadAgentId="ag_1"
        memberAgentIds={["ag_1"]}
        threadId="th_1"
        workspaceId="ws_1"
      />,
    )
    await waitFor(() => {
      expect(
        screen.getByTestId("composer-model-select").getAttribute("data-value"),
      ).toBe("sonnet-4")
    })
    pickSelectOption("composer-model-select", "opus-4")
    await waitFor(() => {
      expect(
        screen.getByTestId("composer-model-select").getAttribute("data-value"),
      ).toBe("sonnet-4")
      expect(screen.getByTestId("composer-error").textContent).toContain(
        "model unsupported",
      )
    })
    composerRender.unmount()

    // TurnStream Retry forwards attachmentArtifactIds and ignores "author" for auth hint.
    const turnStores = createWorkbenchStores()
    seedStores(turnStores, { channelKind: "channel" })
    turnStores.message.set((prev) => [
      ...prev,
      {
        id: "msg_att",
        threadId: "th_1",
        sequence: 3,
        authorType: "human",
        authorLabel: "human",
        body: "check image",
        artifactIds: ["art_img_1"],
        hopCount: 0,
        createdAt: NOW,
      },
    ])
    turnStores.turn.set(() => [
      {
        id: "turn_author_fail",
        threadId: "th_1",
        memberSessionId: "ms_1",
        agentProfileId: "ag_1",
        triggerMessageId: "msg_att",
        triggerSequence: 3,
        status: "failed",
        handedOff: false,
        createdAt: NOW,
      },
    ])
    turnStores.turnEvent.set(() => [
      {
        id: "ev_author",
        turnId: "turn_author_fail",
        sequence: 1,
        kind: "error",
        payload: { message: "Invalid author field" },
        createdAt: NOW,
      },
    ])
    const turnClient = mockClient()
    renderApp(
      turnStores,
      turnClient,
      <TurnStream gates={[]} threadId="th_1" workspaceId="ws_1" />,
    )
    expect(
      screen.getByTestId("turn-turn_author_fail").textContent,
    ).not.toContain("claude login")
    fireEvent.click(screen.getByTestId("turn-retry-turn_author_fail"))
    expect(turnClient.call).toHaveBeenCalledWith("channels.postHumanMessage", {
      threadId: "th_1",
      body: "check image",
      mode: "queue",
      attachmentArtifactIds: ["art_img_1"],
    })
  })
})

function InspectorProbe() {
  const { inspector } = useApp()
  return <div data-testid="inspector-probe">{JSON.stringify(inspector)}</div>
}

function BottomTerminalProbe() {
  const { bottomTerminal } = useApp()
  return (
    <div data-testid="bottom-terminal-probe">
      {JSON.stringify(bottomTerminal)}
    </div>
  )
}

describe("Subagent delegation UI (Wave 3B)", () => {
  function seedSubagentStores(
    stores: ReturnType<typeof createWorkbenchStores>,
  ) {
    seedStores(stores, { channelKind: "channel", withWorktree: true })
    stores.applyEnvelope(
      envelope("worktree.created", {
        worktree: {
          id: "wt_child",
          workspaceId: "ws_1",
          repoPath: "/tmp/demo",
          path: "/tmp/demo/.heph/wt-child",
          branch: "heph/child",
          status: "active",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_sub_1",
          channelId: "ch_1",
          workspaceId: "ws_1",
          parentThreadId: "th_1",
          relationshipToParent: "subagent",
          title: "Fix flaky test",
          worktreeId: "wt_child",
          createdAt: NOW,
        },
      }),
    )
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_fork_1",
          channelId: "ch_1",
          workspaceId: "ws_1",
          parentThreadId: "th_1",
          relationshipToParent: "fork",
          title: "Explored alt approach",
          createdAt: NOW,
        },
      }),
    )
    stores.delegatedTask.set(() => [
      {
        id: "dt_wt",
        workspaceId: "ws_1",
        parentThreadId: "th_1",
        parentTurnId: "turn_1",
        childThreadId: "th_sub_1",
        targetAgentProfileId: "ag_2",
        title: "Fix flaky test",
        prompt: "Stabilize timer test",
        isolation: "worktree",
        mode: "async",
        status: "running",
        completionWake: "always",
        permissionPolicy: "accept_edits",
        worktreeId: "wt_child",
        handoffVersion: 1,
        createdAt: "2026-12-24T00:00:01.000Z",
        updatedAt: "2026-12-24T00:00:02.000Z",
      },
      {
        id: "dt_shared",
        workspaceId: "ws_1",
        parentThreadId: "th_1",
        childThreadId: "th_sub_2",
        targetAgentProfileId: "ag_2",
        title: "Audit docs",
        prompt: "Check docs consistency",
        isolation: "shared",
        mode: "async",
        status: "waiting_question",
        completionWake: "always",
        permissionPolicy: "ask",
        handoffVersion: 1,
        createdAt: "2026-12-24T00:00:03.000Z",
        updatedAt: "2026-12-24T00:00:04.000Z",
      },
    ])
  }

  it("renders DelegatedTaskRows with avatar, wt/ vs shared chips, status badges, Open inspector action, and Cancel RPC", async () => {
    const stores = createWorkbenchStores()
    seedSubagentStores(stores)
    const client = mockClient()
    client.call.mockResolvedValue({ status: "cancelled" })

    renderApp(
      stores,
      client,
      <>
        <DelegatedTaskRows
          channelId="ch_1"
          tasks={stores.delegatedTask.getSnapshot()}
        />
        <InspectorProbe />
      </>,
    )

    const wtRow = screen.getByTestId("delegated-task-row-dt_wt")
    expect(wtRow.textContent).toContain("Fix flaky test")
    expect(wtRow.textContent).toContain("wt/wt-child")
    expect(wtRow.textContent).toContain(en.running)
    expect(wtRow.querySelector('[data-testid="agent-avatar"]')).toBeTruthy()
    expect(screen.getByTestId("delegated-task-diff-dt_wt")).toBeTruthy()

    const sharedRow = screen.getByTestId("delegated-task-row-dt_shared")
    expect(sharedRow.textContent).toContain("Audit docs")
    expect(sharedRow.textContent).toContain(en.sharedCheckout)
    expect(sharedRow.textContent).toContain(en.waitingQuestion)
    expect(screen.queryByTestId("delegated-task-diff-dt_shared")).toBeNull()

    fireEvent.click(screen.getByTestId("delegated-task-open-dt_wt"))
    expect(screen.getByTestId("inspector-probe").textContent).toContain(
      '"kind":"subagent"',
    )
    expect(screen.getByTestId("inspector-probe").textContent).toContain(
      '"worktreePath":"/tmp/demo/.heph/wt-child"',
    )

    fireEvent.click(screen.getByTestId("delegated-task-cancel-dt_shared"))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("delegation.cancel", {
        taskId: "dt_shared",
      })
    })
  })

  const approval = {
    id: "g_main",
    workspaceId: "ws_1",
    threadId: "th_1",
    kind: "permission",
    status: "pending",
    title: "Run pnpm test",
    payload: {
      request: {
        intent: "execute",
        title: "Run tests",
        raw: { toolCall: { rawInput: { command: "pnpm test --silent" } } },
      },
    },
    createdAt: NOW,
  } as const

  it.each(["resolved", "cancelled"] as const)(
    "removes a direct approval when %s",
    (status) => {
      const stores = createWorkbenchStores()
      seedStores(stores, { channelKind: "channel" })
      stores.gate.set(() => [approval])
      renderApp(stores, mockClient(), <WorkbenchShell />)
      fireEvent.click(screen.getByTestId("nav-channel-ch_1"))
      expect(screen.getByTestId("approval-card-g_main").textContent).toContain(
        "pnpm test --silent",
      )
      act(() =>
        stores.applyEnvelope(
          status === "cancelled"
            ? envelope("gate.cancelled", { gateId: approval.id })
            : envelope("gate.resolved", {
                gate: {
                  ...approval,
                  status,
                  resolution: { outcome: "approved" },
                  resolvedAt: NOW,
                },
              }),
        ),
      )
      expect(screen.queryByTestId("approval-card-g_main")).toBeNull()
      expect(screen.queryByTestId("gate-resolved-notice")).toBeNull()
      expect(document.body.textContent).not.toContain("Permission approved")
    },
  )

  it("shows the request title once and locks all actions during resolution", async () => {
    const stores = createWorkbenchStores()
    stores.gate.set(() => [
      { ...approval, title: "Agent permission: Run tests" },
    ])
    const client = mockClient()
    let fail!: () => void
    client.call.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = () => reject(new Error("offline"))
        }),
    )
    renderApp(stores, client, <PendingApprovalDock threadId="th_1" />)
    expect(
      screen
        .getByTestId("approval-card-g_main")
        .textContent?.match(/Run tests/g),
    ).toHaveLength(1)
    const buttons = ["approve", "deny", "cancel"].map(
      (action) => screen.getByTestId(`approval-${action}`) as HTMLButtonElement,
    )
    fireEvent.click(screen.getByTestId("approval-approve"))
    expect(client.call).toHaveBeenCalledWith("gate.resolve", {
      gateId: approval.id,
      resolution: { outcome: "approved" },
    })
    expect(buttons.every((button) => button.disabled)).toBe(true)
    fail()
    await waitFor(() =>
      expect(buttons.every((button) => !button.disabled)).toBe(true),
    )
  })

  it.each([
    ["approved", "rejected"],
    ["allow_once", "reject_once"],
    ["allow_always", "reject_always"],
  ])(
    "keeps matched and unmatched permission decisions inside the expanded tool trace (%s, %s)",
    (allow, reject) => {
      const stores = createWorkbenchStores()
      seedStores(stores, { channelKind: "channel", withToolTrace: true })
      stores.turnEvent.set((events) =>
        events.map((event) => ({
          ...event,
          payload: { toolCallId: "tc_read", kind: "read" },
        })),
      )
      const gate = {
        ...approval,
        status: "resolved",
        turnId: "turn_1",
        resolution: { outcome: allow },
        resolvedAt: NOW,
      } as const
      renderApp(
        stores,
        mockClient(),
        <TurnStream
          threadId="th_1"
          gates={[
            {
              ...gate,
              payload: {
                request: { raw: { toolCall: { toolCallId: "tc_read" } } },
              },
            },
            {
              ...gate,
              id: "g_other",
              payload: { tool_call_id: "tc_other" },
              resolution: { outcome: reject },
            },
            {
              ...gate,
              id: "g_cancel",
              status: "cancelled",
              resolution: undefined,
            },
          ]}
        />,
      )
      const trace = within(screen.getByTestId("tool-trace-turn_1"))
      fireEvent.click(trace.getByRole("button"))
      const row = within(trace.getByTestId("tool-trace-item-tc_read"))
      expect(
        row.getByTestId("tool-approval-chip-g_main").textContent,
      ).toContain(en.approved)
      expect(row.queryByTestId("tool-approval-chip-g_other")).toBeNull()
      expect(
        trace.getByTestId("tool-approval-chip-g_other").textContent,
      ).toContain(en.denied)
      expect(
        trace.getByTestId("tool-approval-chip-g_cancel").textContent,
      ).toContain(en.cancelled)
    },
  )

  it("counts nested tasks once even when a cycle points back to the root", () => {
    const stores = createWorkbenchStores()
    seedSubagentStores(stores)
    const [child, sibling] = stores.delegatedTask.getSnapshot()
    if (!child || !sibling) throw new Error("Missing task fixtures")
    const grandchild = {
      ...child,
      id: "nested",
      parentThreadId: child.childThreadId,
      childThreadId: "nested_thread",
    }
    const cycle = {
      ...child,
      id: "cycle",
      parentThreadId: grandchild.childThreadId,
      childThreadId: "th_1",
    }
    const tasks = [grandchild, child, cycle, sibling]
    expect(collectDescendantTasks("th_1", tasks)).toEqual([
      child,
      sibling,
      grandchild,
    ])
    expect(collectDescendantTasks("", tasks)).toEqual([])
    expect(
      threadSubagentSummary(
        "th_1",
        tasks,
        [{ ...approval, threadId: grandchild.childThreadId }],
        [],
      ),
    ).toEqual({ runningCount: 3, hasNeedsYou: true })
  })

  it("opens a grandchild approval from the root and clears ancestor warnings on resolution", () => {
    const stores = createWorkbenchStores()
    seedSubagentStores(stores)
    stores.delegatedTask.set((tasks) =>
      tasks.map((task) =>
        task.id === "dt_shared"
          ? { ...task, parentThreadId: "th_sub_1", status: "running" }
          : task,
      ),
    )
    stores.applyEnvelope(
      envelope("thread.created", {
        thread: {
          id: "th_sub_2",
          parentThreadId: "th_sub_1",
          channelId: "ch_1",
          workspaceId: "ws_1",
          relationshipToParent: "subagent",
          title: "Audit docs",
          createdAt: NOW,
        },
      }),
    )
    const gate = { ...approval, threadId: "th_sub_2" }
    stores.gate.set(() => [gate])
    renderApp(stores, mockClient(), <WorkbenchShell />)
    fireEvent.click(screen.getByTestId("nav-channel-ch_1"))
    const dot = () =>
      screen
        .getByTestId("running-subagents-pill")
        .querySelector("[aria-hidden]")
        ?.getAttribute("style")
    expect(dot()).toContain("--status-warn-dot")
    expect(
      screen.getByTestId("delegated-task-awaiting-approval-dt_wt").textContent,
    ).toContain(en.awaitingApproval)
    fireEvent.click(screen.getByTestId("bubbled-gate-open-g_main"))
    expect(screen.getByTestId("subagent-drawer").textContent).toContain(
      "Audit docs",
    )
    act(() =>
      stores.applyEnvelope(
        envelope("gate.resolved", {
          gate: {
            ...gate,
            status: "resolved",
            resolution: { outcome: "approved" },
            resolvedAt: NOW,
          },
        }),
      ),
    )
    expect(screen.queryByTestId("bubbled-gate-g_main")).toBeNull()
    expect(
      screen.queryByTestId("delegated-task-awaiting-approval-dt_wt"),
    ).toBeNull()
    expect(
      screen.getByTestId("delegated-task-row-dt_wt").textContent,
    ).toContain(en.running)
    expect(dot()).toContain("--status-run-dot")
  })

  it("bubbles child DecisionGates with subagent pill and answers delegated questions inline while guarding CJK IME Enter", async () => {
    const stores = createWorkbenchStores()
    seedSubagentStores(stores)
    stores.delegatedQuestion.set(() => [
      {
        id: "dq_sub",
        workspaceId: "ws_1",
        taskId: "dt_wt",
        parentThreadId: "th_1",
        childThreadId: "th_sub_1",
        question: "Use fake timers or real timeout?",
        options: ["fake-timers"],
        status: "pending",
        createdAt: NOW,
      },
    ])
    const client = mockClient()
    client.call.mockResolvedValue({})

    stores.gate.set(() => [
      { ...approval, id: "g_child", threadId: "th_sub_1" },
    ])
    const parentRender = renderApp(
      stores,
      client,
      <>
        <TurnStream
          channelId="ch_1"
          gates={stores.gate.getSnapshot()}
          threadId="th_1"
          workspaceId="ws_1"
        />
        <PendingApprovalDock threadId="th_1" channelId="ch_1" />
      </>,
    )
    expect(screen.getByTestId("delegated-question-card-dq_sub")).toBeTruthy()
    const pill = screen.getByTestId("bubbled-gate-pill-g_child")
    expect(pill.textContent).toContain("codex")
    expect(pill.textContent).toContain(en.fromSubagent)
    expect(screen.getByTestId("approval-card-g_child").textContent).toContain(
      "Run pnpm test",
    )
    expect(screen.queryByTestId("child-worktree-card-th_fork_1")).toBeNull()
    expect(screen.queryByTestId("child-worktree-card-th_sub_1")).toBeNull()
    parentRender.unmount()
    const shell = renderApp(stores, client, <WorkbenchShell />)
    fireEvent.click(screen.getByTestId("nav-channel-ch_1"))
    const source = screen.getByTestId("bubbled-question-pill-dq_sub")
    expect(source.textContent).toContain("codex")
    expect(source.textContent).toContain(en.fromSubagent)
    fireEvent.click(screen.getByTestId("bubbled-question-open-dq_sub"))
    expect(screen.getByTestId("subagent-drawer").textContent).toContain(
      "Fix flaky test",
    )
    shell.unmount()

    renderApp(
      stores,
      client,
      <>
        <TurnStream threadId="th_sub_1" gates={[]} />
        <PendingApprovalDock compact threadId="th_sub_1" />
      </>,
    )
    const input = screen.getByTestId(
      "delegated-question-input-dq_sub",
    ) as HTMLInputElement
    fireEvent.change(input, { target: { value: "Use fake timers" } })
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })
    fireEvent.keyDown(input, { key: "Enter", isComposing: true })
    fireEvent.keyDown(input, { key: "Process" })
    expect(client.call).not.toHaveBeenCalledWith(
      "delegatedQuestion.resolve",
      expect.anything(),
    )

    fireEvent.click(screen.getByTestId("delegated-question-answer-dq_sub"))
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("delegatedQuestion.resolve", {
        questionId: "dq_sub",
        answer: "Use fake timers",
      })
    })
  })

  it("renders running-subagents-pill, keeps SessionMeta on Lead, and sends mentionedAgentIds excluding code blocks in ChatComposer", async () => {
    const stores = createWorkbenchStores()
    seedSubagentStores(stores)
    const client = mockClient()
    client.call.mockResolvedValue({})

    renderApp(
      stores,
      client,
      <>
        <ChatComposer
          channelId="ch_1"
          leadAgentId="ag_1"
          memberAgentIds={["ag_1", "ag_2"]}
          threadId="th_1"
          workspaceId="ws_1"
        />
        <InspectorProbe />
      </>,
    )

    const pill = screen.getByTestId("running-subagents-pill")
    expect(pill.textContent).toContain(en.subagentsRunning(2))
    fireEvent.click(pill)
    expect(screen.getByTestId("inspector-probe").textContent).toContain(
      '"taskId":"dt_shared"',
    )

    const textarea = screen.getByTestId("composer-input") as HTMLTextAreaElement
    // Only prose @codex should be sent; fenced/inline @codex and Lead @claude excluded.
    client.call.mockClear()
    fireEvent.change(textarea, {
      target: {
        value:
          "```\n@codex in fence\n```\n`@codex` inline and @claude please ask @codex",
      },
    })
    fireEvent.click(screen.getByTestId("composer-send"))

    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith(
        "channels.postHumanMessage",
        expect.objectContaining({
          threadId: "th_1",
          mentionedAgentIds: ["ag_2"],
        }),
      )
    })

    // Code-only mention must omit mentionedAgentIds.
    client.call.mockClear()
    fireEvent.change(textarea, {
      target: { value: "See `@codex` in:\n```\n@codex\n```" },
    })
    fireEvent.click(screen.getByTestId("composer-send"))
    await waitFor(() => {
      const postCall = client.call.mock.calls.find(
        ([method]) => method === "channels.postHumanMessage",
      )
      expect(postCall).toBeTruthy()
      expect(postCall?.[1]).not.toHaveProperty("mentionedAgentIds")
    })
  })

  it("renders SubagentDrawer inside ResizableInspector with Open in main, embedded composer, and clamps maxWidth to 760", () => {
    const stores = createWorkbenchStores()
    seedSubagentStores(stores)
    const client = mockClient()
    client.call.mockResolvedValue({})
    const nav = new NavService(stores)
    nav.setRoute({ kind: "channel", channelId: "ch_1", threadId: "th_1" })
    const onClose = vi.fn()

    render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <ResizableInspector
          inspector={{
            kind: "subagent",
            taskId: "dt_wt",
            childThreadId: "th_sub_1",
            parentThreadId: "th_1",
            title: "Fix flaky test",
            workspaceId: "ws_1",
            channelId: "ch_1",
            worktreePath: "/tmp/demo/.heph/wt-child",
          }}
          onClose={onClose}
        />
      </AppProvider>,
    )

    expect(INSPECTOR_MAX_WIDTH).toBe(760)
    expect(screen.getByRole("tab", { name: en.subagent })).toBeTruthy()
    expect(screen.getByTestId("subagent-drawer")).toBeTruthy()
    const composerInput = screen.getByTestId(
      "composer-input",
    ) as HTMLTextAreaElement
    expect(composerInput.placeholder).toBe(en.directMessageSubagentPlaceholder)

    // Drag past max -> clamps cleanly to 760px.
    const handle = screen.getByTestId("inspector-resize-handle")
    const inspectorEl = screen.getByTestId("resizable-inspector")
    fireEvent.mouseDown(handle, { clientX: 900 })
    fireEvent.mouseMove(window, { clientX: 100 })
    fireEvent.mouseUp(window)
    expect(inspectorEl.getAttribute("data-width")).toBe("760")

    // Open in main navigates to the child thread and closes the drawer.
    fireEvent.click(screen.getByTestId("subagent-open-main"))
    expect(nav.route.getSnapshot()).toEqual({
      kind: "channel",
      channelId: "ch_1",
      threadId: "th_sub_1",
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("clears embedded ChatComposer draft when switching ResizableInspector between subagent tasks (H7)", () => {
    const stores = createWorkbenchStores()
    seedSubagentStores(stores)
    const client = mockClient()
    client.call.mockResolvedValue({})
    const nav = new NavService(stores)
    nav.setRoute({ kind: "channel", channelId: "ch_1", threadId: "th_1" })

    const { rerender } = render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <ResizableInspector
          inspector={{
            kind: "subagent",
            taskId: "dt_wt",
            childThreadId: "th_sub_1",
            parentThreadId: "th_1",
            title: "Fix flaky test",
            workspaceId: "ws_1",
            channelId: "ch_1",
            worktreePath: "/tmp/demo/.heph/wt-child",
          }}
          onClose={() => {}}
        />
      </AppProvider>,
    )

    const initialInput = screen.getByTestId(
      "composer-input",
    ) as HTMLTextAreaElement
    fireEvent.change(initialInput, { target: { value: "draft for dt_wt" } })
    expect(initialInput.value).toBe("draft for dt_wt")

    rerender(
      <AppProvider client={client} nav={nav} stores={stores}>
        <ResizableInspector
          inspector={{
            kind: "subagent",
            taskId: "dt_shared",
            childThreadId: "th_sub_2",
            parentThreadId: "th_1",
            title: "Audit docs",
            workspaceId: "ws_1",
            channelId: "ch_1",
          }}
          onClose={() => {}}
        />
      </AppProvider>,
    )

    expect(
      (screen.getByTestId("composer-input") as HTMLTextAreaElement).value,
    ).toBe("")
  })

  it("anchors failed turns directly below their trigger message instead of pinning at the bottom", () => {
    const stores = createWorkbenchStores()
    seedSubagentStores(stores)
    stores.message.set(() => [
      {
        id: "m_1",
        threadId: "th_1",
        sequence: 1,
        authorType: "human",
        authorLabel: "human",
        body: "first prompt",
        hopCount: 0,
        createdAt: "2026-12-26T00:00:06.000Z",
      },
      {
        id: "m_2",
        threadId: "th_1",
        sequence: 2,
        authorType: "human",
        authorLabel: "human",
        body: "second prompt",
        hopCount: 0,
        createdAt: "2026-12-26T00:01:21.000Z",
      },
      {
        id: "m_3",
        threadId: "th_1",
        sequence: 3,
        authorType: "agent",
        authorLabel: "Lead",
        agentProfileId: "ag_1",
        body: "second reply succeeded",
        hopCount: 0,
        createdAt: "2026-12-26T00:01:49.000Z",
      },
    ])
    stores.turn.set(() => [
      {
        id: "tr_fail_1",
        threadId: "th_1",
        memberSessionId: "ms_1",
        agentProfileId: "ag_1",
        triggerMessageId: "m_1",
        triggerSequence: 1,
        status: "failed",
        handedOff: false,
        createdAt: "2026-12-26T00:00:06.100Z",
        completedAt: "2026-12-26T00:00:22.000Z",
      },
      {
        id: "tr_ok_2",
        threadId: "th_1",
        memberSessionId: "ms_1",
        agentProfileId: "ag_1",
        triggerMessageId: "m_2",
        triggerSequence: 2,
        status: "completed",
        completedReply: "second reply succeeded",
        handedOff: false,
        createdAt: "2026-12-26T00:01:21.100Z",
        completedAt: "2026-12-26T00:01:49.000Z",
      },
    ])
    stores.turnEvent.set(() => [
      {
        id: "ev_err",
        turnId: "tr_fail_1",
        sequence: 1,
        kind: "error",
        payload: { message: "ACP connection closed" },
        createdAt: "2026-12-26T00:00:22.000Z",
      },
    ])
    const client = mockClient()
    const nav = new NavService(stores)

    render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <TurnStream
          channelId="ch_1"
          gates={[]}
          leadAgentId="ag_1"
          threadId="th_1"
          workspaceId="ws_1"
        />
      </AppProvider>,
    )

    const m1El = screen.getByTestId("human-msg-m_1")
    const failEl = screen.getByTestId("turn-tr_fail_1")
    const m2El = screen.getByTestId("human-msg-m_2")
    const okEl = screen.getByTestId("turn-tr_ok_2")

    // Exact chronological order: m_1 -> tr_fail_1 -> m_2 -> tr_ok_2.
    expect(
      m1El.compareDocumentPosition(failEl) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      failEl.compareDocumentPosition(m2El) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      m2El.compareDocumentPosition(okEl) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it("renders file:// Markdown links as clean file chips with full path tooltip", () => {
    const { container } = render(
      <div>
        {renderMarkdown(
          "See [config.py](file:///Users/demo/project/config.py#L10-L20) and [docs](https://example.com).",
          [],
          "md-file",
        )}
      </div>,
    )
    const fileChip = screen.getByTestId("md-file-link")
    expect(fileChip.textContent).toBe("config.py")
    expect(fileChip.getAttribute("title")).toBe(
      "/Users/demo/project/config.py#L10-L20",
    )
    expect(container.textContent).not.toContain("file:///")
    const webLink = container.querySelector("a[href='https://example.com']")
    expect(webLink?.textContent).toBe("docs")
  })

  it("renders thought_level config selector in ChatComposer and updates via acp.setSessionConfig", async () => {
    const stores = createWorkbenchStores()
    seedSubagentStores(stores)
    const client = mockClient()
    const meta = {
      providerId: "antigravity",
      handleId: "acp_1",
      acpSessionId: "sess_1",
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gemini-4-neon",
          options: [{ value: "gemini-4-neon", name: "Gemini Neon" }],
        },
        {
          id: "thought_level",
          name: "Thinking Level",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ],
        },
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Default" }],
        },
      ],
    }
    client.call.mockImplementation(async (method: string) => {
      if (method === "acp.getSessionMeta") return meta
      if (method === "acp.setSessionConfig") {
        return {
          ...meta,
          configOptions: meta.configOptions.map((o) =>
            o.id === "thought_level" ? { ...o, currentValue: "xhigh" } : o,
          ),
        }
      }
      return {}
    })
    const nav = new NavService(stores)

    render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <ChatComposer
          channelId="ch_1"
          leadAgentId="ag_1"
          memberAgentIds={["ag_1"]}
          threadId="th_1"
          workspaceId="ws_1"
        />
      </AppProvider>,
    )

    const thoughtSelect = await screen.findByTestId("composer-thought-select")
    expect(thoughtSelect.getAttribute("data-value")).toBe("high")

    pickSelectOption("composer-thought-select", "xhigh")
    await waitFor(() => {
      expect(client.call).toHaveBeenCalledWith("acp.setSessionConfig", {
        threadId: "th_1",
        agentProfileId: "ag_1",
        configId: "thought_level",
        value: "xhigh",
      })
    })
  })

  it("labels SubagentDrawer turns and composer as Subagent and collapses [handoff v1] bundles", () => {
    const stores = createWorkbenchStores()
    seedSubagentStores(stores)
    stores.message.set(() => [
      {
        id: "m_handoff",
        threadId: "th_sub_1",
        sequence: 1,
        authorType: "system",
        authorLabel: "Lead",
        body: "[handoff v1]\n\n<owner_request>Check tests</owner_request>\n<task_contract>\ntask: Run flaky spec\n</task_contract>",
        hopCount: 0,
        createdAt: "2026-12-26T00:00:01.000Z",
      },
      {
        id: "m_sub_reply",
        threadId: "th_sub_1",
        sequence: 2,
        authorType: "agent",
        authorLabel: "Worker",
        agentProfileId: "ag_2",
        body: "All green",
        hopCount: 0,
        createdAt: "2026-12-26T00:00:05.000Z",
      },
    ])
    const client = mockClient()
    client.call.mockResolvedValue({})
    const nav = new NavService(stores)

    render(
      <AppProvider client={client} nav={nav} stores={stores}>
        <ResizableInspector
          inspector={{
            kind: "subagent",
            taskId: "dt_wt",
            childThreadId: "th_sub_1",
            parentThreadId: "th_1",
            title: "Fix flaky test",
            workspaceId: "ws_1",
            channelId: "ch_1",
          }}
          onClose={() => {}}
        />
      </AppProvider>,
    )

    const drawer = screen.getByTestId("subagent-drawer")
    // Collapsed by default: raw XML tags are hidden until expanded.
    const handoffCard = screen.getByTestId("handoff-bundle-m_handoff")
    expect(handoffCard.textContent).toContain(en.handoffContext)
    expect(handoffCard.textContent).not.toContain("<owner_request>")
    fireEvent.click(handoffCard.querySelector("button") as HTMLButtonElement)
    expect(handoffCard.textContent).toContain("<owner_request>")

    // Agent turn & embedded composer show Subagent, not Lead.
    const replyEl = screen.getByTestId("agent-msg-m_sub_reply")
    expect(replyEl.textContent).toContain(en.subagent)
    expect(replyEl.textContent).not.toContain(`${en.lead} ·`)
    expect(drawer.textContent).toContain(`${en.subagent} ·`)
    expect(drawer.textContent).not.toContain(`${en.lead} ·`)
  })

  it("displays Main and main verbatim when renaming a conversation", async () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    const client = mockClient()
    client.call.mockImplementation(
      async (method: string, params?: Record<string, unknown>) => {
        if (method === "channel.rename") {
          const existing = stores.channel
            .getSnapshot()
            .find((ch) => ch.id === params?.channelId)
          return { ...existing, name: String(params?.name ?? "") }
        }
        return {}
      },
    )

    renderApp(stores, client, <WorkbenchShell />)
    fireEvent.click(screen.getByTestId("nav-channel-ch_1"))

    // Rename from "claude" -> "Main"
    fireEvent.click(screen.getByTestId("channel-more-ch_1"))
    fireEvent.click(
      screen.getByRole("menuitem", { name: en.renameConversation }),
    )
    const inputMain = screen.getByLabelText(
      en.renameConversation,
    ) as HTMLInputElement
    fireEvent.change(inputMain, { target: { value: "Main" } })
    fireEvent.keyDown(inputMain, { key: "Enter" })
    await waitFor(() => {
      expect(screen.getByTestId("nav-channel-ch_1").textContent).toContain(
        "Main",
      )
    })
    expect(screen.getByRole("banner").textContent).toContain("Main")

    // Rename from "Main" -> "main"
    fireEvent.click(screen.getByTestId("channel-more-ch_1"))
    fireEvent.click(
      screen.getByRole("menuitem", { name: en.renameConversation }),
    )
    const inputLower = screen.getByLabelText(
      en.renameConversation,
    ) as HTMLInputElement
    fireEvent.change(inputLower, { target: { value: "main" } })
    fireEvent.keyDown(inputLower, { key: "Enter" })
    await waitFor(() => {
      expect(screen.getByTestId("nav-channel-ch_1").textContent).toContain(
        "main",
      )
    })
    expect(
      conversationDisplayTitle(
        stores.channel.getSnapshot()[0],
        stores.thread.getSnapshot()[0],
        stores.agent.getSnapshot(),
        en.mainThread,
      ),
    ).toBe("main")
  })

  it.each([false, true])(
    "does not hijack scroll on streaming updates after user scrolls up (compact=%s)",
    (compact) => {
      const stores = createWorkbenchStores()
      seedStores(stores, { channelKind: "channel" })
      stores.turn.set(() => [
        {
          id: "tr_stream",
          threadId: "th_1",
          memberSessionId: "ms_1",
          agentProfileId: "ag_1",
          triggerSequence: 1,
          status: "running",
          handedOff: false,
          createdAt: NOW,
        },
      ])

      const { container } = renderApp(
        stores,
        mockClient(),
        <div
          className="min-h-0 flex-1 overflow-y-auto"
          data-testid="scroll-host"
        >
          <TurnStream compact={compact} gates={[]} threadId="th_1" />
        </div>,
      )
      const host = container.querySelector(
        '[data-testid="scroll-host"]',
      ) as HTMLDivElement
      let currentScrollTop = 1000
      Object.defineProperty(host, "scrollHeight", {
        configurable: true,
        get: () => 1500,
      })
      Object.defineProperty(host, "clientHeight", {
        configurable: true,
        get: () => 500,
      })
      Object.defineProperty(host, "scrollTop", {
        configurable: true,
        get: () => currentScrollTop,
        set: (value: number) => {
          currentScrollTop = value
        },
      })
      host.scrollTo = ((opts?: ScrollToOptions) => {
        if (typeof opts?.top === "number") currentScrollTop = opts.top
      }) as typeof host.scrollTo

      // User wheels upward and scrolls into history.
      fireEvent.wheel(host, { deltaY: -120 })
      currentScrollTop = 200
      fireEvent.scroll(host)

      expect(screen.getByTestId("jump-to-bottom")).toBeTruthy()

      // Streaming turn events arrive: viewport must NOT be yanked back to bottom.
      act(() => {
        stores.applyEnvelope(
          envelope("turn_event.appended", {
            turnEvent: {
              id: "te_stream_1",
              turnId: "tr_stream",
              sequence: 1,
              kind: "text_delta",
              payload: { text: "Streaming chunk 1\n" },
              createdAt: NOW,
            },
          }),
        )
      })
      expect(currentScrollTop).toBe(200)

      // Clicking "Jump to bottom" re-attaches and scrolls down.
      fireEvent.click(screen.getByTestId("jump-to-bottom"))
      expect(currentScrollTop).toBe(1500)
      expect(screen.queryByTestId("jump-to-bottom")).toBeNull()

      // Subsequent streaming update follows bottom again.
      currentScrollTop = 1480
      act(() => {
        stores.applyEnvelope(
          envelope("turn_event.appended", {
            turnEvent: {
              id: "te_stream_2",
              turnId: "tr_stream",
              sequence: 2,
              kind: "text_delta",
              payload: { text: "Streaming chunk 2\n" },
              createdAt: NOW,
            },
          }),
        )
      })
      expect(currentScrollTop).toBe(1500)
    },
  )

  it("keeps Settings navigation expanded and provides an icon-only Back button", () => {
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    const layout = new LayoutState()
    render(
      <AppProvider client={mockClient()} shellLayout={layout} stores={stores}>
        <WorkbenchShell />
      </AppProvider>,
    )
    const collapsed = () => screen.getByTestId("sidebar").dataset.collapsed
    fireEvent.click(screen.getByTestId("sidebar-toggle"))
    expect(collapsed()).toBe("true")
    fireEvent.click(screen.getByTestId("sidebar-settings-button"))
    expect(collapsed()).toBe("false")
    expect(screen.queryByTestId("sidebar-toggle")).toBeNull()
    const back = screen.getByTestId("sidebar-back-button")
    expect(screen.getByRole("button", { name: en.backToApp })).toBe(back)
    expect(back.title).toBe(en.backToApp)
    expect(back.textContent).toBe("")
    expect(back.querySelector("svg")).toBeTruthy()
    act(() => layout.toggleSidebar())
    act(() => layout.toggleSidebar())
    expect(collapsed()).toBe("false")
    fireEvent.click(back)
    expect(screen.queryByTestId("sidebar-back-button")).toBeNull()
    expect(screen.getByTestId("sidebar-toggle")).toBeTruthy()
    expect(collapsed()).toBe("true")
  })

  it("renders macOS inset sidebar & sheet header aligned with traffic lights without brand chrome", () => {
    const g = globalThis as { __HEPH_DESKTOP__?: unknown }
    const previous = g.__HEPH_DESKTOP__
    g.__HEPH_DESKTOP__ = { isDesktop: true, platform: "darwin" }
    try {
      const stores = createWorkbenchStores()
      seedStores(stores, { channelKind: "channel" })
      const client = mockClient()
      renderApp(stores, client, <WorkbenchShell />)
      const sidebarHeader = screen.getByTestId("sidebar-header")
      expect(sidebarHeader.className).toContain("app-drag")
      expect(screen.getAllByTestId("sidebar-toggle")).toHaveLength(1)
      expect(screen.getAllByTestId("header-search-button")).toHaveLength(1)
      expect(screen.getByTestId("sidebar").textContent).not.toContain(
        "Heph Work",
      )
      // Collapse sidebar: toggle and search move into SheetHeader at the same height.
      fireEvent.click(screen.getByTestId("sidebar-toggle"))
      expect(screen.getAllByTestId("sidebar-toggle")).toHaveLength(1)
      expect(screen.getAllByTestId("header-search-button")).toHaveLength(1)
    } finally {
      g.__HEPH_DESKTOP__ = previous
    }
  })

  it("persists Language and Theme preferences across AppProvider restarts", () => {
    window.localStorage.clear()
    const stores = createWorkbenchStores()
    seedStores(stores, { channelKind: "channel" })
    const client = mockClient()

    const first = render(
      <AppProvider client={client} stores={stores}>
        <SettingsPreferencesView />
      </AppProvider>,
    )
    fireEvent.click(screen.getByRole("tab", { name: "简体中文" }))
    fireEvent.click(screen.getByRole("tab", { name: zhCN.themeDark }))
    expect(window.localStorage.getItem("heph.locale")).toBe("zh-CN")
    expect(window.localStorage.getItem("heph.theme")).toBe("dark")
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark")
    expect(document.documentElement.lang).toBe("zh-CN")
    first.unmount()

    // Remount fresh AppProvider without initialLocale -> restores persisted values.
    document.documentElement.removeAttribute("data-theme")
    document.documentElement.lang = ""
    render(
      <AppProvider client={client} stores={stores}>
        <SettingsPreferencesView />
      </AppProvider>,
    )
    expect(
      screen
        .getByRole("tab", { name: "简体中文" })
        .getAttribute("aria-selected"),
    ).toBe("true")
    expect(
      screen
        .getByRole("tab", { name: zhCN.themeDark })
        .getAttribute("aria-selected"),
    ).toBe("true")
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark")
    expect(document.documentElement.lang).toBe("zh-CN")
  })
})

function DraftRoute() {
  const { route } = useApp()
  return <output data-testid="draft-route">{JSON.stringify(route)}</output>
}

describe("Toaster", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("updates a body portal card in place and restarts its deadline", () => {
    vi.useFakeTimers()
    const controller = createToastController()
    render(<Toaster controller={controller} />)
    const input = { id: "settings-saved", durationMs: 2000 }
    act(() => {
      controller.show({
        ...input,
        title: "Saving",
        description: "Pending",
        tone: "warn",
      })
    })
    expect(screen.getByTestId("toaster").parentElement).toBe(document.body)
    const card = screen.getByRole("status")
    act(() => {
      vi.advanceTimersByTime(1500)
      controller.show({ ...input, title: "Saved", tone: "done" })
    })
    expect(screen.getByRole("status")).toBe(card)
    expect(card.dataset.toastId).toBe(input.id)
    expect(card.dataset.tone).toBe("done")
    expect(card.textContent).toBe("Saved")
    act(() => {
      vi.advanceTimersByTime(1999)
    })
    expect(screen.getByRole("status")).toBe(card)
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(screen.queryByTestId("toaster")).toBeNull()
  })

  it("resumes the remaining time only after hover and focus both end", () => {
    vi.useFakeTimers()
    const controller = createToastController()
    render(<Toaster controller={controller} />)
    act(() => {
      controller.show({ title: "Saved", durationMs: 2000 })
      vi.advanceTimersByTime(1500)
    })
    const card = screen.getByRole("status")
    const button = within(card).getByRole("button")
    fireEvent.mouseEnter(card)
    act(() => {
      vi.advanceTimersByTime(3000)
    })
    fireEvent.focus(button)
    fireEvent.mouseLeave(card)
    act(() => {
      vi.advanceTimersByTime(3000)
    })
    fireEvent.blur(button)
    act(() => {
      vi.advanceTimersByTime(499)
    })
    expect(screen.getByRole("status")).toBe(card)
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(screen.queryByTestId("toaster")).toBeNull()
  })
})
