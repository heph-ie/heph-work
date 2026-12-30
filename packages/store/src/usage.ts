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
  COALESCE(SUM(COALESCE(reported, input + output + cache_read + cache_write)), 0) AS totalTokens,
  COUNT(*) AS turnCount`

// One snapshot for all breakdowns. Keep names and titles out of the
// materialized rows and look them up only after grouping.
const query = `
WITH source AS (
  SELECT t.thread_id, th.workspace_id, a.provider_id, t.created_at,
    t.duration_ms, CASE WHEN json_valid(t.token_usage) THEN t.token_usage END AS metadata
  FROM turns t JOIN threads th ON th.id = t.thread_id
  JOIN agent_profiles a ON a.id = t.agent_profile_id
  WHERE ($workspace IS NULL OR th.workspace_id = $workspace)
    AND ($since IS NULL OR julianday(t.created_at) >= julianday($since)
      OR julianday(t.created_at) >= julianday($dailySince))
), history AS MATERIALIZED (
  SELECT thread_id, workspace_id, provider_id, created_at, duration_ms,
    COALESCE(${counter("inputTokens")}, 0) AS input,
    COALESCE(${counter("outputTokens")}, 0) AS output,
    COALESCE(${counter("cacheReadTokens")}, 0) AS cache_read,
    COALESCE(${counter("cacheWriteTokens")}, 0) AS cache_write,
    ${counter("totalTokens")} AS reported,
    COALESCE(CASE WHEN json_type(metadata, '$.modelId') = 'text'
      THEN NULLIF(trim(json_extract(metadata, '$.modelId'), $whitespace), '') END, 'unknown') AS model
  FROM source
), usage AS (
  SELECT * FROM history WHERE $since IS NULL OR julianday(created_at) >= julianday($since)
), summary AS (
  SELECT 'totals' AS kind, NULL AS key, NULL AS providerId, NULL AS modelId, ${counts},
    COALESCE(SUM(duration_ms), 0) AS durationMs, NULL AS lastActivityAt
  FROM usage
  UNION ALL
  SELECT 'byDay', date(created_at), NULL, NULL, ${counts}, NULL, NULL
  FROM history GROUP BY date(created_at)
  UNION ALL
  SELECT 'byWorkspace', workspace_id, NULL, NULL, ${counts}, NULL, NULL
  FROM usage GROUP BY workspace_id
  UNION ALL
  SELECT 'byAgent', NULL, provider_id, NULL, ${counts}, NULL, NULL
  FROM usage GROUP BY provider_id
  UNION ALL
  SELECT 'byModel', NULL, NULL, model, ${counts}, NULL, NULL
  FROM usage GROUP BY model
  UNION ALL
  SELECT 'costBuckets', workspace_id, provider_id, model, ${counts}, NULL, NULL
  FROM usage GROUP BY workspace_id, provider_id, model
  UNION ALL
  SELECT * FROM (
    SELECT 'topThreads', thread_id, NULL, NULL, ${counts}, NULL,
      MAX(created_at) AS lastActivityAt
    FROM usage GROUP BY thread_id
    ORDER BY totalTokens DESC, lastActivityAt DESC, thread_id LIMIT 20
  )
)
SELECT s.*, s.key AS date, w.id AS workspaceId, w.name AS workspaceName,
  th.id AS threadId, th.channel_id AS channelId, COALESCE(th.title, c.name) AS title
FROM summary s
LEFT JOIN threads th ON s.kind = 'topThreads' AND th.id = s.key
LEFT JOIN channels c ON c.id = th.channel_id
LEFT JOIN workspaces w ON w.id = CASE WHEN s.kind IN ('byWorkspace', 'costBuckets') THEN s.key ELSE th.workspace_id END
ORDER BY s.kind, CASE WHEN s.kind = 'byDay' THEN s.key END,
  s.totalTokens DESC, s.lastActivityAt DESC, s.key, s.providerId, s.modelId
`

export class UsageRepo {
  constructor(private readonly store: HephStore) {}

  aggregate(input: UsageAggregateInput = {}): UsageAggregateResult {
    const { workspaceId, sinceIso, dailySinceIso } =
      UsageAggregateInputSchema.parse(input)
    const rows = this.store.sql(query).all({
      $whitespace: " \t\n\r\v\f\u00a0\u3000",
      $workspace: workspaceId ?? null,
      $dailySince: dailySinceIso ?? null,
      $since: sinceIso ?? null,
    })
    const groups = Object.groupBy(rows, (row) => String(row.kind))
    return UsageAggregateResultSchema.parse({
      totals: groups.totals?.[0],
      byDay: groups.byDay ?? [],
      byWorkspace: groups.byWorkspace ?? [],
      byAgent: groups.byAgent ?? [],
      byModel: groups.byModel ?? [],
      costBuckets: groups.costBuckets ?? [],
      topThreads: groups.topThreads ?? [],
    })
  }
}
