import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PathWriteLock } from "@heph/kernel"
import * as git from "@heph/node-kit/git"
import type { HephHostContext, RpcMethodSpec } from "@heph/plugin-sdk/host"
import { afterEach, expect, it, vi } from "vitest"
import { getReviewSnapshot, getUnifiedDiffForTop } from "./diff.js"
import register from "./host.js"

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "heph-pin-")))
  dirs.push(root)
  const main = join(root, "repo")
  const child = join(root, "child")
  const { runGit } = git
  await runGit(root, ["init", "-b", "main", main])
  await runGit(main, ["config", "user.email", "test@example.org"])
  await runGit(main, ["config", "user.name", "test"])
  await runGit(main, ["commit", "--allow-empty", "-m", "base"])
  await runGit(main, ["branch", "release"])
  await runGit(main, ["worktree", "add", "-b", "feature", child])
  await runGit(child, ["commit", "--allow-empty", "-m", "reviewed"])
  const sha = async (dir: string) =>
    (await runGit(dir, ["rev-parse", "HEAD"])).stdout.trim()
  const sourceSha = await sha(child)
  const locks = new PathWriteLock()
  const methods = new Map<string, RpcMethodSpec>()
  register({
    locks,
    agentTools: { register: vi.fn() },
    http: { register: vi.fn() },
    rpc: {
      async dispatch(
        method: string,
        { worktreePath }: { worktreePath: string },
      ) {
        if (method === "workspace.resolveRoot")
          return { workspaceId: "ws", rootPath: worktreePath }
        throw new Error(method)
      },
      register(spec: RpcMethodSpec) {
        methods.set(spec.method, spec)
      },
    },
  } as unknown as HephHostContext)
  const merge = (
    expectedSourceSha?: string,
    targetBranch?: string,
    expectedTargetSha?: string,
  ) =>
    methods.get("worktree.merge")?.handler({
      worktreePath: child,
      expectedSourceSha,
      targetBranch,
      expectedTargetSha,
    })
  return { main, child, runGit, sha, sourceSha, locks, merge }
}

it("rejects a stale reviewed SHA under both canonical locks without changing HEAD", async () => {
  const { main, child, sha, sourceSha, locks, merge } = await fixture()
  const base = await sha(main)
  const acquire = vi.spyOn(locks, "withWriteLocks")
  expect(await merge(base)).toMatchObject({
    ok: false,
    phase: "stale_source",
    sourceSha,
    conflicts: [],
  })
  expect(await sha(main)).toBe(base)
  expect(acquire.mock.calls[0][0].slice().sort()).toEqual([
    child,
    main,
    join(main, ".git"),
  ])
})

it("integrates the pinned commit even when the source advances and checkout restoration fails", async () => {
  const { main, child, sha, sourceSha, merge, runGit } = await fixture()
  vi.spyOn(git, "runGit").mockImplementation(async (dir, args, options) => {
    if (args[0] === "merge")
      await runGit(child, ["commit", "--allow-empty", "-m", "late"])
    if (args[0] === "checkout" && args.includes("main"))
      throw new Error("restore failed")
    return runGit(dir, args, options)
  })
  expect(await merge(sourceSha, "release")).toMatchObject({
    ok: true,
    sourceSha,
    integratedSha: sourceSha,
    conflicts: [],
    checkoutRestored: false,
    restoreError: expect.stringContaining("restore failed"),
  })
  expect(await sha(main)).toBe(sourceSha)
  expect(await sha(child)).not.toBe(sourceSha)
})

it("rejects a source advanced by a queued writer even without an explicit SHA", async () => {
  const { main, child, sha, locks, merge, runGit } = await fixture()
  const base = await sha(main)
  const release = await locks.acquire(child, "writer")
  const acquire = vi.spyOn(locks, "withWriteLocks")
  const pending = merge()
  try {
    await vi.waitFor(() =>
      expect(acquire).toHaveBeenCalledWith(
        expect.arrayContaining([child]),
        "worktree.merge",
        expect.any(Function),
      ),
    )
    await runGit(child, ["commit", "--allow-empty", "-m", "late"])
  } finally {
    release()
  }
  expect(await pending).toMatchObject({
    ok: false,
    phase: "stale_source",
    sourceSha: await sha(child),
  })
  expect(await sha(main)).toBe(base)
})

it("filters committed child blobs against the branch point and never stores oversized new files", async () => {
  const { child, runGit } = await fixture()
  await writeFile(join(child, "committed"), "123456")
  await runGit(child, ["add", "committed"])
  await runGit(child, ["commit", "-m", "large"])
  await writeFile(join(child, "untracked"), "abcdef")
  await writeFile(join(child, "small"), "ok")
  const { diff } = await getUnifiedDiffForTop(child, "main", {
    maxFileBytes: 5,
  })
  expect(diff).toContain("small")
  expect(diff).not.toContain("committed")
  expect(diff).not.toContain("untracked")
  const oid = (await runGit(child, ["hash-object", "untracked"])).stdout.trim()
  await expect(runGit(child, ["cat-file", "-e", oid])).rejects.toThrow()
})

it("withholds a token when the scratch index saw a transient rewrite", async () => {
  const { child } = await fixture()
  const file = join(child, "changing")
  await writeFile(file, "original\n")
  const scratch = git.withScratchIndex
  vi.spyOn(git, "withScratchIndex").mockImplementation(
    async (dir, options, fn) => {
      await writeFile(file, "transient\n")
      const result = await scratch(dir, options, fn)
      await writeFile(file, "original\n")
      return result
    },
  )
  expect(await getReviewSnapshot(child, "HEAD")).toMatchObject({
    diff: expect.stringContaining("+transient"),
    discardReviews: [],
  })
})

it.each(["source", "target"])(
  "rejects a %s change while queued for the second lock",
  async (side) => {
    const { main, child, sha, sourceSha, locks, merge, runGit } =
      await fixture()
    const targetSha = await sha(main)
    const release = await locks.acquire(main, "writer")
    const acquire = vi.spyOn(locks, "withWriteLocks")
    const pending = merge(sourceSha, "main", targetSha)
    try {
      await vi.waitFor(() =>
        expect(acquire).toHaveBeenCalledWith(
          expect.arrayContaining([main]),
          "worktree.merge",
          expect.any(Function),
        ),
      )
      expect(locks.describe(child)).toBe("worktree.merge")
      await runGit(side === "source" ? child : main, [
        "commit",
        "--allow-empty",
        "-m",
        "late",
      ])
    } finally {
      release()
    }
    const response = await pending
    expect(response).toMatchObject({
      ok: false,
      phase: `stale_${side}`,
      staleReview: true,
      code: "STALE_REVIEW",
      actualSourceSha: await sha(child),
      actualTargetSha: await sha(main),
    })
    expect(
      (await runGit(main, ["log", "-1", "--format=%s"])).stdout.trim(),
    ).toBe(side === "target" ? "late" : "base")
  },
)

it("checks the named target and restores the original checkout on stale review", async () => {
  const { main, sha, sourceSha, merge, runGit } = await fixture()
  const base = await sha(main)
  await runGit(main, ["commit", "--allow-empty", "-m", "advance main"])
  expect(await merge(sourceSha, "release", await sha(main))).toMatchObject({
    ok: false,
    phase: "stale_target",
    actualTargetSha: base,
    checkoutRestored: true,
  })
  expect((await runGit(main, ["branch", "--show-current"])).stdout.trim()).toBe(
    "main",
  )
  expect(await merge(sourceSha, "release", base)).toMatchObject({
    ok: true,
    integratedSha: sourceSha,
  })
})
