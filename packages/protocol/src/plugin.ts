import { z } from "zod"

export const HephPluginPermissionSchema = z.enum([
  "http",
  "ws",
  "rpc",
  "commands",
  "mcp",
  "storage",
  "locks",
  "import",
  "artifacts",
  "gates",
  "ui",
  "desktop.browser",
  "desktop.browser.inspect",
  "desktop.browser.control",
  "agentTools",
  "gitCredentials",
])
