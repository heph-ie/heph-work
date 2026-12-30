import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runGit } from "@heph/node-kit"
import { expect, it, onTestFinished } from "vitest"
import { getCommitFiles, getGitHistory, historyInput } from "./git-history.js"

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "heph-history-"))
  onTestFinished(() => rm(dir, { force: true, recursive: true }))
  const git = async (...args: string[]) =>
    (await runGit(dir, args)).stdout.trim()
  await git("init", "-b", "main")
  await git("config", "user.name", "Alice [git]")
  await git("config", "user.email", "alice@example.org")
  const commit = async (msg: string) => {
    await git("commit", "--allow-empty", "-m", msg)
    return git("rev-parse", "HEAD")
  }
  return { dir, git, commit }
}

it("returns empty unborn history and differentiates invalid refs", async () => {
  const { dir } = await fixture()
  expect(historyInput.parse({}).limit).toBe(50)
  expect(await getGitHistory(dir, {})).toEqual({
    pinnedSha: null,
    commits: [],
    nextCursor: null,
  })
  await expect(getGitHistory(dir, { ref: "missing" })).rejects.toThrow()
})

it("pins traversal across branch changes and preserves both merge parents", async () => {
  const { dir, git, commit } = await fixture()
  const root = await commit("root")
  await git("switch", "-c", "topic")
  const topic = await commit("topic")
  await git("switch", "main")
  const main = await commit("main")
  await git("merge", "--no-ff", "-m", "merge | topic", "topic")
  const merge = await git("rev-parse", "HEAD")
  const first = await getGitHistory(dir, { limit: 1 })
  expect(first.commits).toMatchObject([
    { sha: merge, parents: [main, topic], subject: "merge | topic" },
  ])
  expect(first.nextCursor).toBeTruthy()
  await commit("new tip")
  const next = await getGitHistory(dir, { cursor: first.nextCursor })
  expect(next.pinnedSha).toBe(merge)
  expect(next.nextCursor).toBeNull()
  expect(next.commits.map((c) => c.sha).sort()).toEqual(
    [root, main, topic].sort(),
  )
  expect(next.commits.find((c) => c.sha === root)?.parents).toEqual([])
  await expect(
    getGitHistory(dir, { cursor: first.nextCursor, author: "Bob" }),
  ).rejects.toThrow(/cursor/)
  expect((await getGitHistory(dir, { ref: "topic" })).pinnedSha).toBe(topic)
})

it("uses literal path and author filtering and rejects invalid input", async () => {
  const { dir, git, commit } = await fixture()
  const path = ":(glob)*\n.ts"
  await writeFile(join(dir, path), "hello")
  await git("--literal-pathspecs", "add", "--", path)
  const root = await commit("root")
  await commit("other")
  expect(
    (await getGitHistory(dir, { path, author: "[git]" })).commits,
  ).toMatchObject([{ sha: root }])
  expect((await getGitHistory(dir, { author: ".*" })).commits).toEqual([])
  for (const input of [
    { path: "../file" },
    { ref: "--all" },
    { limit: 0 },
    { cursor: "--all" },
  ])
    await expect(getGitHistory(dir, input)).rejects.toThrow()
})

it("searches literal messages before pagination and binds cursors to filters", async () => {
  const { dir, commit } = await fixture()
  const first = await commit("Fix [API]")
  const second = await commit("change [api]")
  await commit("other")
  const result = await getGitHistory(dir, {
    author: "alice",
    search: "[api]",
    limit: 1,
  })
  expect(result.commits.map((c) => c.sha)).toEqual([second])
  const cursor = result.nextCursor
  expect(cursor).toBeTruthy()
  expect(
    (
      await getGitHistory(dir, { author: "alice", search: "[api]", cursor })
    ).commits.map((c) => c.sha),
  ).toEqual([first])
  await expect(
    getGitHistory(dir, { author: "alice", search: "other", cursor }),
  ).rejects.toThrow(/cursor/)
})

it("returns numstat summaries for roots, renames and first-parent merge diffs", async () => {
  const { dir, git, commit } = await fixture()
  const path = "tab\tfile.txt"
  await writeFile(join(dir, path), "one\ntwo\n")
  await git("add", "--", path)
  const root = await commit("root")
  expect((await getCommitFiles(dir, root)).files).toEqual([
    { path, added: 2, deleted: 0 },
  ])
  await git("switch", "-c", "topic")
  await git("mv", "--", path, "renamed")
  await commit("rename")
  await git("switch", "main")
  await git("merge", "--no-ff", "-m", "merge", "topic")
  expect(
    (await getCommitFiles(dir, await git("rev-parse", "HEAD"))).files,
  ).toEqual([{ path: "renamed", added: 0, deleted: 0 }])
  await expect(getCommitFiles(dir, "--all")).rejects.toThrow()
})
