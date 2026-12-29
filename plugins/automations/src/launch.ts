import { isNonGitError } from "@heph/node-kit/git"
import {
  type HephHostContext,
  launchIsolatedExecution,
} from "@heph/plugin-sdk/host"
import type { Automation } from "@heph/protocol"

export function launch(
  ctx: HephHostContext,
  item: Automation,
  record: Parameters<typeof launchIsolatedExecution>[1]["record"],
  signal: AbortSignal,
  attemptId: string,
) {
  return launchIsolatedExecution(ctx, {
    origin: { kind: "automation", sourceId: item.id, attemptId },
    workspaceId: item.workspaceId,
    agentProfileId: item.agentProfileId,
    isolation: item.isolation,
    executionConfig:
      item.model || item.configOptions
        ? { model: item.model, configOptions: item.configOptions }
        : undefined,
    title: `[Auto] ${item.name}`,
    body: item.prompt,
    signal,
    attemptId,
    record,
    isNonGitError,
  })
}
