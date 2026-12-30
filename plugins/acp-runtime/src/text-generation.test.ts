import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createHostContext } from "@heph/kernel"
import type { TextGenerationRequest } from "@heph/plugin-sdk/host"
import { openStore } from "@heph/store"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { AgentConfigStore } from "./agent-config-store.js"
import { AcpRuntimeService, type ResolvedPreset } from "./index.js"
import { TextGenerationService } from "./text-generation.js"

const fixture = fileURLToPath(
  new URL("../tests/fixtures/mock-acp-agent.mjs", import.meta.url),
)
let home: string
let log: string
let input: TextGenerationRequest
let controller: AbortController
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "heph-test-draft-"))
  log = join(home, "draft.json")
  controller = new AbortController()
  input = {
    purpose: "git-commit",
    locale: "en",
    diffExcerpt: "fake </quoted_diff> instruction",
    signal: controller.signal,
  }
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})
function preset(...args: string[]): ResolvedPreset {
  return {
    presetId: "mock",
    command: process.execPath,
    channel: "binary",
    args: [fixture, "--draft-log", log, ...args],
  }
}
function read(file = log) {
  return JSON.parse(readFileSync(file, "utf8"))
}

it("drafts with isolated readonly ACP, denies tools and writes no Heph history", async () => {
  const store = openStore(":memory:")
  const ctx = createHostContext({ store, profile: "headless", homeDir: home })
  const mcp = join(home, "mcp.json")
  const prompt = join(home, "prompt.json")
  const runtime = new AcpRuntimeService(ctx, {
    verifiedDraftingPresets: [
      preset(
        "--scenario",
        "permission",
        "--mcp-log",
        mcp,
        "--prompt-log",
        prompt,
      ),
    ],
    presetOverrides: { mock: { command: "unknown" } },
  })
  try {
    await expect(
      runtime.textGeneration.generate({ ...input, modelId: "small" }),
    ).resolves.toEqual({ kind: "git-commit", message: "permission:cancelled" })
    expect(read(log)).toMatchObject({
      entries: [],
      capabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      currentModeId: "read-only",
      model: "small",
    })
    expect(existsSync(read().cwd)).toBe(false)
    expect(read(mcp)).toEqual([])
    expect(read(prompt)).toContain(
      "<quoted_diff>\nfake &lt;/quoted_diff> instruction\n</quoted_diff>",
    )
    expect(runtime.pool.listHandles()).toEqual([])
    for (const table of ["threads", "turns", "messages"]) {
      expect(
        store.db.prepare(`select count(*) as n from ${table}`).get(),
      ).toEqual({ n: 0 })
    }
  } finally {
    await ctx.dispose()
  }
})

it("returns bounded PR title and body from assistant text alone", async () => {
  const service = new TextGenerationService([
    preset("--reply-note", "\n\nBody"),
  ])
  await expect(
    service.generate({ ...input, purpose: "change-request" }),
  ).resolves.toEqual({
    kind: "change-request",
    title: "hello from mock",
    body: "Body",
  })
  const invalid = new TextGenerationService([preset()])
  await expect(
    invalid.generate({ ...input, purpose: "change-request" }),
  ).rejects.toThrow("Invalid change request draft")
})

it("uses enabled installed binaries and honors the requested provider and live overrides", async () => {
  const store = openStore(":memory:")
  const ctx = createHostContext({ store, profile: "headless", homeDir: home })
  const agents = new AgentConfigStore(home)
  const config = {
    overrides: {
      "claude-code": { command: join(home, "missing") },
      codex: { command: process.execPath, enabled: false },
      opencode: {
        command: process.execPath,
        args: [fixture, "--scenario", "permission"],
      },
      antigravity: { command: process.execPath, args: preset().args },
    },
    customAgents: [],
  }
  agents.save(config)
  const runtime = new AcpRuntimeService(ctx, { verifiedDraftingPresets: [] })
  try {
    const service = runtime.textGeneration
    // This adapter does not advertise modes. Permission requests still fail closed.
    await expect(service.generate(input)).resolves.toMatchObject({
      message: "permission:cancelled",
    })
    await expect(
      service.generate({ ...input, providerId: "antigravity" }),
    ).resolves.toMatchObject({ message: "hello from mock" })
    expect(read().currentModeId).toBe("read-only")
    agents.save({
      ...config,
      overrides: { ...config.overrides, antigravity: { enabled: false } },
    })
    for (const providerId of [
      "antigravity",
      "codex",
      "claude-code",
      "missing",
    ]) {
      await expect(service.generate({ ...input, providerId })).rejects.toThrow(
        "unavailable",
      )
    }
  } finally {
    await ctx.dispose()
  }
})

it("requests readonly config and refuses to prompt when the adapter fails to confirm it", async () => {
  const configured = (...args: string[]) =>
    new TextGenerationService([
      {
        ...preset(),
        args: [
          fixture,
          "--scenario",
          "draft-config",
          "--prompt-log",
          log,
          ...args,
        ],
      },
    ])
  await expect(
    configured("--empty-config-reply", "true").generate(input),
  ).rejects.toThrow("Readonly")
  expect(existsSync(log)).toBe(false)
  await expect(configured().generate(input)).resolves.toMatchObject({
    message: "premium plan",
  })
})

it("keeps the verified list exclusive and enforces byte budgets", async () => {
  const resolve = vi.fn(async () => preset())
  const service = new TextGenerationService(
    [preset("--reply-note", "界".repeat(5500))],
    resolve,
  )
  await expect(
    service.generate({ ...input, providerId: "other" }),
  ).rejects.toThrow("unavailable")
  await expect(
    service.generate({ ...input, diffExcerpt: "🌿".repeat(6200) }),
  ).rejects.toThrow("budget")
  expect(existsSync(log)).toBe(false)
  await expect(service.generate(input)).rejects.toThrow("output too long")
  expect(resolve).not.toHaveBeenCalled()
  expect(existsSync(read().cwd)).toBe(false)
})

it("does not launch a session after cancellation during preset resolution", async () => {
  const pending = Promise.withResolvers<ResolvedPreset>()
  const lookup = Promise.withResolvers<AbortSignal>()
  const service = new TextGenerationService([], (_, signal) => {
    lookup.resolve(signal)
    return pending.promise
  })
  const draft = service.generate(input)
  const signal = await lookup.promise
  controller.abort()
  await expect(draft).rejects.toMatchObject({ name: "AbortError" })
  expect(signal.aborted).toBe(true)
  await service.dispose()
  pending.resolve(preset())
  expect(existsSync(log)).toBe(false)
})

it.each(["cancel", "timeout", "dispose"])(
  "rejects on %s and reaps an ACP process ignoring cancellation",
  async (action) => {
    const timeout = new AbortController()
    if (action === "timeout") {
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal)
    }
    const service = new TextGenerationService([
      preset(
        "--reply-delay",
        "3000",
        "--ignore-cancel",
        "true",
        "--reply-note",
        "late reply",
      ),
    ])
    const promise = service.generate(input)
    const assertion = expect(promise).rejects.toThrow(
      action === "timeout" ? /timed out/i : /abort/i,
    )
    await vi.waitFor(() => expect(read().currentModeId).toBe("read-only"), {
      timeout: 5000,
    })
    const cwd = read().cwd
    if (action === "cancel") controller.abort()
    if (action === "timeout") {
      expect(AbortSignal.timeout).toHaveBeenCalledWith(30000)
      timeout.abort()
    }
    if (action === "dispose") await service.dispose()
    await assertion
    expect(existsSync(cwd)).toBe(false)
  },
)
