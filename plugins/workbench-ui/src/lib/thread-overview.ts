import type {
  ArtifactRef,
  DelegatedTask,
  Message,
  ProviderSubagent,
  Turn,
  TurnEvent,
} from "@heph/protocol"
import { providerText } from "./provider-text.js"
import { asRecord, firstNonEmpty } from "./record.js"
import { relativePath, type ToolDiff } from "./tool-diff.js"
import { collectToolCalls, describeTool } from "./turn-event-format.js"

interface FileChange {
  label: string
  filePath?: string
  counts?: Pick<ToolDiff, "added" | "removed">
}

function section() {
  return {
    tasks: [] as (DelegatedTask | ProviderSubagent)[],
    files: new Map<string, FileChange>(),
    checkpoints: new Map<string, ArtifactRef>(),
  }
}
export type OverviewSection = ReturnType<typeof section>

function readEvents(events: readonly TurnEvent[]) {
  const ordered = events.toSorted((a, b) => a.sequence - b.sequence)
  const edits = collectToolCalls(ordered)
    .filter((call) => call.status === "completed")
    .map(describeTool)
    .filter((tool) => tool.icon === "edit" && tool.path)
  const plan = ordered.findLast(
    (e) => e.kind === "plan_step" && !asRecord(e.payload).notice,
  )
  const diffs = ordered
    .filter((e) => e.kind === "diff")
    .map((e) => asRecord(e.payload))
  return { plan, edits, diffs }
}

// Settled turns keep stable event arrays in the store. Avoid re-diffing them
// when another turn streams a token.
const cache = new WeakMap<readonly TurnEvent[], ReturnType<typeof readEvents>>()

function planEntries(event?: TurnEvent) {
  const entries = asRecord(event?.payload).entries
  if (!Array.isArray(entries)) return []
  return entries.flatMap((entry, index) => {
    const { content, status } = asRecord(entry)
    return typeof content === "string" && content.trim()
      ? [
          {
            id: `${event?.id}-${index}`,
            content: providerText(content),
            status,
          },
        ]
      : []
  })
}

export function projectOverview(
  messages: readonly Message[],
  turns: readonly Turn[],
  events: ReadonlyMap<string, readonly TurnEvent[]>,
  tasks: readonly (DelegatedTask | ProviderSubagent)[],
  artifacts: readonly ArtifactRef[],
  root?: string,
) {
  const ordered = messages.toSorted((a, b) => a.sequence - b.sequence)
  const rows = ordered
    .filter((m) => m.authorType === "human" && !m.notice)
    .map((message) => ({ message, ...section() }))
  const byMessage = new Map<string, OverviewSection>()
  const bySequence = new Map<number, OverviewSection>()
  const byArtifact = new Map<string, OverviewSection>()
  const byTurn = new Map<string, OverviewSection>()
  const unlinked = section()
  let current: OverviewSection = unlinked
  for (const row of rows) {
    byMessage.set(row.message.id, row)
    if (row.message.rootRequestId) byMessage.set(row.message.rootRequestId, row)
  }
  for (const message of ordered) {
    if (message.authorType === "human")
      current = byMessage.get(message.id) ?? current
    const owner = byMessage.get(message.rootRequestId ?? "") ?? current
    byMessage.set(message.id, owner)
    bySequence.set(message.sequence, owner)
    for (const id of message.artifactIds ?? []) byArtifact.set(id, owner)
  }
  let tokens = 0
  let latestPlan: TurnEvent | undefined
  function addDiff(owner: OverviewSection, path?: string) {
    const label = providerText(path)
    const key = relativePath(label, root) ?? label
    if (!owner.files.has(key)) owner.files.set(key, { label: key })
  }
  for (const turn of turns.toSorted((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  )) {
    const owner =
      byMessage.get(turn.triggerMessageId ?? "") ??
      bySequence.get(turn.triggerSequence) ??
      unlinked
    byTurn.set(turn.id, owner)
    for (const id of turn.artifactIds ?? []) byArtifact.set(id, owner)
    const usage = turn.tokenUsage
    if (usage)
      tokens += usage.totalTokens ?? usage.inputTokens + usage.outputTokens
    const group = events.get(turn.id)
    if (!group) continue
    const data = cache.get(group) ?? readEvents(group)
    cache.set(group, data)
    if (data.plan) latestPlan = data.plan
    for (const { path, deleted, diff } of data.edits) {
      if (!path) continue
      const relative = relativePath(path, root)
      const label = relative ?? path
      const prior = owner.files.get(label)?.counts
      owner.files.set(label, {
        label,
        filePath: deleted ? undefined : relative,
        counts: diff
          ? {
              added: (prior?.added ?? 0) + diff.added,
              removed: (prior?.removed ?? 0) + diff.removed,
            }
          : prior,
      })
    }
    for (const diff of data.diffs)
      addDiff(owner, firstNonEmpty(diff.path, diff.file))
  }
  function atTime(time: string) {
    return rows.findLast((row) => row.message.createdAt <= time) ?? unlinked
  }
  for (const task of tasks) {
    const owner =
      byTurn.get(task.parentTurnId ?? "") ??
      atTime("createdAt" in task ? task.createdAt : task.startedAt)
    owner.tasks.push(task)
  }
  for (const artifact of artifacts) {
    const owner =
      byTurn.get(artifact.turnId ?? "") ??
      byArtifact.get(artifact.id) ??
      atTime(artifact.createdAt)
    const metadata = asRecord(artifact.metadata)
    if (artifact.kind === "git-checkpoint")
      owner.checkpoints.set(
        firstNonEmpty(metadata.checkpointId) ?? artifact.label,
        artifact,
      )
    else if (/diff|patch/i.test(artifact.kind))
      addDiff(
        owner,
        firstNonEmpty(metadata.path, metadata.file, artifact.label),
      )
  }
  return { tokens, rows, unlinked, plan: planEntries(latestPlan) }
}
