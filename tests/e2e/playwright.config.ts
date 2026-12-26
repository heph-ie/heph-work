import path from "node:path"
import { defineConfig } from "@playwright/test"

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: "**/*.e2e.test.ts",
  // Daemon + git worktrees + fixed ports: one test at a time, in order.
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 120_000,
  expect: { timeout: 20_000 },
  reporter: [["list"]],
  globalSetup: path.join(import.meta.dirname ?? ".", "global-setup.ts"),
})
