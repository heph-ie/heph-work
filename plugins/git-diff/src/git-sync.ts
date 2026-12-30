import { gitObjectId } from "@heph/node-kit"
import {
  getGitStatus,
  readTrackedStatus,
  resolveCommitSha,
  runGit,
} from "@heph/node-kit/git"
import {
  GitTransportCodeSchema,
  type HephHostContext,
} from "@heph/plugin-sdk/host"
import { z } from "zod"

export const syncMethods = [
  "fetch",
  "pull",
  "push",
  "stash",
  "stashList",
  "unstash",
  "mergeBranch",
] as const

type SyncMethod = (typeof syncMethods)[number]
type TransportContext = Pick<HephHostContext, "gitTransport">

const name = z
  .string()
  .min(1)
  .regex(/^[^-\s:\0][^\s:\0]*$/)
const oid = z.string().regex(gitObjectId)
const networkInput = z.object({
  remote: name.optional(),
  accountId: z.string().min(1).optional(),
})
const reviewedInput = networkInput.extend({
  expectedBranch: name.optional(),
  expectedHead: oid.nullable().optional(),
  expectedRemote: name.optional(),
})
const pullInput = reviewedInput.extend({
  branch: name.optional(),
  strategy: z.literal("ff-only"),
})
const pushInput = reviewedInput.extend({
  branch: name.optional(),
  setUpstream: z.boolean().optional(),
})
const stashInput = z.object({
  message: z.string().trim().min(1).optional(),
  includeUntracked: z.boolean().optional(),
})
const unstashInput = z.object({
  stashOid: oid,
  mode: z.enum(["apply", "pop"]).default("apply"),
})
const mergeInput = z.object({
  sourceRef: name,
  expectedSourceSha: oid,
  expectedTargetBranch: name,
  expectedTargetSha: oid,
  strategy: z.enum(["ff-only", "merge", "no-ff", "squash"]),
})

async function syncRemote(
  { gitTransport }: TransportContext,
  operation: "fetch" | "pull" | "push",
  dir: string,
  workspaceId: string,
  raw: unknown,
) {
  if (!gitTransport) throw new Error("Git transport unavailable")
  const input: z.infer<typeof reviewedInput> & {
    branch?: string
    setUpstream?: boolean
  } = (
    operation === "pull"
      ? pullInput
      : operation === "push"
        ? pushInput
        : networkInput
  ).parse(raw)
  const review =
    input.expectedHead !== undefined ? await readTrackedStatus(dir) : undefined
  const current = review
    ? review.detached
      ? ""
      : review.branch
    : (await runGit(dir, ["branch", "--show-current"])).stdout.trim()
  const stale = { ok: false, code: "STALE_REVIEW" } as const
  if (
    (input.expectedBranch && input.expectedBranch !== current) ||
    (review && input.expectedHead !== review.headSha) ||
    (operation === "push" &&
      (input.expectedBranch || input.expectedHead !== undefined) &&
      input.branch &&
      input.branch !== current)
  )
    return stale
  if (!current && operation !== "fetch")
    throw new Error("Select a local branch before synchronizing")
  const [pushRemote, upstreamRemote, upstreamRef] = current
    ? (
        await runGit(dir, [
          "for-each-ref",
          "--format=%(push:remotename)%00%(upstream:remotename)%00%(upstream:remoteref)",
          `refs/heads/${current}`,
        ])
      ).stdout
        .trimEnd()
        .split("\0")
    : []
  const remote = name.parse(
    input.remote ??
      ((operation === "push" && pushRemote) || upstreamRemote || "origin"),
  )
  if (input.expectedRemote && input.expectedRemote !== remote) return stale
  const branch =
    operation === "fetch"
      ? undefined
      : input.branch ||
        (operation === "pull" &&
          remote === upstreamRemote &&
          upstreamRef?.replace(/^refs\/heads\//, "")) ||
        current
  const args = [operation, "--no-recurse-submodules"]
  if (operation === "pull")
    args.push("--no-rebase", "--ff-only", "--no-autostash")
  if (operation === "push") {
    args.push("--no-follow-tags")
    if (input.setUpstream) args.push("--set-upstream")
  }
  args.push("--", remote)
  if (branch) {
    const ref = `refs/heads/${branch}`
    await runGit(dir, ["check-ref-format", ref])
    args.push(operation === "push" ? `${ref}:${ref}` : ref)
  }
  // Never interpret a caller's remote string as a URL or filesystem path.
  const configured = (await runGit(dir, ["remote"])).stdout.split("\n")
  if (!configured.includes(remote)) {
    if (input.expectedRemote) return stale
    return {
      ok: false,
      branch,
      remote,
      code: "UNKNOWN_REMOTE",
      error: "Remote not configured",
    }
  }
  try {
    await gitTransport.run(dir, args, {
      operation,
      remote,
      workspaceId,
      accountId: input.accountId,
    })
    return { ok: true, branch, remote }
  } catch (failure) {
    const code = GitTransportCodeSchema.catch("GIT_FAILED").parse(
      (failure as { code?: unknown } | null)?.code,
    )
    const error =
      code === "NON_FAST_FORWARD"
        ? "Branches have diverged. Review and merge the remote changes before retrying."
        : code
    return { ok: false, branch, remote, code, error }
  }
}

async function stashList(dir: string) {
  const { stdout } = await runGit(dir, [
    "stash",
    "list",
    "-z",
    "--format=%H%x00%ct%x00%gs",
  ])
  const fields = stdout.split("\0")
  const stashes = []
  for (let i = 0; i < fields.length - 1; i += 3) {
    stashes.push({
      stashOid: fields[i],
      timestamp: Number(fields[i + 1]) * 1000,
      subject: fields[i + 2],
    })
  }
  return stashes
}

async function unstash(dir: string, raw: unknown) {
  const { stashOid, mode } = unstashInput.parse(raw)
  const locate = async () =>
    (await stashList(dir)).findIndex((item) => item.stashOid === stashOid)
  if ((await locate()) < 0) throw new Error("Stash no longer exists")
  await runGit(dir, ["stash", "apply", stashOid])
  if (mode === "pop") {
    // External clients can change reflog positions while application runs.
    const index = await locate()
    if (index < 0) return { ok: true, applied: true, dropped: false }
    await runGit(dir, ["stash", "drop", `stash@{${index}}`])
  }
  return { ok: true, applied: true, dropped: mode === "pop" }
}

async function mergeBranch(dir: string, raw: unknown) {
  const {
    sourceRef,
    expectedSourceSha,
    expectedTargetBranch,
    expectedTargetSha,
    strategy,
  } = mergeInput.parse(raw)
  await runGit(dir, ["check-ref-format", "--allow-onelevel", sourceRef])
  const sourceSha = await resolveCommitSha(dir, sourceRef)
  if (sourceSha !== expectedSourceSha)
    return { ok: false, code: "STALE_REVIEW", actualSourceSha: sourceSha }
  const status = await getGitStatus(dir)
  if (
    status.branch !== expectedTargetBranch ||
    status.headSha !== expectedTargetSha
  )
    return { ok: false, code: "STALE_REVIEW", actualTargetSha: status.headSha }
  if (status.dirty || status.detached || status.unborn)
    throw new Error("Merge requires a clean checked-out branch")
  const flags = {
    "ff-only": "--ff-only",
    merge: "--ff",
    "no-ff": "--no-ff",
    squash: "--squash",
  }
  try {
    await runGit(dir, [
      "merge",
      "--no-autostash",
      "--no-edit",
      "--no-overwrite-ignore",
      flags[strategy],
      sourceSha,
    ])
    if (strategy === "squash" && (await getGitStatus(dir)).staged.length)
      await runGit(dir, ["commit", "-m", `Squash merge ${sourceRef}`])
  } catch (error) {
    // Squash does not write MERGE_HEAD, so merge --abort cannot recover it.
    if (strategy === "squash" && (await getGitStatus(dir)).dirty)
      await runGit(dir, ["reset", "--merge", "HEAD"])
    throw error
  }
  return { ok: true, sourceSha, sha: await resolveCommitSha(dir) }
}

/** Called after workspace resolution and acquisition of the shared Git locks. */
export async function runSync(
  ctx: TransportContext,
  method: SyncMethod,
  dir: string,
  workspaceId: string,
  raw: unknown,
) {
  switch (method) {
    case "stashList":
      return stashList(dir)
    case "stash": {
      const { message, includeUntracked } = stashInput.parse(raw)
      const before = (await stashList(dir)).length
      await runGit(dir, [
        "stash",
        "push",
        ...(includeUntracked ? ["--include-untracked"] : []),
        ...(message ? ["--message", message] : []),
      ])
      const after = await stashList(dir)
      return {
        ok: true,
        stashOid: before < after.length ? after[0].stashOid : null,
      }
    }
    case "unstash":
      return unstash(dir, raw)
    case "mergeBranch":
      return mergeBranch(dir, raw)
    default:
      return syncRemote(ctx, method, dir, workspaceId, raw)
  }
}
