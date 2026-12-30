import { lstat } from "node:fs/promises"
import { join } from "node:path"
import {
  emptyTreeHash,
  GitError,
  HARD_MAX_GIT_FILE_BYTES,
  isUnbornHead,
  resolveCommitSha,
  runGit,
} from "@heph/node-kit/git"
import { utf8Prefix } from "@heph/node-kit/utf8"
import type { HephHostContext } from "@heph/plugin-sdk/host"
import { z } from "zod"
import { changedFiles } from "./diff.js"
import { validPath, validRelativePath } from "./git-actions.js"
import { resolveGitScope } from "./git-scope.js"

const id = z.string().trim().min(1).max(256)
const request = z.strictObject({
  requestId: id,
  workspaceId: id,
  threadId: id.optional(),
  worktreePath: z.string().min(1).optional(),
  locale: z.enum(["zh-CN", "en"]).default("en"),
  providerId: id.optional(),
  modelId: id.optional(),
})
const commit = request.extend({
  mode: z.enum(["staged", "tracked"]).default("staged"),
})
const change = request.extend({
  baseBranch: id,
  headBranch: id.default("HEAD"),
})
type Draft = z.infer<typeof commit> | z.infer<typeof change>
type Git = (args: string[], stdin?: string) => Promise<string>

// Omit the whole patch if either side contains credentials. Redacting
// individual lines could still expose multiline secrets or their context.
const privatePath =
  /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.ssh|\.aws|\.gnupg|\.git-credentials|id_(?:rsa|dsa|ed25519|ecdsa)|[^/]*(?:credentials?|secrets?)[^/]*|node_modules|dist|build|vendor|coverage|pnpm-lock.yaml|package-lock.json|yarn.lock)(?:\/|$)|\.(?:pem|p12|pfx|key|keystore|min\.js|map)$/i
const sensitive =
  /-----BEGIN [^-]*PRIVATE KEY-----|(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|authorization|private[_-]?key)["']?\s*[:=]|bearer\s+\S+|(?:https?|ssh):\/\/[^/\s]+@|(?:gh[pousr]_|github_pat_|sk-|glpat-|xox[baprs]-|AKIA|ASIA)[A-Za-z0-9_-]{8,}/i

async function range(
  git: Git,
  draft: Draft,
  root: string,
  signal: AbortSignal,
) {
  const options = { signal, env: { GIT_OPTIONAL_LOCKS: "0" } }
  if ("mode" in draft) {
    if (draft.mode === "staged") return ["--cached"]
    return [
      (await isUnbornHead(root, options))
        ? await emptyTreeHash(root, options)
        : "HEAD",
    ]
  }
  const resolve = async (name: string) => {
    await git(["check-ref-format", `refs/heads/${name}`])
    return resolveCommitSha(root, name, options)
  }
  const base = await resolve(draft.baseBranch)
  const head = await resolve(draft.headBranch)
  return [(await git(["merge-base", base, head])).trim(), head]
}

async function ignoredPaths(git: Git, paths: string[]) {
  try {
    const ignored = await git(
      ["check-ignore", "--no-index", "-z", "--stdin"],
      `${paths.join("\0")}\0`,
    )
    return new Set(ignored.split("\0"))
  } catch (error) {
    if (error instanceof GitError && error.exitCode === 1)
      return new Set<string>()
    throw error
  }
}

async function excerpt(root: string, draft: Draft, signal: AbortSignal) {
  const git: Git = async (args, stdin) => {
    signal.throwIfAborted()
    return (
      await runGit(root, args, {
        signal,
        stdin,
        rawMachineOutput: true,
        env: { GIT_OPTIONAL_LOCKS: "0" },
      })
    ).stdout
  }
  const args = [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
    "--ignore-submodules=all",
    ...(await range(git, draft, root, signal)),
  ]
  const raw = await git([...args, "--raw", "--no-abbrev", "-z", "--"])
  const files: { path: string; ids: string[]; working: boolean }[] = []
  // Bound the number of subprocesses even for massive generated changes.
  for (const {
    path,
    status,
    leftMode,
    rightMode,
    leftFingerprint,
    rightFingerprint,
  } of changedFiles(raw)) {
    if (status === "U") throw new Error("Resolve conflicts before drafting")
    if (files.length >= 64) break
    if (
      ![leftMode, rightMode].every((m) => /^(?:100644|100755|000000)$/.test(m))
    )
      continue
    if (
      !validRelativePath(path) ||
      privatePath.test(path) ||
      sensitive.test(path)
    )
      continue
    files.push({
      path,
      ids: [leftFingerprint, rightFingerprint].filter(
        (oid) => !/^0+$/.test(oid),
      ),
      working: rightMode !== "000000" && /^0+$/.test(rightFingerprint),
    })
  }
  if (!files.length) return ""
  const ignored = await ignoredPaths(
    git,
    files.map((f) => f.path),
  )
  const ids = files.flatMap((f) => f.ids)
  const sizes = ids.length
    ? (
        await git(
          ["cat-file", "--batch-check=%(objectsize)"],
          `${ids.join("\n")}\n`,
        )
      ).split("\n")
    : []
  const safe = new Set(
    ids.filter(
      (_, i) =>
        /^\d+$/.test(sizes[i]) && Number(sizes[i]) < HARD_MAX_GIT_FILE_BYTES,
    ),
  )
  const budget = ("mode" in draft ? 24 : 48) * 1024
  const patches: string[] = []
  for (const { path, ids, working } of files) {
    if (ignored.has(path) || !ids.every((id) => safe.has(id))) continue
    if (working) {
      if (!(await validPath(root, path))) continue
      const stat = await lstat(join(root, path)).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null
          throw error
        },
      )
      if (!stat?.isFile() || stat.size >= HARD_MAX_GIT_FILE_BYTES) continue
    }
    const patch = await git([
      "--literal-pathspecs",
      ...args,
      "--unified=2",
      "--",
      path,
    ])
    if (
      !patch ||
      patch.includes("\ndiff --git ") ||
      patch.includes("\0") ||
      patch.includes("\ufffd") ||
      /^Binary files /m.test(patch) ||
      sensitive.test(patch)
    )
      continue
    patches.push(utf8Prefix(patch, budget))
  }
  if (!patches.length) return ""
  const share = Math.floor(budget / patches.length) - 1
  return patches.map((p) => utf8Prefix(p, share)).join("\n")
}

export function registerGeneration(ctx: HephHostContext) {
  const active = new Map<
    string,
    { requestId: string; controller: AbortController }
  >()
  async function generate(draft: Draft) {
    const service = ctx.textGeneration
    if (!service) throw new Error("ACP drafting unavailable")
    const purpose = "mode" in draft ? "git-commit" : "change-request"
    const { requestId, locale, providerId, modelId } = draft
    for (const current of active.values())
      if (current.requestId === requestId)
        throw new Error("Duplicate generation request")
    const key = `${draft.workspaceId}\0${draft.threadId ?? ""}\0${purpose}`
    active.get(key)?.controller.abort()
    const controller = new AbortController()
    active.set(key, { requestId, controller })
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(purpose === "git-commit" ? 30_000 : 60_000),
    ])
    try {
      const scope = await resolveGitScope(ctx, draft)
      const diffExcerpt = await excerpt(scope.rootPath, draft, signal)
      signal.throwIfAborted()
      if (!diffExcerpt) throw new Error("No eligible changes to draft")
      const result = await service.generate({
        purpose,
        locale,
        providerId,
        modelId,
        diffExcerpt,
        signal,
      })
      signal.throwIfAborted()
      const current = await resolveGitScope(ctx, draft)
      if (
        current.rootPath !== scope.rootPath ||
        current.worktreeId !== scope.worktreeId
      )
        throw new Error("Git scope changed during generation")
      signal.throwIfAborted()
      return result
    } catch (error) {
      signal.throwIfAborted()
      throw error
    } finally {
      if (active.get(key)?.controller === controller) active.delete(key)
    }
  }
  ctx.rpc.register({
    method: "worktree.generateCommitMessage",
    handler: (raw) => generate(commit.parse(raw)),
  })
  ctx.rpc.register({
    method: "worktree.generateChangeRequestText",
    handler: (raw) => generate(change.parse(raw)),
  })
  ctx.rpc.register({
    method: "worktree.cancelGeneration",
    handler: (raw) => {
      const { requestId } = z.strictObject({ requestId: id }).parse(raw)
      for (const current of active.values())
        if (current.requestId === requestId) {
          current.controller.abort()
          return { cancelled: true }
        }
      return { cancelled: false }
    },
  })
  return () => {
    for (const current of active.values()) current.controller.abort()
    active.clear()
  }
}
