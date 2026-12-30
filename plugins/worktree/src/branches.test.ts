import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHostContext } from "@heph/kernel"
import { runGit } from "@heph/node-kit"
import { openStore } from "@heph/store"
import { afterEach, expect, it, vi } from "vitest"
import { WorktreePlugin } from "./index.js"

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0)) await close()
})

async function setup() {
  const homeDir = await realpath(
    await mkdtemp(join(tmpdir(), "heph-branches-")),
  )
  const profilesDir = join(homeDir, "profiles")
  await mkdir(profilesDir)
  await writeFile(join(profilesDir, "test.cordis.patch.yml"), "plugins: {}\n")
  const repo = join(homeDir, "repo")
  const store = openStore(":memory:")
  const ctx = createHostContext({
    profile: "test",
    homeDir,
    profilesDir,
    store,
  })
  cleanup.push(async () => {
    await ctx.dispose()
    store.db.close()
    await rm(homeDir, { recursive: true, force: true })
  })
  const workspaceId = store.workspaces.create({
    name: "source",
    rootPath: repo,
  }).id
  const scope = { workspaceId }
  const root: {
    rootPath: string
    activeWriter?: boolean
    worktreeId?: string
  } = { rootPath: repo }
  ctx.rpc.register({
    method: "workspace.resolveRoot",
    handler: (args) => {
      expect(args).toEqual(scope)
      return root
    },
  })
  await ctx.plugin(WorktreePlugin)
  await ctx.start()
  await runGit(homeDir, ["init", "-b", "main", repo])
  const git = (...args: string[]) => runGit(repo, args)
  await git(
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "init",
  )
  const expectedHead = (await git("rev-parse", "HEAD")).stdout.trim()
  const call = (method: string, args = {}) =>
    ctx.rpc.dispatch(`worktree.${method}`, { ...scope, ...args })
  const destination = join(homeDir, "clone")
  const clone = (args = {}) =>
    ctx.rpc.dispatch("worktree.clone", {
      url: repo,
      destination,
      workspaceName: "copy",
      ...args,
    })
  return {
    ctx,
    homeDir,
    repo,
    root,
    git,
    call,
    expectedHead,
    clone,
    destination,
  }
}

it("creates and switches local branches, rejects stale HEAD, forged paths, writer leases and managed checkout", async () => {
  const { ctx, repo, call, root, expectedHead } = await setup()
  expect(await call("status")).toMatchObject({ headSha: expectedHead })
  await expect(call("branches", { worktreePath: "/forged" })).rejects.toThrow()
  await expect(
    call("createBranch", { name: "-f", checkout: false }),
  ).rejects.toThrow()
  expect(
    await call("createBranch", {
      name: "feature",
      startRef: "main",
      checkout: true,
    }),
  ).toMatchObject({ current: "feature" })
  expect(
    await call("createBranch", { name: "spare", checkout: false }),
  ).toMatchObject({ current: "feature" })
  const checkout = () => call("checkout", { branch: "main", expectedHead })
  await expect(
    call("checkout", { branch: "main", expectedHead: "0".repeat(40) }),
  ).rejects.toThrow("STALE_REVIEW")
  await ctx.locks.withWriteLock(repo, "turn", async () => {
    await expect(checkout()).rejects.toThrow(/active writer/i)
  })
  root.activeWriter = true
  await expect(checkout()).rejects.toThrow(/active writer/i)
  root.activeWriter = false
  root.worktreeId = "managed"
  await expect(checkout()).rejects.toThrow(/managed child/)
  await expect(
    call("createBranch", { name: "unsafe", checkout: true }),
  ).rejects.toThrow(/managed child/)
  root.worktreeId = undefined
  expect(await checkout()).toMatchObject({ current: "main" })
})

it("resolves linked branch occupancy through a symlinked Git registration", async () => {
  const { git, homeDir, repo, root, call } = await setup()
  const child = join(homeDir, "child")
  const alias = join(homeDir, "alias")
  await git("worktree", "add", "-b", "other", child)
  await symlink(child, alias, "junction")
  await writeFile(
    join(repo, ".git", "worktrees", "child", "gitdir"),
    `${join(alias, ".git")}\n`,
  )
  root.rootPath = child
  expect(await call("branches")).toMatchObject({
    current: "other",
    local: expect.arrayContaining([
      expect.objectContaining({ name: "other", worktreePath: child }),
    ]),
  })
})

it("lists occupied linked worktrees, remote tracking and distinct scrubbed fetch/push endpoints", async () => {
  const { git, homeDir, call, expectedHead } = await setup()
  const child = join(homeDir, "linked\ncheckout")
  await git("worktree", "add", "-b", "other", child)
  await git(
    "remote",
    "add",
    "origin",
    "https://user:secret-canary@fetch.test/org/repo",
  )
  await git(
    "remote",
    "set-url",
    "--push",
    "origin",
    "https://user:secret-canary@push.test/org/repo",
  )
  await git("update-ref", "refs/remotes/origin/main", expectedHead)
  await git("branch", "--set-upstream-to=origin/main", "main")
  expect(await call("branches")).toMatchObject({
    current: "main",
    upstream: "origin/main",
    local: expect.arrayContaining([
      expect.objectContaining({ name: "other", worktreePath: child }),
    ]),
    remote: [{ name: "origin/main", sha: expectedHead }],
  })
  const remotes = await call("remotes")
  expect(remotes).toMatchObject([
    {
      name: "origin",
      fetch: { host: "fetch.test" },
      push: { host: "push.test" },
    },
  ])
  expect(JSON.stringify(remotes)).not.toContain("secret-canary")
})

it("clones through the transport into a sibling and publishes once before registration", async () => {
  const { ctx, repo, clone, destination } = await setup()
  const transport = vi.spyOn(ctx.gitTransport, "run")
  const result = await clone({ accountId: "account" })
  expect(transport).toHaveBeenCalledWith(
    expect.any(String),
    [
      "clone",
      "--no-recurse-submodules",
      "--",
      repo,
      expect.stringContaining(".heph-clone-"),
    ],
    { url: repo, accountId: "account", operation: "clone" },
  )
  expect(result).toMatchObject({
    workspace: { name: "copy", rootPath: destination },
    remote: { name: "origin", fetch: { url: repo } },
  })
  expect(ctx.store.workspaces.list()).toHaveLength(2)
  await expect(clone()).rejects.toThrow("already exists")
  expect(transport).toHaveBeenCalledTimes(1)
})

it("rejects embedded credentials, cleans failed temporary clones and preserves racing destinations", async () => {
  const { ctx, homeDir, clone, destination } = await setup()
  const transport = vi.spyOn(ctx.gitTransport, "run")
  await expect(
    clone({ url: "https://user:canary@host.test/repo" }),
  ).rejects.toThrow("credential-free")
  expect(transport).not.toHaveBeenCalled()
  await expect(clone({ url: join(homeDir, "missing") })).rejects.toThrow()
  transport.mockImplementationOnce(async (cwd, args) => {
    await mkdir(destination)
    await writeFile(join(destination, "keep"), "user")
    return runGit(cwd, args)
  })
  await expect(clone()).rejects.toThrow(/EEXIST/)
  expect(await readFile(join(destination, "keep"), "utf8")).toBe("user")
  expect(
    (await readdir(homeDir)).filter((entry) =>
      entry.startsWith(".heph-clone-"),
    ),
  ).toEqual([])
  expect(ctx.store.workspaces.list()).toHaveLength(1)
})

it("retains a valid clone for retry after registration failure", async () => {
  const { ctx, clone, destination, expectedHead } = await setup()
  vi.spyOn(ctx.store.workspaces, "create").mockImplementation(() => {
    throw new Error("registration failed")
  })
  await expect(clone()).rejects.toThrow(/retry workspace registration/)
  expect((await runGit(destination, ["rev-parse", "HEAD"])).stdout.trim()).toBe(
    expectedHead,
  )
})

it("propagates provider errors without trying an anonymous clone", async () => {
  const { ctx, clone, homeDir } = await setup()
  ctx.gitCredentials.register({
    id: "test",
    resolve: async (request) => {
      if (request.operation === "clone" && request.accountId === "missing")
        return { kind: "error", code: "ACCOUNT_MISSING" }
      return { kind: "error", code: "AUTH_INVALID" }
    },
  })
  await expect(
    clone({ url: "https://example.invalid/repo", accountId: "missing" }),
  ).rejects.toMatchObject({ code: "ACCOUNT_MISSING" })
  expect(
    (await readdir(homeDir)).filter((entry) =>
      entry.startsWith(".heph-clone-"),
    ),
  ).toEqual([])
})
