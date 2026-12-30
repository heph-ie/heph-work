import { lstatSync, mkdirSync, renameSync, rmdirSync } from "node:fs"
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import type { HostContext } from "@heph/kernel"
import { getGitRemote, parseGitRemote, requireGitRoot } from "@heph/node-kit"
import { z } from "zod"

const inputSchema = z.strictObject({
  url: z.string().min(1),
  destination: z.string().min(1).refine(isAbsolute),
  workspaceName: z.string().trim().min(1),
  accountId: z.string().min(1).optional(),
})

export function registerClone(host: HostContext) {
  host.rpc.register({
    method: "worktree.clone",
    inputSchema,
    handler: async (raw) => {
      const { url, destination, workspaceName, accountId } =
        inputSchema.parse(raw)
      const source = parseGitRemote(url)
      if (
        !source ||
        source.hasCredentials ||
        source.protocol === "http" ||
        (source.protocol === "file" && !isAbsolute(source.path))
      )
        throw new Error(
          "Expected a credential-free HTTPS, SSH or absolute local Git URL",
        )
      const absolute = resolve(destination)
      const parent = await realpath(dirname(absolute))
      const target = join(parent, basename(absolute))
      return host.locks.withWriteLock(target, "worktree.clone", async () => {
        if (lstatSync(target, { throwIfNoEntry: false }))
          throw new Error("Clone destination already exists")
        const temp = await mkdtemp(join(parent, ".heph-clone-"))
        const owned = await lstat(temp)
        let published = false
        try {
          await host.gitTransport.run(
            parent,
            ["clone", "--no-recurse-submodules", "--", url, temp],
            { url, operation: "clone", accountId },
          )
          if ((await requireGitRoot(temp)) !== temp)
            throw new Error("Invalid clone root")
          const remote = await getGitRemote(temp, "origin")
          if (remote.fetch?.url !== source.url || remote.fetch.hasCredentials)
            throw new Error("Cloned remote does not match requested origin")
          // Windows already refuses a directory rename onto any existing
          // destination. POSIX needs an exclusive reservation for empty dirs.
          const reserve = process.platform !== "win32"
          if (reserve) mkdirSync(target, { mode: 0o700 })
          else if (lstatSync(target, { throwIfNoEntry: false }))
            throw new Error("EEXIST: Clone destination already exists")
          try {
            renameSync(temp, target)
            published = true
          } catch (error) {
            if (reserve) rmdirSync(target)
            throw error
          }
          // Preserve the validated repository if workspace registration fails.
          try {
            const workspace = host.store.workspaces.create({
              name: workspaceName,
              rootPath: target,
            })
            return { workspace, remote }
          } catch {
            throw new Error(
              "Clone saved at the destination. Please retry workspace registration.",
            )
          }
        } finally {
          if (!published) {
            const current = lstatSync(temp, { throwIfNoEntry: false })
            if (current?.ino === owned.ino && current.dev === owned.dev)
              await rm(temp, { recursive: true, force: true })
          }
        }
      })
    },
  })
}
