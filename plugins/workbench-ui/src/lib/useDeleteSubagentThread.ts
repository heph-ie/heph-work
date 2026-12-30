import type { DelegatedTask } from "@heph/protocol"
import { useRef } from "react"
import { useApp } from "../app-context.js"
import {
  isDelegatedTaskActive,
  selectThreadActivity,
} from "./thread-activity.js"
import { useDangerConfirm } from "./useDangerConfirm.js"
import { useActivityInput } from "./useThreadActivity.js"

export function useWorktreesKept() {
  const { t, toast, navigate } = useApp()
  return (count: number) => {
    if (!count) return
    toast.show({
      tone: "warn",
      title: `${t.worktreesKept} · ${count}`,
      action: {
        label: t.workspaces,
        onClick: () => navigate({ kind: "settings-workspaces" }),
      },
    })
  }
}

function settled(
  task: DelegatedTask,
  activity: ReturnType<typeof useActivityInput>,
) {
  if (task.detachedAt || isDelegatedTaskActive(task.status)) return false
  const child = activity.threads.get(task.childThreadId)
  if (child && child.parentThreadId !== task.parentThreadId) return false
  return !selectThreadActivity(activity, task.childThreadId).busy
}

export function useDeleteSubagentThread() {
  const { client, stores, inspector, setInspector, t, toast } = useApp()
  const current = useRef(inspector)
  current.current = inspector
  const activity = useActivityInput()
  const confirm = useDangerConfirm()
  const worktreesKept = useWorktreesKept()

  async function deleteMany(threadIds: readonly string[]) {
    const ids = new Set(threadIds)
    if (!ids.size) return
    const generation = client.endpointGeneration
    const single = ids.size === 1
    if (
      !(await confirm(
        single ? t.confirmDeleteThread : t.confirmDeleteFinished(ids.size),
        single ? t.deleteThread : t.clearFinishedRuns(ids.size),
        t.deleteFinishedDescription,
      ))
    )
      return
    const retained = new Set<string>()
    try {
      for (const threadId of ids) {
        if (generation !== client.endpointGeneration) return
        // A run can resume or detach while the dialog or a prior RPC is open.
        const task = stores.delegatedTask
          .getSnapshot()
          .find((row) => row.childThreadId === threadId)
        if (!task || !settled(task, stores.activity.getSnapshot())) continue
        const result = await client.call<{
          deletedChildThreadIds: string[]
          retainedWorktreeIds: string[]
        }>("thread.delete", { threadId })
        if (generation !== client.endpointGeneration) return
        const deleted = new Set([
          threadId,
          ...(result.deletedChildThreadIds ?? []),
        ])
        stores.removeThreads(deleted, task.workspaceId)
        for (const id of result.retainedWorktreeIds ?? []) retained.add(id)
        const open = current.current
        if (
          open?.kind === "subagent" &&
          ("childThreadId" in open
            ? deleted.has(open.childThreadId)
            : deleted.has(open.parentThreadId))
        )
          setInspector(null)
      }
    } catch (error) {
      if (generation !== client.endpointGeneration) return
      toast.show({
        title: error instanceof Error ? error.message : t.requestFailed,
        tone: "fail",
      })
    }
    worktreesKept(retained.size)
  }

  return {
    canDelete: (task: DelegatedTask) => settled(task, activity),
    deleteMany,
  }
}
