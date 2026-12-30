import { constants } from "node:fs"
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  buildEnrichedPath,
  canonicalizeExistingAncestor,
  GitError,
  getGitStatus,
  gitDiagnostic,
  isLexicallyContained,
  isNonGitError,
  openVerifiedRegularFile,
  parsePorcelainStatusV2,
  readVerifiedRegularFile,
  readVerifiedUtf8Prefix,
  requireGitRoot,
  resolveContainedPath,
  resolveExecutable,
  resolveExecutableSync,
  resolveGitCommonDir,
  resolveGitToplevel,
  runGit,
  runSubprocess,
  withScratchIndex,
  writeFileAtomic,
  writeFileAtomicSync,
} from "./index.js"

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>()
  return { ...fs, lstat: vi.fn(fs.lstat), open: vi.fn(fs.open) }
})
const windows = process.platform === "win32"
let root: string
const path = (name: string) => join(root, name)
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "node-kit-")))
})
afterEach(async () => {
  vi.clearAllMocks()
  await rm(root, { recursive: true, force: true })
})
const git = async (...args: string[]) => (await runGit(root, args)).stdout
async function init() {
  await git("init", "-b", "main")
  await git("config", "user.email", "test@example.org")
  await git("config", "user.name", "Test")
  await git("config", "commit.gpgsign", "false")
}
async function commit() {
  await git("add", "-A")
  await git("commit", "-m", "test")
}
const large = Buffer.alloc(6 * 1024 * 1024, 65)
const indexed = async (indexFile: string, ...args: string[]) =>
  (await runGit(root, args, { env: { GIT_INDEX_FILE: indexFile } })).stdout

it("never stores a 6 MiB untracked blob, even with an excessive limit on unborn HEAD", async () => {
  await init()
  await writeFile(path("big"), large)
  const oid = (await git("hash-object", "big")).trim()
  const before = await git("count-objects")
  await withScratchIndex(
    root,
    { maxFileBytes: Infinity },
    async ({ indexFile, skippedFiles }) => {
      expect(skippedFiles).toEqual([
        { path: "big", reason: "oversize", sizeBytes: large.length },
      ])
      expect(await indexed(indexFile, "ls-files")).toBe("")
    },
  )
  expect(await git("count-objects")).toEqual(before)
  await expect(git("cat-file", "-e", oid)).rejects.toBeInstanceOf(GitError)
})
it("stages literal names on unborn HEAD, respects ignores and cleans up on callback failure", async () => {
  await init()
  await writeFile(path(".gitignore"), "cache\n")
  await writeFile(path("cache"), "ignored")
  const name = windows ? "literal [file]" : ":(glob) *\nfile"
  await writeFile(path(name), "ok")
  let temp = ""
  await expect(
    withScratchIndex(root, {}, async ({ indexFile, skippedFiles }) => {
      temp = indexFile
      expect(skippedFiles).toContainEqual({ path: "cache", reason: "ignored" })
      expect(await indexed(indexFile, "ls-files", "-z")).toContain(name)
      throw new Error("callback failed")
    }),
  ).rejects.toThrow("callback failed")
  await expect(stat(temp)).rejects.toMatchObject({ code: "ENOENT" })
  expect(await git("ls-files")).toBe("")
})
it("stages repeated same-size edits and deletions while excluding tracked growth", async () => {
  await init()
  await git("config", "core.trustctime", "false")
  // Pin the file and index to the same tick, just before a second boundary.
  const tick = 1_700_000_000.99975
  for (const name of ["gone", "grown", "edit"])
    await writeFile(path(name), "old")
  await utimes(path("edit"), tick, tick)
  await commit()
  await utimes(path(".git/index"), tick, tick)
  await rm(path("gone"))
  await writeFile(path("grown"), "too long")
  for (const content of ["new", "two", "end"]) {
    await writeFile(path("edit"), content)
    await utimes(path("edit"), tick, tick)
    await withScratchIndex(
      root,
      { maxFileBytes: 3 },
      async ({ indexFile, skippedFiles }) => {
        expect(skippedFiles).toEqual([
          { path: "grown", sizeBytes: 8, reason: "oversize" },
        ])
        expect(await indexed(indexFile, "show", ":edit")).toBe(content)
        expect(
          await indexed(indexFile, "diff", "--cached", "--name-status"),
        ).toBe("M\tedit\nD\tgone\n")
      },
    )
    expect(await git("show", ":edit")).toBe("old")
  }
  expect(await git("diff", "--cached")).toBe("")
})
it.each(["EACCES", "EIO"])(
  "propagates %s instead of staging deletion",
  async (code) => {
    await init()
    await writeFile(path("file"), "a")
    await commit()
    await writeFile(path("file"), "longer")
    vi.mocked(lstat).mockRejectedValueOnce(
      Object.assign(new Error(code), { code }),
    )
    await expect(withScratchIndex(root, {}, () => null)).rejects.toMatchObject({
      code,
    })
  },
)
it("excludes child commits with oversized blobs from ancestor diffs", async () => {
  await init()
  await writeFile(path("small"), "a")
  await commit()
  await git("switch", "-c", "child")
  await writeFile(path("big"), large)
  await writeFile(path("small"), "b")
  await commit()
  await withScratchIndex(
    root,
    { baseRef: "main" },
    async ({ indexFile, skippedFiles }) => {
      expect(skippedFiles).toEqual([
        { path: "big", reason: "oversize", sizeBytes: large.length },
      ])
      expect(
        await indexed(indexFile, "diff", "--cached", "--name-only", "main"),
      ).toBe("small\n")
    },
  )
})
it("discovers roots and reports staged, unstaged and untracked files", async () => {
  await init()
  await writeFile(path("a"), "a\n")
  await commit()
  await writeFile(path("a"), "b\n")
  await git("add", "a")
  await writeFile(path("a"), "b\nc\n")
  await mkdir(path("sub"))
  await writeFile(path("sub/new file"), "x")
  expect(await resolveGitToplevel(path("sub"))).toBe(root)
  expect(await resolveGitCommonDir(path("sub"))).toBe(path(".git"))
  expect(await getGitStatus(root)).toMatchObject({
    branch: "main",
    dirty: true,
    clean: false,
    changedFiles: 2,
    staged: [{ path: "a", added: 1, deleted: 1 }],
    unstaged: [{ path: "a", added: 1 }],
    untracked: ["sub/new file"],
  })
})
it("preserves NUL-delimited rename, copy, conflict and deletion paths", () => {
  const status = parsePorcelainStatusV2(
    [
      "# branch.upstream origin/main",
      "# branch.ab +2 -1",
      "2 R. N... a b c d e R100  new\nname",
      "old name",
      "2 C. N... a b c d e C100 copy",
      "source",
      "u UU N... a b c d e f g conflict",
      "1 .D N... a b c d e deleted",
      "",
    ].join("\0"),
  )
  expect(status).toMatchObject({
    upstream: "origin/main",
    ahead: 2,
    behind: 1,
    conflicts: ["conflict"],
    changedFiles: 4,
    entries: [
      { path: " new\nname", originalPath: "old name" },
      { originalPath: "source" },
      { path: "conflict" },
      { path: "deleted" },
    ],
  })
})
it("redacts arguments and stderr", () => {
  expect(
    gitDiagnostic(
      new GitError("secret", ["commit", "-m", "secret"], "secret", ""),
    ),
  ).toBe("git commit failed")
})
it("writes private or general files and removes temps on failed rename", async () => {
  const target = path("dir/file")
  await writeFileAtomic(target, "first")
  if (!windows) expect((await stat(target)).mode & 0o777).toBe(0o600)
  writeFileAtomicSync(target, "next", { mode: 0o644 })
  if (!windows)
    expect((await stat(target)).mode & 0o777).toBe(0o644 & ~process.umask())
  expect(await readFile(target, "utf8")).toBe("next")
  await expect(writeFileAtomic(path("dir"), "x")).rejects.toThrow()
  expect(() => writeFileAtomicSync(path("dir"), "x")).toThrow()
  expect(await readdir(root)).toEqual(["dir"])
})
it("rejects escapes, symlink components, absolute workspace inputs and NUL", async () => {
  await mkdir(path("data"))
  await writeFile(path("file"), "ok")
  await symlink(root, path("data/link"), windows ? "junction" : "dir")
  for (const name of ["link/file", "../file", path("file"), "bad\0name"])
    await expect(openVerifiedRegularFile(path("data"), name)).rejects.toThrow()
  for (const policy of [
    "attachment_file",
    "transcript_file",
    "workspace_existing_target",
  ] as const)
    expect(() =>
      resolveContainedPath(path("data"), path("data/link/file"), policy),
    ).toThrow()
  expect(canonicalizeExistingAncestor(path("data/link/missing/sub"))).toBe(
    path("missing/sub"),
  )
})
it("checks inode identity even when a regular file replaces the path during open", async () => {
  await writeFile(path("file"), "old")
  const fs =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")
  vi.mocked(open).mockImplementationOnce(async (target, flags) => {
    await rename(path("file"), path("old"))
    await writeFile(path("file"), "new")
    return fs.open(target, flags)
  })
  await expect(openVerifiedRegularFile(root, "file")).rejects.toThrow(
    "File changed",
  )
  expect(open).toHaveBeenCalledWith(
    path("file"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
})
it("bounds reads and accepts verified absolute transcripts", async () => {
  await writeFile(path("file"), "abc")
  await expect(readVerifiedRegularFile(root, "file", 2)).rejects.toMatchObject({
    code: "EFBIG",
  })
  expect(
    (
      await readVerifiedRegularFile(root, path("file"), 3, "transcript_file")
    ).toString(),
  ).toBe("abc")
})
it("resolves executable files without shell interpretation or implicit cwd", async () => {
  const env = { PATH: [root, root, "."].join(delimiter) }
  expect(
    buildEnrichedPath(env, [root])
      .split(delimiter)
      .filter((dir) => dir === root),
  ).toHaveLength(1)
  const file = path(windows ? "fake;tool.cmd" : "fake;tool")
  await writeFile(file, "")
  if (!windows) {
    await chmod(file, 0o600)
    expect(resolveExecutableSync(file)).toBeNull()
    await chmod(file, 0o700)
  }
  expect(await resolveExecutable("fake;tool", { env })).toBe(file)
  expect(resolveExecutableSync("./fake;tool", { cwd: root })).toBe(file)
  expect(await resolveExecutable(root)).toBeNull()
})

it("counts a staged rename once with no spurious added lines", async () => {
  await init()
  await writeFile(path("old"), "one\ntwo\n")
  await commit()
  await git("mv", "old", "new file")
  const status = await getGitStatus(root)
  expect(status.entries).toEqual([
    { status: "R.", path: "new file", originalPath: "old" },
  ])
  expect(status.staged).toEqual([
    { status: "R", path: "new file", added: 0, deleted: 0 },
  ])
})

it("updates a changed gitlink without descending into the nested worktree", async () => {
  await init()
  await git("init", "nested")
  const nested = async (...args: string[]) =>
    git(
      "-C",
      "nested",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "-c",
      "commit.gpgsign=false",
      ...args,
    )
  await nested("commit", "--allow-empty", "-m", "first")
  await commit()
  await nested("commit", "--allow-empty", "-m", "second")
  await writeFile(path("nested/ignored-by-parent"), large)
  const oid = (await nested("rev-parse", "HEAD")).trim()
  await withScratchIndex(root, {}, async ({ indexFile }) => {
    expect(await indexed(indexFile, "ls-files", "--stage")).toBe(
      `160000 ${oid} 0\tnested\n`,
    )
  })
})

it("classifies only an explicit non-repository probe failure", () => {
  const probe = ["rev-parse", "--show-toplevel"]
  const failure = (
    args: string[],
    stderr = "fatal: not a git repository (or any of the parent directories): .git",
  ) => new GitError("failed", args, stderr, "")
  expect(isNonGitError(failure(probe))).toBe(true)
  expect(isNonGitError(failure(probe, "not a git repository"))).toBe(false)
  expect(isNonGitError(failure(["checkout"]))).toBe(false)
  expect(isNonGitError(failure(probe, "permission denied"))).toBe(false)
  expect(isNonGitError(new Error("not a git repository"))).toBe(false)
})

it("requires the repository root and rejects a nested folder", async () => {
  await init()
  await mkdir(path("nested"))
  await expect(requireGitRoot(root)).resolves.toBe(root)
  await expect(requireGitRoot(path("nested"))).rejects.toThrow(
    "Expected a Git worktree root",
  )
})

it("checks lexical boundaries including root and dot-prefixed names", () => {
  expect(isLexicallyContained(root, root)).toBe(true)
  expect(isLexicallyContained(root, path("..child"))).toBe(true)
  expect(isLexicallyContained(root, path("../other"))).toBe(false)
  expect(isLexicallyContained(root, `${root}-sibling`)).toBe(false)
})

it("verifies prefixes and omits only clipped UTF-8 sequences", async () => {
  const target = path("skill")
  await writeFile(target, "文🌙")
  await expect(readVerifiedUtf8Prefix(target, 5)).resolves.toEqual({
    content: "文",
    truncated: true,
  })
  await expect(readVerifiedUtf8Prefix(target, 7)).resolves.toEqual({
    content: "文🌙",
    truncated: false,
  })
  await writeFile(target, Buffer.from([0xf0, 0x9f]))
  await expect(readVerifiedUtf8Prefix(target, 2)).rejects.toThrow()
})

it("rejects a replaced parent directory on a verified prefix read", async () => {
  await mkdir(path("original"))
  await writeFile(path("original/skill"), "secret")
  await symlink(path("original"), path("replaced"), "junction")
  await expect(
    readVerifiedUtf8Prefix(path("replaced/skill"), 8),
  ).rejects.toThrow()
})

it("identifies unborn and detached HEAD and tracks content beyond line counts", async () => {
  await init()
  expect(await getGitStatus(root)).toMatchObject({
    headSha: null,
    unborn: true,
    detached: false,
    branch: "main",
  })
  await writeFile(path("tracked"), "original\n")
  await commit()
  const sha = (await git("rev-parse", "HEAD")).trim()
  await git("switch", "--detach")
  expect(await getGitStatus(root)).toMatchObject({
    headSha: sha,
    detached: true,
    unborn: false,
    conflicts: [],
  })
  await writeFile(path("tracked"), "edit one\n")
  const before = await getGitStatus(root)
  await writeFile(path("tracked"), "edit two\n")
  const after = await getGitStatus(root)
  expect(after.unstaged).toEqual(before.unstaged)
  expect(after.snapshotFingerprint).not.toBe(before.snapshotFingerprint)
  expect(await getGitStatus(root)).toEqual(after)
  await writeFile(path("other"), Buffer.of(0, 1))
  const binary = await getGitStatus(root)
  await writeFile(path("other"), Buffer.of(0, 2))
  expect((await getGitStatus(root)).snapshotFingerprint).not.toBe(
    binary.snapshotFingerprint,
  )
})

it("changes the snapshot for a new index OID even with identical working bytes", async () => {
  await init()
  await writeFile(path("a"), "one")
  await git("add", "a")
  await writeFile(path("a"), "three")
  const first = await getGitStatus(root)
  await writeFile(path("a"), "two")
  await git("add", "a")
  await writeFile(path("a"), "three")
  const second = await getGitStatus(root)
  expect(second.staged).toEqual(first.staged)
  expect(second.unstaged).toEqual(first.unstaged)
  expect(second.snapshotFingerprint).not.toBe(first.snapshotFingerprint)
})

it("reports unmerged paths even when the working file has been removed", async () => {
  await init()
  await writeFile(path("file"), "base")
  await commit()
  await git("switch", "-c", "other")
  await writeFile(path("file"), "other")
  await commit()
  await git("switch", "main")
  await writeFile(path("file"), "main")
  await commit()
  await expect(git("merge", "other")).rejects.toThrow()
  const conflict = await getGitStatus(root)
  expect(conflict.conflicts).toEqual(["file"])
  await rm(path("file"))
  const removed = await getGitStatus(root)
  expect(removed.conflicts).toEqual(["file"])
  expect(removed.snapshotFingerprint).not.toBe(conflict.snapshotFingerprint)
})

it("reads divergence from a linked checkout's own HEAD and upstream", async () => {
  await init()
  await writeFile(path("a"), "base")
  await commit()
  const linked = path("linked")
  await git("worktree", "add", "-b", "child", linked, "HEAD")
  await git("branch", "--set-upstream-to=main", "child")
  await git("commit", "--allow-empty", "-m", "main")
  await git("-C", linked, "commit", "--allow-empty", "-m", "child")
  expect(await getGitStatus(linked)).toMatchObject({
    headSha: (await git("rev-parse", "child")).trim(),
    branch: "child",
    upstream: "main",
    ahead: 1,
    behind: 1,
    dirty: false,
  })
})

it("keeps bounded stream tails and the subprocess exit status", async () => {
  const result = await runSubprocess(
    process.execPath,
    [
      "-e",
      'process.stdout.write("x".repeat(100000)+"end"); process.stderr.write("y".repeat(100000)+"err"); process.exitCode=3',
    ],
    { cwd: root, timeoutMs: 5000, capture: true },
  )
  expect(result).toMatchObject({
    stdout: `${"x".repeat(32765)}end`,
    stderr: `${"y".repeat(32765)}err`,
    code: 3,
  })
})

it("waits for close before reporting cancellation", async () => {
  const controller = new AbortController()
  const running = runSubprocess(
    process.execPath,
    [
      "-e",
      'require("node:fs").writeFileSync("pid",String(process.pid)); setTimeout(()=>{},10000)',
    ],
    { cwd: root, timeoutMs: 5000, capture: false, signal: controller.signal },
  )
  try {
    await expect
      .poll(() => readFile(path("pid"), "utf8"), { timeout: 3000 })
      .toMatch(/^\d+$/)
  } finally {
    controller.abort()
  }
  await expect(running).resolves.toMatchObject({ stopped: "cancelled" })
  const pid = Number(await readFile(path("pid"), "utf8"))
  expect(() => process.kill(pid, 0)).toThrow()
})

it("distinguishes timeout, pre-abort and spawn failure", async () => {
  const options = { cwd: root, timeoutMs: 100, capture: true }
  await expect(
    runSubprocess(process.execPath, ["-e", "setTimeout(()=>{},5000)"], options),
  ).resolves.toMatchObject({ stopped: "timeout" })
  await expect(
    runSubprocess(path("missing"), [], {
      ...options,
      signal: AbortSignal.abort(),
    }),
  ).rejects.toMatchObject({ name: "AbortError" })
  await expect(
    runSubprocess(path("missing"), [], options),
  ).rejects.toMatchObject({ code: "ENOENT" })
})
