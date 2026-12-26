import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const daemonCli = path.join(repoRoot, "packages/daemon/dist/cli.js")
const webUi = path.join(repoRoot, "plugins/workbench-ui/dist/web/index.html")

/** Fail fast when the suites run against an unbuilt tree. */
export default function globalSetup(): void {
  if (!existsSync(daemonCli) || !existsSync(webUi)) {
    throw new Error(
      "built artifacts missing — run `pnpm build` before `pnpm test:e2e`",
    )
  }
}
