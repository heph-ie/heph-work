import type { HostContext } from "@heph/kernel"
import {
  gitObjectId,
  listGitRemotes,
  parsePorcelainStatusV2,
  requireGitRoot,
  resolveGitCommonDir,
  runGit,
} from "@heph/node-kit"
import { z } from "zod"

export const workspaceScope = z.strictObject({
  workspaceId: z.string().min(1),
  threadId: z.string().min(1).optional(),
})

type Scope = z.infer<typeof workspaceScope>

const rootSchema = z.object({
  rootPath: z.string().min(1),
  worktreeId: z.string().optional(),
  activeWriter: z.boolean().optional(),
})

export async function gitRoot(
  host: HostContext,
  scope: Scope | { worktreePath: string },
) {
  const target =
    "workspaceId" in scope
      ? { workspaceId: scope.workspaceId, threadId: scope.threadId }
      : { worktreePath: scope.worktreePath }
  const result = await host.rpc.dispatch("workspace.resolveRoot", target)
  if (!result) throw new Error("Unregistered worktree")
  const resolved = rootSchema.parse(result)
  return { ...resolved, path: await requireGitRoot(resolved.rootPath) }
}

async function branches(dir: string) {
  const git = async (...args: string[]) =>
    (
      await runGit(dir, args, {
        env: { GIT_OPTIONAL_LOCKS: "0" },
      })
    ).stdout
  const [refs, worktrees] = await Promise.all([
    git(
      "for-each-ref",
      "--format=%(refname)%00%(objectname)%00%(upstream:short)%00%(symref)",
      "refs/heads",
      "refs/remotes",
    ),
    git("worktree", "list", "--porcelain", "-z"),
  ])
  const occupied = new Map<string, string>()
  let current: string | null = null
  for (const record of worktrees.split("\0\0")) {
    const [first, ...fields] = record.split("\0")
    const branch = fields.find((field) =>
      field.startsWith("branch refs/heads/"),
    )
    if (!branch) continue
    const path = first.slice("worktree ".length)
    const name = branch.slice("branch refs/heads/".length)
    occupied.set(name, path)
    if (path === dir) current = name
  }
  const local = [],
    remote = []
  for (const row of refs.split("\n")) {
    const [ref, sha, upstream, symref] = row.split("\0")
    if (!ref || symref) continue
    if (ref.startsWith("refs/heads/")) {
      const name = ref.slice("refs/heads/".length)
      local.push({
        name,
        sha,
        upstream: upstream || null,
        worktreePath: occupied.get(name) ?? null,
      })
    } else {
      remote.push({ name: ref.slice("refs/remotes/".length), sha })
    }
  }
  return {
    current,
    upstream: local.find((b) => b.name === current)?.upstream ?? null,
    local,
    remote,
  }
}

export async function mutateCheckout<T>(
  host: HostContext,
  scope: Scope | { worktreePath: string },
  method: string,
  checkout: boolean,
  action: (dir: string) => Promise<T>,
) {
  const initial = await gitRoot(host, scope)
  const dir = initial.path
  if (initial.activeWriter || host.locks.isLocked(dir))
    throw new Error("Cannot modify checkout during an active writer turn")
  const common = await resolveGitCommonDir(dir)
  return host.locks.withWriteLocks([common, dir], method, async () => {
    const root = await gitRoot(host, scope)
    if (
      root.path !== dir ||
      root.worktreeId !== initial.worktreeId ||
      (await resolveGitCommonDir(dir)) !== common
    )
      throw new Error("Workspace checkout changed")
    if (root.activeWriter) throw new Error("Active writer turn")
    if (checkout && (root.worktreeId || host.store.worktrees.activeByPath(dir)))
      throw new Error("Checkout is disabled on managed child worktrees")
    return action(dir)
  })
}

const branchName = z
  .string()
  .min(1)
  .refine(
    (value) => !value.startsWith("-") && value !== "HEAD" && value !== "@",
  )
const checkout = workspaceScope.extend({
  branch: branchName,
  expectedHead: z.string().regex(gitObjectId).nullable(),
})
const createBranch = workspaceScope.extend({
  name: branchName,
  startRef: z.string().min(1).optional(),
  checkout: z.boolean(),
})

export function registerBranches(host: HostContext) {
  for (const method of ["worktree.branches", "worktree.remotes"]) {
    host.rpc.register({
      method,
      inputSchema: workspaceScope,
      handler: async (raw) => {
        const { path } = await gitRoot(host, workspaceScope.parse(raw))
        return method === "worktree.branches"
          ? branches(path)
          : listGitRemotes(path)
      },
    })
  }
  host.rpc.register({
    method: "worktree.checkout",
    inputSchema: checkout,
    handler: (raw) => {
      const input = checkout.parse(raw)
      return mutateCheckout(
        host,
        input,
        "worktree.checkout",
        true,
        async (dir) => {
          // Validate the literal name. check-ref-format --branch expands @{-1}.
          await runGit(dir, ["check-ref-format", `refs/heads/${input.branch}`])
          const { stdout } = await runGit(
            dir,
            ["status", "--porcelain=v2", "-z", "--branch", "-uno"],
            { env: { GIT_OPTIONAL_LOCKS: "0" } },
          )
          if (parsePorcelainStatusV2(stdout).headSha !== input.expectedHead)
            throw new Error("STALE_REVIEW: HEAD changed")
          await runGit(dir, ["switch", "--no-guess", "--", input.branch])
          return branches(dir)
        },
      )
    },
  })
  host.rpc.register({
    method: "worktree.createBranch",
    inputSchema: createBranch,
    handler: (raw) => {
      const input = createBranch.parse(raw)
      return mutateCheckout(
        host,
        input,
        "worktree.createBranch",
        input.checkout,
        async (dir) => {
          await runGit(dir, ["check-ref-format", `refs/heads/${input.name}`])
          const { stdout } = await runGit(dir, [
            "rev-parse",
            "--verify",
            "--end-of-options",
            `${input.startRef ?? "HEAD"}^{commit}`,
          ])
          const sha = stdout.trim()
          await runGit(
            dir,
            input.checkout
              ? ["switch", "-c", input.name, "--", sha]
              : ["branch", "--", input.name, sha],
          )
          return branches(dir)
        },
      )
    },
  })
}
