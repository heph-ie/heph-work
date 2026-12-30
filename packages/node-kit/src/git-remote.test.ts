import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { runGit } from "./git.js"
import { getGitRemote, listGitRemotes, parseGitRemote } from "./git-remote.js"

it("normalizes SCP and SSH identities without exposing userinfo", () => {
  const identity = parseGitRemote("git@Forge.EXAMPLE:Org/project.git")
  expect(identity).toEqual({
    protocol: "ssh",
    host: "forge.example",
    port: null,
    path: "Org/project.git",
    url: "ssh://forge.example/Org/project.git",
    hasCredentials: false,
  })
  expect(parseGitRemote("ssh://git@forge.example/Org/project.git")).toEqual(
    identity,
  )
  expect(parseGitRemote("ssh://git:CANARY@[::1]:2222/Org/project.git")).toEqual(
    {
      ...identity,
      host: "[::1]",
      port: 2222,
      url: "ssh://[::1]:2222/Org/project.git",
      hasCredentials: true,
    },
  )
})

it("preserves explicit HTTPS ports, case and decoded Git credential paths", () => {
  expect(
    parseGitRemote(
      "https://CANARY@Forge.EXAMPLE:443/Group/A%20B.git?key=CANARY#CANARY",
    ),
  ).toEqual({
    protocol: "https",
    host: "forge.example",
    port: 443,
    path: "Group/A B.git",
    url: "https://forge.example:443/Group/A%20B.git",
    hasCredentials: true,
  })
  expect(parseGitRemote("https://forge.example/Org/repo")?.port).toBeNull()
})

it("accepts local remotes including absolute paths and file URLs", () => {
  for (const input of ["../a bare repo.git", "/tmp/local.git"]) {
    expect(parseGitRemote(input)).toMatchObject({
      protocol: "file",
      path: input,
    })
  }
  const url = new URL("./fixture.git", import.meta.url)
  expect(parseGitRemote(url.href)).toMatchObject({
    protocol: "file",
    url: url.href,
  })
})

it.each([
  "ext::custom helper",
  "--upload-pack=example",
  "git://host/repo",
  "https:/malformed/repo",
  "https:///org/repo",
  "file:///repo%00name",
  "ssh://user%0A@host/repo",
  "git@-oBad:repo",
  "ssh://%2DoProxyCommand@forge.example/repo",
  "https://forge.example:99999/org/repo",
  "https://forge.example:00080/org/repo",
  "https://forge.example/",
  "https://forge.example//repo",
  "https://forge.example/org/%2e%2e/repo",
  "https://forge.example/org%2Frepo",
  "https://forge.example/org%00repo",
  "https://forge.example/org%0Arepo",
  "https://forge.example/org\\repo",
  "https://forge.example/org\nrepo",
  "https://forge.example/invalid%",
  "https://user:CANARY@/repo",
])("rejects ambiguous or unsafe endpoint %s", (input) => {
  expect(parseGitRemote(input)).toBeNull()
})

it("separates fetch and push URLs, redacts secrets and refuses multiple push targets", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "heph-remotes-"))
  const git = (...args: string[]) => runGit(cwd, args)
  try {
    await git("init", "-q")
    expect(await listGitRemotes(cwd)).toEqual([])
    await git(
      "remote",
      "add",
      "origin",
      "https://user:CANARY@read.example/org/repo.git",
    )
    const initial = await getGitRemote(cwd, "origin")
    expect(initial.fetch).toEqual(initial.push)
    expect(initial.fetch).toMatchObject({
      host: "read.example",
      hasCredentials: true,
    })
    await git(
      "remote",
      "set-url",
      "--push",
      "origin",
      "ssh://git@write.example:2222/org/repo.git",
    )
    const remotes = await listGitRemotes(cwd)
    expect(remotes).toMatchObject([
      {
        name: "origin",
        fetch: initial.fetch,
        push: { host: "write.example", port: 2222 },
      },
    ])
    expect(JSON.stringify(remotes)).not.toContain("CANARY")
    await git(
      "remote",
      "set-url",
      "--add",
      "--push",
      "origin",
      "https://other.example/org/repo.git",
    )
    expect((await getGitRemote(cwd, "origin")).push).toBeNull()
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
