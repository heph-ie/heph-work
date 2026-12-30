/** @vitest-environment jsdom */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { createElement } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { en } from "../i18n/en.js"
import { createWorkbenchStores } from "../stores.js"
import { SettingsAcpAgentsView } from "../views/SettingsAcpAgentsView.js"
import { maskSensitiveConfig, secretMask } from "./secret-mask.js"

const call = vi.fn()
const client = { call }
const stores = createWorkbenchStores()
vi.mock("../components/SheetHeader.js", () => ({ SheetHeader: () => null }))
vi.mock("../app-context.js", () => ({
  useEndpointGeneration: () => 0,
  useApp: () => ({
    client,
    stores,
    preferences: {},
    locale: "en",
    t: en,
    toast: { show: vi.fn() },
  }),
}))
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it.each([
  [
    '{"token":["first","second"],"debug":true}',
    '{"token":••••••••,"debug":true}',
    1,
  ],
  ["password: a,b,c\nAPI_KEY=#abc", "password: ••••••••\nAPI_KEY=••••••••", 2],
  ['private_key = """first\nsecond"""', 'private_key = """••••••••"""', 1],

  [
    '{"nested":{"api_key": "a,b","authToken":"abc","enabled":true}}',
    '{"nested":{"api_key": "••••••••","authToken":"••••••••","enabled":true}}',
    2,
  ],
  [
    "[env]\nOPENAI_API_KEY = 'abc' # key\nmax_tokens = 45",
    "[env]\nOPENAI_API_KEY = '••••••••' # key\nmax_tokens = 45",
    1,
  ],
  [
    "auth:\n  secretKey: abc # comment\n  private_key: |\n    abc\n    def\nmode: fast",
    "auth:\n  secretKey: •••••••• # comment\n  private_key: |\n    ••••••••\nmode: fast",
    2,
  ],
  [
    "export ANTHROPIC_AUTH_TOKEN=abc==\r\nDEEPSEEK_API_KEY=def",
    "export ANTHROPIC_AUTH_TOKEN=••••••••\r\nDEEPSEEK_API_KEY=••••••••",
    2,
  ],
])("masks assignments in %s", (input, masked, redactedCount) => {
  expect(maskSensitiveConfig(input)).toEqual({ masked, redactedCount })
})

it("preserves empty settings, booleans and placeholders", () => {
  const masked =
    'password=""\ntoken=\nsecret=true\napi-key="..."\ncookie: false'
  expect(maskSensitiveConfig(masked)).toEqual({ masked, redactedCount: 0 })
})

it("masks recognizable values anywhere and counts each only once", () => {
  const tokens = [
    "Bearer opaque==",
    "sk-123456789012",
    "sk-ant-123456789012",
    "ghp_12345678901234567890",
    "gho_12345678901234567890",
    "github_pat_12345678901234567890",
    "AIza1234567890123456789012345",
    "xoxb-1234567890",
    "eyJ1234567890.1234567890.1234567890",
  ]
  expect(maskSensitiveConfig(`authorization: ${tokens.join("\n")}`)).toEqual({
    masked: `authorization: ${tokens.map(() => secretMask).join("\n")}`,
    redactedCount: tokens.length,
  })
})

it("copies masked content, discards hidden edits, saves raw and resets on switch", async () => {
  const writeText = vi.fn()
  vi.stubGlobal("navigator", { clipboard: { writeText } })
  const agents = ["codex", "claude"].map((id) => ({
    id,
    label: id,
    nativeConfigPath: `/tmp/${id}.toml`,
    enabled: true,
    available: true,
    hostToolsPolicy: "agent",
  }))
  call.mockImplementation(async (method, params) => {
    if (method === "acp.listAgentsConfig") return agents
    if (method === "acp.readNativeConfig")
      return { content: `password=${params.id}-private`, exists: true }
  })
  render(createElement(SettingsAcpAgentsView))
  const preview = () => screen.findByTestId("acp-native-config-preview")
  const reveal = () =>
    fireEvent.click(screen.getByTestId("acp-native-config-reveal"))
  const editor = () =>
    screen.getByRole<HTMLTextAreaElement>("textbox", {
      name: en.nativeConfigFile,
    })
  const save = () => screen.getByTestId("save-native-config-button")
  fireEvent.click(await screen.findByTestId("acp-agent-toggle-codex"))
  expect(call.mock.calls.map(([method]) => method)).toEqual([
    "acp.listAgentsConfig",
  ])
  fireEvent.click(screen.getByText(en.launchAndEnv))
  fireEvent.click(screen.getByTestId("acp-native-config-toggle"))
  expect((await preview()).textContent).toBe(`password=${secretMask}`)
  expect(call).toHaveBeenCalledWith("acp.readNativeConfig", { id: "codex" })
  expect(document.body.innerHTML).not.toContain("codex-private")
  expect(
    screen.queryByRole("textbox", { name: en.nativeConfigFile }),
  ).toBeNull()
  expect(screen.queryByTestId("save-native-config-button")).toBeNull()
  fireEvent.click(screen.getByText(en.copyMasked))
  expect(writeText).toHaveBeenCalledWith(`password=${secretMask}`)
  await waitFor(() =>
    expect(
      screen.getByTestId<HTMLButtonElement>("acp-native-config-reveal")
        .disabled,
    ).toBe(false),
  )
  reveal()
  expect(screen.queryByTestId("save-native-config-button")).toBeNull()
  fireEvent.change(editor(), { target: { value: `password=${secretMask}` } })
  expect((save() as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByText(en.cancel))
  reveal()
  expect(editor().value).toBe("password=codex-private")
  const content = "password=codex-private\nmode=fast"
  fireEvent.change(editor(), { target: { value: content } })
  fireEvent.click(save())
  expect((await preview()).textContent).toBe(
    `password=${secretMask}\nmode=fast`,
  )
  expect(call).toHaveBeenCalledWith("acp.writeNativeConfig", {
    id: "codex",
    content,
  })
  reveal()
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
  expect(screen.queryByRole("dialog")).toBeNull()
  fireEvent.click(screen.getByTestId("acp-agent-toggle-claude"))
  fireEvent.click(screen.getByText(en.launchAndEnv))
  fireEvent.click(screen.getByTestId("acp-native-config-toggle"))
  expect(
    screen.queryByRole("textbox", { name: en.nativeConfigFile }),
  ).toBeNull()
  await preview()
  expect(document.body.innerHTML).not.toContain("-private")
})
