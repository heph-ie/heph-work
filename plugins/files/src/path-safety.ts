import { lstatSync } from "node:fs"
import path from "node:path"
import { resolveContainedPath } from "@heph/node-kit/fs"

export { openVerifiedRegularFile as openRegularFile } from "@heph/node-kit/fs"

export function containedPath(root: string, input: string, directory = false) {
  if (!directory)
    return resolveContainedPath(root, input, "workspace_regular_file")

  // The existing-target policy also permits internal links and absolute
  // paths. The workspace tree must never traverse either.
  if (path.win32.isAbsolute(input) || /^[a-z]:/i.test(input))
    throw Object.assign(new Error("Invalid path"), { code: "EACCES" })
  const target = resolveContainedPath(root, input, "workspace_existing_target")
  let current = root
  for (const part of path
    .relative(root, path.resolve(root, input))
    .split(path.sep)) {
    if (!part) continue
    current = path.join(current, part)
    if (lstatSync(current).isSymbolicLink())
      throw Object.assign(new Error("Symlink not allowed"), { code: "EACCES" })
  }
  return target
}
