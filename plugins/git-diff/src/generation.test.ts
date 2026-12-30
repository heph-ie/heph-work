import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runGit } from "@heph/node-kit/git"
import type {
  GeneratedText,
  HephHostContext,
  RpcMethodSpec,
  TextGenerationRequest,
} from "@heph/plugin-sdk/host"
import { expect, it, onTestFinished, vi } from "vitest"
import { registerGeneration } from "./generation.js"

async function fixture() {
  const rootPath = await mkdtemp(join(tmpdir(), "heph-draft-"))
  onTestFinished(() => rm(rootPath, { recursive: true, force: true }))
  const git = (...args: string[]) =>
    runGit(rootPath, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      ...args,
    ])
  const write = (name: string, content: string | Buffer) =>
    writeFile(join(rootPath, name), content)
  await git("init", "-b", "main")
  await write("app.ts", "baseline\n")
  await git("add", "app.ts")
  const methods = new Map<string, RpcMethodSpec>()
  const generate = vi.fn(
    async (input: TextGenerationRequest): Promise<GeneratedText> =>
      input.purpose === "git-commit"
        ? { kind: input.purpose, message: "Updated app" }
        : { kind: input.purpose, title: "App", body: "Updated" },
  )
  const workspaceId = "ws"
  const dispatch = vi.fn(async (method: string) => {
    expect(method).toBe("workspace.resolveRoot")
    return { workspaceId, rootPath }
  })
  const dispose = registerGeneration({
    rpc: {
      dispatch,
      register: (spec: RpcMethodSpec) => methods.set(spec.method, spec),
    },
    textGeneration: { generate },
  } as unknown as HephHostContext)
  onTestFinished(dispose)
  const invoke = async (method: string, params: unknown) =>
    methods.get(`worktree.${method}`)?.handler(params)
  const requestId = "r"
  const commit = (params = {}) =>
    invoke("generateCommitMessage", { workspaceId, requestId, ...params })
  const change = (params = {}) =>
    invoke("generateChangeRequestText", {
      workspaceId,
      requestId,
      baseBranch: "main",
      ...params,
    })
  const cancel = (id = requestId) =>
    invoke("cancelGeneration", { requestId: id })
  return {
    rootPath,
    dispose,
    generate,
    write,
    git,
    commit,
    change,
    cancel,
    dispatch,
  }
}

it("drafts the index on unborn HEAD and tracked edits without untracked data", async () => {
  const { write, git, commit, generate } = await fixture()
  await write("app.ts", "unstaged\n")
  await write("untracked", "UNTRACKED_CANARY")
  await expect(commit({ locale: "zh-CN" })).resolves.toEqual({
    kind: "git-commit",
    message: "Updated app",
  })
  const staged = generate.mock.calls[0][0]
  expect(staged.locale).toBe("zh-CN")
  expect(staged.providerId).toBeUndefined()
  expect(staged.diffExcerpt).toContain("+baseline")
  expect(staged.diffExcerpt).not.toMatch(/unstaged|CANARY/)
  await commit({ mode: "tracked" })
  expect(generate.mock.calls[1][0].diffExcerpt).toContain("+unstaged")
  expect(generate.mock.calls[1][0].diffExcerpt).not.toMatch(/baseline|CANARY/)
  expect((await git("show", ":app.ts")).stdout).toBe("baseline\n")
})

it("excludes ignored, binary, generated, oversized and credential-bearing patches before limiting UTF-8 per file", async () => {
  const { write, git, commit, generate } = await fixture()
  await write(".gitignore", "omit\n")
  await write("omit", "IGNORED_CANARY")
  await write("picture", Buffer.from("\0BINARY_CANARY"))
  await write(".env.local", "PRIVATE_CANARY")
  await write("config.ts", "export const apiKey = 'SECRET_CANARY'")
  await write("package-lock.json", "GENERATED_CANARY")
  await write("large", `LARGE_CANARY${"a".repeat(5 * 1024 * 1024)}`)
  await write("app.ts", "文件".repeat(14_000))
  await write("z.ts", "also visible")
  await git("add", "-f", ".")
  await commit()
  const { diffExcerpt } = generate.mock.calls[0][0]
  expect(diffExcerpt).not.toMatch(/CANARY|\ufffd|picture/)
  expect(diffExcerpt).toContain("文件")
  expect(diffExcerpt).toContain("also visible")
  expect(Buffer.byteLength(diffExcerpt)).toBeLessThanOrEqual(24 * 1024)
})

it("drafts only the committed change from a branch pair's merge base", async () => {
  const { git, write, change, generate } = await fixture()
  await git("commit", "-m", "base")
  await git("switch", "-c", "feature")
  await write("app.ts", `feature\n${"界".repeat(20_000)}`)
  await git("commit", "-am", "feature")
  await git("switch", "main")
  await write("app.ts", "other side\n")
  await git("commit", "-am", "diverge")
  await write("app.ts", "unstaged\n")
  await expect(
    change({ headBranch: "feature", providerId: "codex", modelId: "small" }),
  ).resolves.toMatchObject({
    kind: "change-request",
    title: "App",
  })
  const { diffExcerpt } = generate.mock.calls[0][0]
  expect(generate.mock.calls[0][0]).toMatchObject({
    providerId: "codex",
    modelId: "small",
  })
  expect(diffExcerpt).toContain("-baseline")
  expect(diffExcerpt).toContain("+feature")
  expect(diffExcerpt).not.toMatch(/other side|unstaged|\ufffd/)
  expect(Buffer.byteLength(diffExcerpt)).toBeGreaterThan(24 * 1024)
  expect(Buffer.byteLength(diffExcerpt)).toBeLessThanOrEqual(48 * 1024)
})

it("rejects unregistered roots, raw prompts, invalid refs and empty selections", async () => {
  const { commit, change, generate, git } = await fixture()
  await expect(commit({ workspaceId: "other" })).rejects.toThrow(/scope/)
  await expect(commit({ diffExcerpt: "untrusted" })).rejects.toThrow()
  await expect(change({ baseBranch: "main:app.ts" })).rejects.toThrow()
  await git("commit", "-m", "base")
  await expect(commit()).rejects.toThrow(/eligible/)
  expect(generate).not.toHaveBeenCalled()
})

it.each(["cancel", "replace", "dispose"])(
  "ignores a late ACP response after %s",
  async (mode) => {
    const { commit, cancel, generate, dispose } = await fixture()
    const deferred = Promise.withResolvers<GeneratedText>()
    const started = Promise.withResolvers<void>()
    generate.mockImplementationOnce(() => {
      started.resolve()
      return deferred.promise
    })
    const pending = commit()
    await Promise.race([started.promise, pending])
    await expect(cancel("different")).resolves.toEqual({ cancelled: false })
    await expect(commit()).rejects.toThrow(/Duplicate/)
    const signal = generate.mock.calls[0][0].signal
    expect(signal.aborted).toBe(false)
    if (mode === "cancel")
      await expect(cancel()).resolves.toEqual({ cancelled: true })
    if (mode === "dispose") dispose()
    if (mode === "replace")
      await expect(commit({ requestId: "next" })).resolves.toMatchObject({
        message: "Updated app",
      })
    expect(signal.aborted).toBe(true)
    deferred.resolve({ kind: "git-commit", message: "late" })
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    await expect(cancel()).resolves.toEqual({ cancelled: false })
  },
)

it("refuses to return a draft after its workspace disappeared", async () => {
  const { dispatch, generate, commit } = await fixture()
  generate.mockImplementationOnce(async () => {
    dispatch.mockRejectedValueOnce(new Error("Workspace unavailable"))
    return { kind: "git-commit", message: "stale" }
  })
  await expect(commit()).rejects.toThrow("Workspace unavailable")
})

it.each([{ workspaceId: "other" }, { threadId: "thread" }])(
  "keeps a draft running when another scope generates (%o)",
  async (scope) => {
    const { rootPath, commit, generate, dispatch } = await fixture()
    dispatch.mockImplementation(
      async (_method: string, params?: { workspaceId: string }) => ({
        workspaceId: params?.workspaceId ?? "ws",
        rootPath,
      }),
    )
    const deferred = Promise.withResolvers<GeneratedText>()
    const started = Promise.withResolvers<void>()
    generate.mockImplementationOnce(() => {
      started.resolve()
      return deferred.promise
    })
    const first = commit()
    await Promise.race([started.promise, first])
    await expect(
      commit({ ...scope, requestId: "second" }),
    ).resolves.toMatchObject({ message: "Updated app" })
    expect(generate.mock.calls[0][0].signal.aborted).toBe(false)
    deferred.resolve({ kind: "git-commit", message: "first" })
    await expect(first).resolves.toMatchObject({ message: "first" })
  },
)
