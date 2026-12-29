import {
  type UsageAggregateInput,
  UsageAggregateInputSchema,
  type UsageAggregateResult,
  UsageAggregateResultSchema,
} from "@heph/protocol"
import type { HephStore } from "./repositories.js"

// Only accept nonnegative integer counters. SQLite otherwise coerces strings
// and booleans to numbers when summing untrusted provider metadata.
function counter(field: string) {
  const path = `'$.${field}'`
  return `CASE WHEN json_type(metadata, ${path}) = 'integer'
    AND json_extract(metadata, ${path}) BETWEEN 0 AND 9007199254740991
    THEN json_extract(metadata, ${path}) END`
}

const counts = `
  COALESCE(SUM(input), 0) AS inputTokens,
  COALESCE(SUM(output), 0) AS outputTokens,
  COALESCE(SUM(cache_read), 0) AS cacheReadTokens,
  COALESCE(SUM(cache_write), 0) AS cacheWriteTokens,
  COUNT(*) AS turnCount`

// One snapshot for all five breakdowns. Keep names and titles out of the
// materialized rows and look them up only after grouping.
const query = `
WITH source AS (
  SELECT t.thread_id, th.workspace_id, t.agent_profile_id, t.created_at,
    t.duration_ms, CASE WHEN json_valid(t.token_usage) THEN t.token_usage END AS metadata
  FROM turns t JOIN threads th ON th.id = t.thread_id
  WHERE ($workspace IS NULL OR th.workspace_id = $workspace)
    AND ($since IS NULL OR julianday(t.created_at) >= julianday($since))
), usage AS MATERIALIZED (
  SELECT thread_id, workspace_id, agent_profile_id, created_at, duration_ms,
    COALESCE(${counter("inputTokens")}, 0) AS input,
    COALESCE(${counter("outputTokens")}, 0) AS output,
    COALESCE(${counter("cacheReadTokens")}, 0) AS cache_read,
    COALESCE(${counter("cacheWriteTokens")}, 0) AS cache_write,
    ${counter("totalTokens")} AS reported,
    CASE WHEN json_type(metadata, '$.modelId') = 'text'
      THEN NULLIF(trim(json_extract(metadata, '$.modelId')), '') END AS model
  FROM source
), summary AS (
  SELECT 'totals' AS kind, NULL AS key, NULL AS modelId, ${counts},
    COALESCE(SUM(COALESCE(reported, input + output)), 0) AS totalTokens,
    COALESCE(SUM(duration_ms), 0) AS durationMs, NULL AS lastActivityAt
  FROM usage
  UNION ALL
  SELECT 'byDay', date(created_at), NULL, ${counts}, NULL, NULL, NULL
  FROM usage GROUP BY date(created_at)
  UNION ALL
  SELECT 'byWorkspace', workspace_id, NULL, ${counts}, NULL, NULL, NULL
  FROM usage GROUP BY workspace_id
  UNION ALL
  SELECT 'byAgent', agent_profile_id, model, ${counts}, NULL, NULL, NULL
  FROM usage GROUP BY agent_profile_id, model
  UNION ALL
  SELECT * FROM (
    SELECT 'topThreads', thread_id, NULL, ${counts},
      SUM(COALESCE(reported, input + output)) AS totalTokens, NULL,
      MAX(created_at) AS lastActivityAt
    FROM usage GROUP BY thread_id
    ORDER BY totalTokens DESC, lastActivityAt DESC, thread_id LIMIT 20
  )
)
SELECT s.*, s.key AS date, w.id AS workspaceId, w.name AS workspaceName,
  a.id AS agentProfileId, a.name AS agentName, a.provider_id AS providerId,
  th.id AS threadId, th.channel_id AS channelId, COALESCE(th.title, c.name) AS title
FROM summary s
LEFT JOIN threads th ON s.kind = 'topThreads' AND th.id = s.key
LEFT JOIN channels c ON c.id = th.channel_id
LEFT JOIN workspaces w ON w.id = CASE WHEN s.kind = 'byWorkspace' THEN s.key ELSE th.workspace_id END
LEFT JOIN agent_profiles a ON s.kind = 'byAgent' AND a.id = s.key
ORDER BY s.kind, s.totalTokens DESC, s.lastActivityAt DESC, s.key, s.modelId
`

export class UsageRepo {
  constructor(private readonly store: HephStore) {}

  aggregate(input: UsageAggregateInput = {}): UsageAggregateResult {
    const { workspaceId, sinceIso } = UsageAggregateInputSchema.parse(input)
    const rows = this.store.sql(query).all({
      $workspace: workspaceId ?? null,
      $since: sinceIso ?? null,
    })
    const groups = Object.groupBy(rows, (row) => String(row.kind))
    for (const row of groups.byAgent ?? []) {
      if (row.modelId === null) delete row.modelId
    }
    return UsageAggregateResultSchema.parse({
      totals: groups.totals?.[0],
      byDay: groups.byDay ?? [],
      byWorkspace: groups.byWorkspace ?? [],
      byAgent: groups.byAgent ?? [],
      topThreads: groups.topThreads ?? [],
    })
  }
}
