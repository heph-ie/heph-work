import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test as base, expect } from "@playwright/test"
import {
  type DaemonOptions,
  type DaemonProcess,
  freePort,
  initGitRepo,
  rmTmp,
  type SeedInput,
  type SeedOutput,
  seedWorkbench,
  startDaemon,
  TEST_TOKEN,
  tmpRoot,
} from "./daemon-harness.js"

export { expect }

export type Boot = (
  options?: Pick<
    DaemonOptions,
    "presets" | "acpConcurrency" | "env" | "extraOverlayPlugins"
  > & {
    agents?: SeedInput["agents"]
  },
) => Promise<{ daemon: DaemonProcess; seed: SeedOutput; repo: string }>

export const test = base.extend<{ root: string; boot: Boot }>({
  root: async ({ browserName }, use) => {
    const root = tmpRoot(`wave8-${browserName}`)
    try {
      await use(root)
    } finally {
      rmTmp(root)
    }
  },
  boot: async ({ page, root }, use) => {
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.stack ?? error.message))
    page.on("console", (message) => {
      if (message.type() === "error") {
        const { url, lineNumber } = message.location()
        errors.push(`${message.text()} at ${url.split("?")[0]}:${lineNumber}`)
      }
    })
    let daemon: DaemonProcess | undefined
    const boot: Boot = async ({
      agents = [{ name: "claude", providerId: "claude-code" }],
      presets = { "claude-code": { scenario: "default" } },
      acpConcurrency,
      env,
      extraOverlayPlugins,
    } = {}) => {
      const repo = join(root, "repo")
      await initGitRepo(repo)
      daemon = await startDaemon({
        homeDir: join(root, "home"),
        port: await freePort(),
        presets,
        acpConcurrency,
        env,
        extraOverlayPlugins,
      })
      const seed = await seedWorkbench({
        daemonUrl: daemon.url,
        repoPath: repo,
        agents,
      })
      await page.goto(`${daemon.url}/?token=${TEST_TOKEN}`)
      await expect(page.getByTestId("nav-new-conversation")).toBeVisible()
      return { daemon, seed, repo }
    }
    try {
      await use(boot)
    } finally {
      try {
        await page.close()
      } finally {
        await daemon?.stop()
      }
      expect(errors, "browser exceptions and console errors").toEqual([])
    }
  },
})

// Synchronize the first real ACP prompt with browser actions. Later prompts
// (including those on a replacement CLI after Stop) run the fallback scenario.
export function controlled(root: string, scenario = "default") {
  const dir = mkdtempSync(join(root, "acp-"))
  const control = join(dir, "updates.jsonl")
  const promptLog = join(dir, "prompts.jsonl")
  writeFileSync(control, "")
  const send = (line: object) =>
    appendFileSync(control, `${JSON.stringify(line)}\n`)
  const update = (event: Record<string, unknown>) => send({ update: event })
  return {
    preset: {
      scenario,
      args: [
        "--control",
        control,
        "--prompt-log",
        promptLog,
        ...(scenario === "slow" ? ["--delay", "120000"] : []),
      ],
    },
    promptLog,
    update,
    chunk: (text: string) =>
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      }),
    permission: () => send({ permission: true }),
    finish: () => send({ finish: true }),
  }
}
