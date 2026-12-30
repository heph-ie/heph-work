import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { HARD_MAX_GIT_FILE_BYTES, runGit } from "@heph/node-kit/git"
import { afterEach, expect, it } from "vitest"
import { getReviewSnapshot } from "./diff.js"
import { discardVersions } from "./git-actions.js"
import { ImageDiffStore } from "./image-diff.js"

const roots: string[] = []
async function fixture() {
  const top = await realpath(await mkdtemp(join(tmpdir(), "heph-pair-")))
  roots.push(top)
  const git = async (...args: string[]) =>
    (
      await runGit(top, [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.test",
        ...args,
      ])
    ).stdout.trim()
  const write = (name: string, content: string | Buffer) =>
    writeFile(join(top, name), content)
  await git("init", "-b", "main")
  return { top, git, write }
}
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true })
})

it("separates HEAD, index, working files and untracked material without touching the index", async () => {
  const { top, git, write } = await fixture()
  const path = "*"
  await write(path, "first\n")
  await git("add", "-A")
  expect(
    await getReviewSnapshot(top, "HEAD", { kind: "staged" }),
  ).toMatchObject({ headSha: null, diff: expect.stringContaining("+first") })
  await git("commit", "-m", "base")
  await write(path, "index\n")
  await git("add", "-A")
  await write(path, "later\n")
  await write("other", "private\n")
  const initial = await readFile(join(top, ".git/index"))
  const staged = await getReviewSnapshot(top, "HEAD", { kind: "staged", path })
  const work = await getReviewSnapshot(top, "HEAD", { kind: "unstaged", path })
  expect(staged.diff).toContain("-first\n+index")
  expect(staged.discardReviews).toEqual([])
  expect(work.diff).toContain("-index\n+later")
  expect(work.diff).not.toContain("private")
  expect(staged.rightFingerprint).toBe(await git("rev-parse", ":*"))
  expect(work.leftFingerprint).toBe(staged.rightFingerprint)
  expect(work.rightFingerprint).toBe(await git("hash-object", path))
  expect(
    await getReviewSnapshot(top, "HEAD", { kind: "untracked" }),
  ).toMatchObject({
    files: [{ path: "other", status: "A" }],
    discardReviews: [{ path: "other" }],
    diff: expect.stringContaining("+private"),
  })
  expect(
    (await getReviewSnapshot(top, "HEAD", { kind: "unstaged" })).files,
  ).toHaveLength(1)
  await write(path, "other\n")
  const next = await getReviewSnapshot(top, "HEAD", { kind: "unstaged", path })
  expect(next.rightFingerprint).not.toBe(work.rightFingerprint)
  expect(await readFile(join(top, ".git/index"))).toEqual(initial)
}, 15000)

it("pins root, renames with embedded newlines and both parents of a merge", async () => {
  const { top, git, write } = await fixture()
  await write("old", "initial\n")
  await git("add", "old")
  await git("commit", "-m", "root")
  const root = await git("rev-parse", "HEAD")
  await git("switch", "-c", "side")
  const path = "new\tfile\nname"
  await git("mv", "old", path)
  await git("commit", "-m", "move")
  const side = await git("rev-parse", "HEAD")
  await git("switch", "main")
  await write("main", "main\n")
  await git("add", "main")
  await git("commit", "-m", "main")
  const main = await git("rev-parse", "HEAD")
  await git("merge", "--no-edit", "side")
  const sha = await git("rev-parse", "HEAD")
  await write("main", "unrelated")
  const kind = "commit"
  expect(
    await getReviewSnapshot(top, "HEAD", { kind, sha: root }),
  ).toMatchObject({
    parentSha: null,
    diff: expect.stringContaining("+initial"),
    files: [{ path: "old" }],
  })
  expect(
    await getReviewSnapshot(top, "HEAD", { kind, sha, path }),
  ).toMatchObject({
    parentSha: main,
    files: [{ originalPath: "old", path }],
    diff: expect.stringContaining("rename from old"),
  })
  expect(
    await getReviewSnapshot(top, "HEAD", { kind, sha, parentIndex: 1 }),
  ).toMatchObject({
    parentSha: side,
    files: [{ path: "main" }],
    diff: expect.stringContaining("+main"),
    discardReviews: [],
  })
  await expect(
    getReviewSnapshot(top, "HEAD", { kind, sha, parentIndex: 2 }),
  ).rejects.toThrow(/parent/)
  await expect(
    getReviewSnapshot(top, "HEAD", { kind, sha: "HEAD" }),
  ).rejects.toThrow()
  await expect(
    getReviewSnapshot(top, "HEAD", { kind, sha, path: "../other" }),
  ).rejects.toThrow()
}, 15000)

it("pins both staged image sides even after the working file changes", async () => {
  const { top, write, git } = await fixture()
  const path = "preview.gif"
  const bytes = Buffer.from(
    "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
    "base64",
  )
  const initial = Buffer.from(bytes)
  initial[13] = 1
  await write(path, initial)
  await git("add", path)
  await git("commit", "-m", "image")
  await write(path, bytes)
  await git("add", path)
  await write(path, "replacement")
  const images = new ImageDiffStore()
  const result = await getReviewSnapshot(
    top,
    "HEAD",
    { kind: "staged", path },
    images,
  )
  expect(result.images).toMatchObject([
    {
      path,
      before: { mimeType: "image/gif", oid: result.leftFingerprint },
      after: { mimeType: "image/gif", oid: result.rightFingerprint },
    },
  ])
  expect(
    await images.serve(
      `/api/git-image?side=after&handle=${result.images[0].handle}`,
    ),
  ).toMatchObject({ status: 200, body: bytes })
})

it("includes a discard token at exactly 5 MiB but skips larger files", async () => {
  const { top, write } = await fixture()
  await write("at", Buffer.alloc(HARD_MAX_GIT_FILE_BYTES))
  await write("over", Buffer.alloc(HARD_MAX_GIT_FILE_BYTES + 1))
  expect([...(await discardVersions(top)).keys()]).toEqual(["at"])
})
