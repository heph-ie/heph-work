import { writeFileSync } from "node:fs"
import path from "node:path"

// NODE_OPTIONS survives the CLI's detached restart. Ignore other Node children.
if (process.argv[1]?.endsWith("/packages/daemon/dist/cli.js")) {
  writeFileSync(
    path.join(process.env.HEPH_HOME, "daemon.pid"),
    String(process.pid),
  )
}
