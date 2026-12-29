import { createHash } from "node:crypto"
import { globSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"

// Capture once at process startup. Re-reading on health requests would make
// an old, running daemon look current after an in-place app upgrade.
export function runtimeFingerprint(entry: string): string {
  const cli = realpathSync(entry)
  const root = path.resolve(path.dirname(cli), "../../..")
  const hash = createHash("sha256").update(cli).update(readFileSync(cli))
  // Include the compiled host and plugin modules even when cli.js itself
  // hasn't changed. Browser assets are served from disk, not loaded by Node.
  const files = globSync(
    ["packages/*/dist/**/*.js", "plugins/*/dist/**/*.js"],
    {
      cwd: root,
      exclude: ["**/dist/web/**", "**/dist/assets/**"],
    },
  )
  for (const file of files.sort()) {
    hash.update(file).update(readFileSync(path.join(root, file)))
  }
  return hash.digest("hex")
}
