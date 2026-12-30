import type { DatabaseSync } from "node:sqlite"
import { deliverySql } from "./deliveries.js"

interface Migration {
  sql: string
  disableForeignKeys?: boolean
  before?: (db: DatabaseSync) => void
}

/**
 * Sequential schema migrations tracked via `PRAGMA user_version`. Each
 * entry runs exactly once, inside a transaction, in array order.
 */
const MIGRATIONS: Migration[] = [
  // v1: canonical tables for the event-sourced store.
  {
    sql: `
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    root_path TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE agent_profiles (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    name TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    description TEXT,
    role TEXT NOT NULL CHECK (role IN ('writer', 'readonly')),
    permission_policy TEXT NOT NULL
      CHECK (permission_policy IN ('ask', 'accept_edits', 'full_access')),
    host_tools_policy TEXT CHECK (host_tools_policy IN ('host', 'agent')),
    created_at TEXT NOT NULL,
    UNIQUE (workspace_id, name)
  );

  CREATE TABLE worktrees (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    repo_path TEXT NOT NULL,
    path TEXT NOT NULL,
    branch TEXT NOT NULL,
    base_ref TEXT,
    status TEXT NOT NULL CHECK (status IN ('active', 'removed')),
    created_at TEXT NOT NULL
  );

  CREATE TABLE channels (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    kind TEXT NOT NULL CHECK (kind IN ('dm', 'channel')),
    name TEXT NOT NULL,
    lead_agent_id TEXT NOT NULL REFERENCES agent_profiles(id),
    max_auto_hops INTEGER NOT NULL DEFAULT 5,
    created_at TEXT NOT NULL
  );

  CREATE TABLE channel_members (
    channel_id TEXT NOT NULL REFERENCES channels(id),
    agent_id TEXT NOT NULL REFERENCES agent_profiles(id),
    PRIMARY KEY (channel_id, agent_id)
  );

  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    channel_id TEXT NOT NULL REFERENCES channels(id),
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    title TEXT,
    parent_thread_id TEXT REFERENCES threads(id),
    fork_from_turn_id TEXT REFERENCES turns(id),
    repo_path TEXT,
    worktree_id TEXT REFERENCES worktrees(id),
    origin_cwd TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE member_sessions (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    agent_profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
    acp_session_id TEXT,
    status TEXT NOT NULL
      CHECK (status IN ('idle', 'running', 'waiting_gate', 'stopped', 'error')),
    last_seen_sequence INTEGER NOT NULL DEFAULT 0 CHECK (last_seen_sequence >= 0),
    stopped_through_sequence INTEGER NOT NULL DEFAULT 0
      CHECK (stopped_through_sequence >= 0),
    pending_fork_prefix TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (thread_id, agent_profile_id)
  );

  CREATE TABLE turns (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    member_session_id TEXT NOT NULL REFERENCES member_sessions(id),
    agent_profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
    trigger_message_id TEXT REFERENCES messages(id),
    trigger_sequence INTEGER NOT NULL DEFAULT 0 CHECK (trigger_sequence >= 0),
    status TEXT NOT NULL CHECK (
      status IN ('queued', 'running', 'waiting_gate', 'completed', 'failed', 'cancelled')
    ),
    completed_reply TEXT,
    handed_off INTEGER NOT NULL DEFAULT 0 CHECK (handed_off IN (0, 1)),
    token_usage TEXT,
    duration_ms INTEGER,
    artifact_ids TEXT,
    created_at TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    sequence INTEGER NOT NULL CHECK (sequence >= 1),
    author_type TEXT NOT NULL
      CHECK (author_type IN ('human', 'agent', 'system', 'gate_resolution')),
    author_label TEXT NOT NULL,
    agent_profile_id TEXT REFERENCES agent_profiles(id),
    body TEXT NOT NULL,
    root_request_id TEXT,
    hop_count INTEGER NOT NULL DEFAULT 0 CHECK (hop_count >= 0),
    attachments TEXT,
    artifact_ids TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (thread_id, sequence)
  );

  CREATE TABLE turn_events (
    id TEXT PRIMARY KEY,
    turn_id TEXT NOT NULL REFERENCES turns(id),
    parent_id TEXT REFERENCES turn_events(id),
    sequence INTEGER NOT NULL CHECK (sequence >= 0),
    kind TEXT NOT NULL CHECK (
      kind IN ('text_delta', 'tool_call', 'tool_result', 'diff', 'plan_step', 'thinking', 'error')
    ),
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE decision_gates (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    thread_id TEXT NOT NULL REFERENCES threads(id),
    turn_id TEXT REFERENCES turns(id),
    kind TEXT NOT NULL CHECK (kind IN ('permission', 'question')),
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'resolved', 'cancelled')),
    title TEXT NOT NULL,
    payload TEXT NOT NULL,
    resolution TEXT,
    resolved_by TEXT CHECK (resolved_by = 'human'),
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );

  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    thread_id TEXT NOT NULL REFERENCES threads(id),
    turn_id TEXT REFERENCES turns(id),
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    uri TEXT NOT NULL,
    metadata TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE outbox_effects (
    id TEXT PRIMARY KEY,
    lane TEXT NOT NULL CHECK (lane IN ('control', 'acp', 'worktree', 'mcp')),
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'dispatched', 'done', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_error TEXT,
    created_at TEXT NOT NULL,
    dispatched_at TEXT
  );

  CREATE INDEX idx_messages_thread_seq ON messages(thread_id, sequence);
  CREATE INDEX idx_turns_thread ON turns(thread_id);
  CREATE INDEX idx_turn_events_turn ON turn_events(turn_id, sequence);
  CREATE INDEX idx_threads_parent ON threads(parent_thread_id);
  CREATE INDEX idx_member_sessions_thread ON member_sessions(thread_id);
  CREATE INDEX idx_outbox_lane_status ON outbox_effects(lane, status);
  `,
  },
  // v2: global agent templates, persona/avatar/archive columns on
  // agent_profiles (replacing inline UNIQUE with a partial unique index for
  // active rows), and session-reset tracking on member_sessions.
  {
    disableForeignKeys: true,
    sql: `
  CREATE TABLE agent_templates (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    description TEXT,
    system_prompt TEXT,
    avatar TEXT,
    role TEXT NOT NULL CHECK (role IN ('writer', 'readonly')),
    permission_policy TEXT NOT NULL
      CHECK (permission_policy IN ('ask', 'accept_edits', 'full_access')),
    host_tools_policy TEXT CHECK (host_tools_policy IN ('host', 'agent')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE agent_profiles_new (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    template_id TEXT REFERENCES agent_templates(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    description TEXT,
    system_prompt TEXT,
    avatar TEXT,
    role TEXT NOT NULL CHECK (role IN ('writer', 'readonly')),
    permission_policy TEXT NOT NULL
      CHECK (permission_policy IN ('ask', 'accept_edits', 'full_access')),
    host_tools_policy TEXT CHECK (host_tools_policy IN ('host', 'agent')),
    created_at TEXT NOT NULL,
    updated_at TEXT,
    archived_at TEXT
  );

  INSERT INTO agent_profiles_new (
    id, workspace_id, template_id, name, provider_id, description,
    system_prompt, avatar, role, permission_policy, host_tools_policy,
    created_at, updated_at, archived_at
  )
  SELECT
    id, workspace_id, NULL, name, provider_id, description,
    NULL, NULL, role, permission_policy, host_tools_policy,
    created_at, created_at, NULL
  FROM agent_profiles;

  DROP TABLE agent_profiles;
  ALTER TABLE agent_profiles_new RENAME TO agent_profiles;

  CREATE UNIQUE INDEX idx_agent_profiles_active_name
    ON agent_profiles(workspace_id, name)
    WHERE archived_at IS NULL;

  ALTER TABLE member_sessions
    ADD COLUMN needs_session_reset INTEGER NOT NULL DEFAULT 0
      CHECK (needs_session_reset IN (0, 1));
  ALTER TABLE member_sessions
    ADD COLUMN applied_persona_hash TEXT;
  `,
  },
  // v3: thread hierarchy/active-agent columns, delegated tasks & questions,
  // and context handoffs.
  {
    sql: `
  ALTER TABLE threads
    ADD COLUMN relationship_to_parent TEXT
      CHECK (relationship_to_parent IN ('fork', 'subagent'));
  ALTER TABLE threads
    ADD COLUMN root_thread_id TEXT REFERENCES threads(id);
  ALTER TABLE threads
    ADD COLUMN permission_policy_ceiling TEXT
      CHECK (permission_policy_ceiling IN ('ask', 'accept_edits', 'full_access'));
  ALTER TABLE threads
    ADD COLUMN active_agent_profile_id TEXT REFERENCES agent_profiles(id);

  UPDATE threads
    SET relationship_to_parent = 'fork'
    WHERE fork_from_turn_id IS NOT NULL AND relationship_to_parent IS NULL;

  UPDATE threads
    SET root_thread_id = id
    WHERE parent_thread_id IS NULL AND root_thread_id IS NULL;

  CREATE TABLE delegated_tasks (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    parent_thread_id TEXT NOT NULL REFERENCES threads(id),
    parent_turn_id TEXT REFERENCES turns(id),
    child_thread_id TEXT NOT NULL REFERENCES threads(id),
    target_agent_profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    isolation TEXT NOT NULL CHECK (isolation IN ('shared', 'worktree')),
    mode TEXT NOT NULL CHECK (mode IN ('async', 'wait')),
    status TEXT NOT NULL CHECK (
      status IN ('queued', 'starting', 'running', 'waiting_question', 'completed', 'failed', 'cancelled')
    ),
    completion_wake TEXT NOT NULL
      CHECK (completion_wake IN ('always', 'settled_only', 'none')),
    permission_policy TEXT NOT NULL
      CHECK (permission_policy IN ('ask', 'accept_edits', 'full_access')),
    worktree_id TEXT REFERENCES worktrees(id),
    result_summary TEXT,
    error_message TEXT,
    client_request_id TEXT,
    handoff_version INTEGER NOT NULL DEFAULT 1 CHECK (handoff_version >= 1),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE INDEX idx_delegated_tasks_parent
    ON delegated_tasks(parent_thread_id, created_at);
  CREATE INDEX idx_delegated_tasks_child
    ON delegated_tasks(child_thread_id);
  CREATE UNIQUE INDEX idx_delegated_tasks_client_req
    ON delegated_tasks(parent_thread_id, client_request_id)
    WHERE client_request_id IS NOT NULL;

  CREATE TABLE delegated_questions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    task_id TEXT NOT NULL REFERENCES delegated_tasks(id),
    parent_thread_id TEXT NOT NULL REFERENCES threads(id),
    child_thread_id TEXT NOT NULL REFERENCES threads(id),
    child_turn_id TEXT REFERENCES turns(id),
    question TEXT NOT NULL,
    options TEXT,
    context TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'answered', 'cancelled')),
    answer TEXT,
    answered_by TEXT CHECK (answered_by IN ('lead_agent', 'human')),
    created_at TEXT NOT NULL,
    answered_at TEXT
  );

  CREATE INDEX idx_delegated_questions_parent
    ON delegated_questions(parent_thread_id, status);
  CREATE INDEX idx_delegated_questions_child
    ON delegated_questions(child_thread_id, status);

  CREATE TABLE context_handoffs (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    thread_id TEXT NOT NULL REFERENCES threads(id),
    target_agent_profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
    target_acp_session_id TEXT,
    strategy TEXT NOT NULL CHECK (
      strategy IN ('delegation_bundle', 'provider_switch_delta', 'full_summary', 'fork_delta')
    ),
    version INTEGER NOT NULL CHECK (version >= 1),
    covered_from_seq INTEGER NOT NULL CHECK (covered_from_seq >= 0),
    covered_to_seq INTEGER NOT NULL CHECK (covered_to_seq >= 0),
    omitted_message_ids TEXT NOT NULL,
    rendered_text TEXT NOT NULL,
    delivery_status TEXT NOT NULL DEFAULT 'pending'
      CHECK (delivery_status IN ('pending', 'inline')),
    created_at TEXT NOT NULL
  );

  CREATE INDEX idx_context_handoffs_thread_agent
    ON context_handoffs(thread_id, target_agent_profile_id, version);
  `,
  },
  // v4: fold legacy roles into the permission policy.
  {
    disableForeignKeys: true,
    sql: `
  CREATE TABLE agent_templates_new (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    description TEXT,
    system_prompt TEXT,
    avatar TEXT,
    permission_policy TEXT NOT NULL
      CHECK (permission_policy IN ('readonly', 'ask', 'accept_edits', 'full_access')),
    host_tools_policy TEXT CHECK (host_tools_policy IN ('host', 'agent')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE agent_profiles_new (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    template_id TEXT REFERENCES agent_templates(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    description TEXT,
    system_prompt TEXT,
    avatar TEXT,
    permission_policy TEXT NOT NULL
      CHECK (permission_policy IN ('readonly', 'ask', 'accept_edits', 'full_access')),
    host_tools_policy TEXT CHECK (host_tools_policy IN ('host', 'agent')),
    created_at TEXT NOT NULL,
    updated_at TEXT,
    archived_at TEXT
  );

  INSERT INTO agent_templates_new (
    id,
    name,
    provider_id,
    description,
    system_prompt,
    avatar,
    permission_policy,
    host_tools_policy,
    created_at,
    updated_at
  ) SELECT
    id,
    name,
    provider_id,
    description,
    system_prompt,
    avatar,
    CASE WHEN role = 'readonly' THEN 'readonly' ELSE permission_policy END,
    host_tools_policy,
    created_at,
    updated_at
  FROM agent_templates;
  DROP TABLE agent_templates;
  ALTER TABLE agent_templates_new RENAME TO agent_templates;

  INSERT INTO agent_profiles_new (
    id,
    workspace_id,
    template_id,
    name,
    provider_id,
    description,
    system_prompt,
    avatar,
    permission_policy,
    host_tools_policy,
    created_at,
    updated_at,
    archived_at
  ) SELECT
    id,
    workspace_id,
    template_id,
    name,
    provider_id,
    description,
    system_prompt,
    avatar,
    CASE WHEN role = 'readonly' THEN 'readonly' ELSE permission_policy END,
    host_tools_policy,
    created_at,
    updated_at,
    archived_at
  FROM agent_profiles;
  DROP TABLE agent_profiles;
  ALTER TABLE agent_profiles_new RENAME TO agent_profiles;

  CREATE UNIQUE INDEX idx_agent_profiles_active_name
    ON agent_profiles(workspace_id, name)
    WHERE archived_at IS NULL;

  ALTER TABLE threads RENAME COLUMN permission_policy_ceiling TO old_policy;
  ALTER TABLE threads ADD COLUMN permission_policy_ceiling TEXT
    CHECK (permission_policy_ceiling IN ('readonly', 'ask', 'accept_edits', 'full_access'));
  UPDATE threads SET permission_policy_ceiling = old_policy;
  ALTER TABLE threads DROP COLUMN old_policy;

  ALTER TABLE delegated_tasks RENAME COLUMN permission_policy TO old_policy;
  ALTER TABLE delegated_tasks ADD COLUMN permission_policy TEXT NOT NULL DEFAULT 'ask'
    CHECK (permission_policy IN ('readonly', 'ask', 'accept_edits', 'full_access'));
  UPDATE delegated_tasks SET permission_policy = old_policy;
  ALTER TABLE delegated_tasks DROP COLUMN old_policy;
  `,
  },
  { sql: "ALTER TABLE outbox_effects ADD COLUMN claim_id TEXT" },
  {
    sql: `
  ALTER TABLE messages ADD COLUMN notice_json TEXT;
  ALTER TABLE context_handoffs ADD COLUMN base_acp_session_id TEXT;
  ALTER TABLE context_handoffs ADD COLUMN delivered_turn_id TEXT;
  ALTER TABLE context_handoffs ADD COLUMN superseded_by_id TEXT;
  ALTER TABLE context_handoffs RENAME COLUMN delivery_status TO old_status;
  ALTER TABLE context_handoffs ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (delivery_status IN ('pending', 'inline', 'delivered', 'superseded'));
  UPDATE context_handoffs SET delivery_status = old_status;
  ALTER TABLE context_handoffs DROP COLUMN old_status;

  CREATE TABLE domain_events (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL,
    type TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  `,
  },
  {
    sql: `
  CREATE TABLE automations (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    agent_profile_id TEXT NOT NULL REFERENCES agent_profiles(id),
    isolation TEXT NOT NULL CHECK (isolation IN ('shared', 'worktree')),
    schedule_kind TEXT NOT NULL CHECK (schedule_kind IN ('manual', 'cron')),
    cron_expr TEXT,
    timezone TEXT,
    precheck_cmd TEXT,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    next_run_at TEXT,
    last_run_at TEXT,
    last_status TEXT CHECK (last_status IN ('queued', 'running', 'completed', 'failed', 'skipped_precheck', 'cancelled')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (workspace_id, id)
  );
  CREATE INDEX idx_automations_workspace ON automations(workspace_id, created_at);

  CREATE TABLE automation_runs (
    id TEXT PRIMARY KEY NOT NULL,
    automation_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    channel_id TEXT REFERENCES channels(id) ON DELETE SET NULL,
    thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'skipped_precheck', 'cancelled')),
    trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'manual')),
    error TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    FOREIGN KEY (workspace_id, automation_id)
      REFERENCES automations(workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX idx_automation_runs_automation ON automation_runs(automation_id, started_at DESC);
  CREATE INDEX idx_automation_runs_thread ON automation_runs(thread_id);

  CREATE TABLE work_todos (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    agent_profile_id TEXT REFERENCES agent_profiles(id) ON DELETE SET NULL,
    isolation TEXT NOT NULL CHECK (isolation IN ('shared', 'worktree')),
    status TEXT NOT NULL CHECK (status IN ('backlog', 'running', 'review', 'done', 'failed', 'cancelled')),
    priority TEXT NOT NULL CHECK (priority IN ('low', 'normal', 'high')),
    channel_id TEXT REFERENCES channels(id) ON DELETE SET NULL,
    thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
    worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL,
    source_ref TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );
  CREATE INDEX idx_work_todos_workspace_status ON work_todos(workspace_id, status, created_at);
  CREATE INDEX idx_work_todos_thread ON work_todos(thread_id);
  `,
  },
  // v8: shared task ownership, provenance and activity.
  {
    sql: `
  ALTER TABLE work_todos ADD COLUMN assignee_kind TEXT NOT NULL DEFAULT 'agent'
    CHECK (assignee_kind IN ('human', 'unassigned', 'agent'));
  ALTER TABLE work_todos ADD COLUMN created_by_kind TEXT NOT NULL DEFAULT 'human'
    CHECK (created_by_kind IN ('human', 'agent', 'automation'));
  ALTER TABLE work_todos ADD COLUMN created_by_agent_id TEXT
    REFERENCES agent_profiles(id) ON DELETE SET NULL;
  ALTER TABLE work_todos ADD COLUMN source_channel_id TEXT
    REFERENCES channels(id) ON DELETE SET NULL;
  ALTER TABLE work_todos ADD COLUMN source_thread_id TEXT
    REFERENCES threads(id) ON DELETE SET NULL;

  UPDATE work_todos
  SET assignee_kind = CASE
    WHEN agent_profile_id IS NOT NULL THEN 'agent'
    ELSE 'unassigned'
  END;

  CREATE INDEX idx_work_todos_assignee ON work_todos(workspace_id, assignee_kind, status);

  CREATE TABLE work_todo_notes (
    id TEXT PRIMARY KEY NOT NULL,
    todo_id TEXT NOT NULL REFERENCES work_todos(id) ON DELETE CASCADE,
    author_kind TEXT NOT NULL CHECK (author_kind IN ('human', 'agent')),
    author_agent_id TEXT REFERENCES agent_profiles(id) ON DELETE SET NULL,
    author_label TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX idx_work_todo_notes_todo ON work_todo_notes(todo_id, created_at);
  `,
  },
  // v9: commit automation policy with its schedule and correlate launches.
  {
    sql: `
  ALTER TABLE automations ADD COLUMN action TEXT NOT NULL DEFAULT 'run_thread'
    CHECK (action IN ('run_thread', 'enqueue_todo'));
  ALTER TABLE automation_runs ADD COLUMN worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL;
  ALTER TABLE automation_runs ADD COLUMN execution_attempt_id TEXT;
  ALTER TABLE automation_runs ADD COLUMN execution_phase TEXT;
  ALTER TABLE automation_runs ADD COLUMN execution_message_id TEXT;
  ALTER TABLE automation_runs ADD COLUMN execution_agent_id TEXT;
  ALTER TABLE automation_runs ADD COLUMN execution_turn_id TEXT;
  ALTER TABLE work_todos ADD COLUMN execution_attempt_id TEXT;
  ALTER TABLE work_todos ADD COLUMN execution_phase TEXT;
  ALTER TABLE work_todos ADD COLUMN execution_message_id TEXT;
  ALTER TABLE work_todos ADD COLUMN execution_agent_id TEXT;
  ALTER TABLE work_todos ADD COLUMN execution_turn_id TEXT;
  `,
  },
  {
    sql: `CREATE INDEX IF NOT EXISTS idx_worktrees_active_path
          ON worktrees(path) WHERE status = 'active';`,
  },
  {
    sql: `
      ALTER TABLE automations ADD COLUMN model TEXT;
      ALTER TABLE automations ADD COLUMN config_options_json TEXT CHECK (config_options_json IS NULL OR json_valid(config_options_json));
      ALTER TABLE automation_runs ADD COLUMN model TEXT;
      ALTER TABLE messages ADD COLUMN execution_config_json TEXT;
    `,
  },
  {
    disableForeignKeys: true,
    // v12. Preserve workspace identities and resolve duplicate template names
    // before applying the partial unique index to the global library.
    before(db) {
      const seen = new Set<string>()
      const rename = db.prepare("UPDATE agent_templates SET name=? WHERE id=?")
      for (const row of db
        .prepare("SELECT id,name FROM agent_templates ORDER BY created_at,id")
        .all()) {
        const name = String(row.name)
        let candidate = name
        let suffix = 2
        while (seen.has(candidate)) candidate = `${name} (${suffix++})`
        if (candidate !== name) rename.run(candidate, row.id)
        seen.add(candidate)
      }
    },
    sql: `
  CREATE TABLE agent_profiles_new (
      id TEXT PRIMARY KEY,
      workspace_id TEXT REFERENCES workspaces(id),
      default_model TEXT, default_config_options TEXT,
      name TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      description TEXT,
      system_prompt TEXT,
      avatar TEXT,
      permission_policy TEXT NOT NULL
        CHECK (permission_policy IN ('readonly', 'ask', 'accept_edits', 'full_access')),
      host_tools_policy TEXT CHECK (host_tools_policy IN ('host', 'agent')),
      created_at TEXT NOT NULL,
      updated_at TEXT,
      archived_at TEXT
    );
  INSERT INTO agent_profiles_new (id,name,provider_id,description,system_prompt,avatar,permission_policy,host_tools_policy,created_at,updated_at,workspace_id,archived_at)
  SELECT id,name,provider_id,description,system_prompt,avatar,permission_policy,host_tools_policy,created_at,updated_at,workspace_id,archived_at
  FROM agent_profiles;
  INSERT INTO agent_profiles_new (id,name,provider_id,description,system_prompt,avatar,permission_policy,host_tools_policy,created_at,updated_at)
  SELECT id,name,provider_id,description,system_prompt,avatar,permission_policy,host_tools_policy,created_at,updated_at
  FROM agent_templates WHERE id NOT IN (SELECT id FROM agent_profiles);
  DROP TABLE agent_profiles;
  DROP TABLE agent_templates;
  ALTER TABLE agent_profiles_new RENAME TO agent_profiles;
  CREATE UNIQUE INDEX idx_agent_profiles_active_name ON agent_profiles(workspace_id,name) WHERE archived_at IS NULL;
  CREATE UNIQUE INDEX idx_global_profiles_active_name ON agent_profiles(name) WHERE archived_at IS NULL AND workspace_id IS NULL;
  ALTER TABLE channels ADD COLUMN origin_json TEXT;
  ALTER TABLE channels ADD COLUMN pinned_at TEXT;
  ALTER TABLE channels ADD COLUMN archived_at TEXT;
  ALTER TABLE channels ADD COLUMN last_read_seq INTEGER;
  ALTER TABLE threads ADD COLUMN origin_json TEXT;
  ALTER TABLE threads ADD COLUMN pinned_at TEXT;
  ALTER TABLE threads ADD COLUMN archived_at TEXT;
  ALTER TABLE threads ADD COLUMN last_read_seq INTEGER;
  ALTER TABLE delegated_tasks ADD COLUMN detached_at TEXT;
  ${deliverySql}
`,
  },
  {
    // v13. Exclude internal ACP identities from the visible name registry.
    // A path alone cannot identify a managed checkout after replacement.
    sql: `
      ALTER TABLE worktrees ADD COLUMN checkout_identity TEXT;
      DROP INDEX idx_agent_profiles_active_name;
      CREATE UNIQUE INDEX idx_agent_profiles_active_name
        ON agent_profiles(workspace_id, name)
        WHERE archived_at IS NULL AND id NOT GLOB 'engine-*';
    `,
  },
  {
    // v14. Deliveries already store their full payload as JSON.
    sql: `ALTER TABLE messages ADD COLUMN delegation_targets_json TEXT
          CHECK (delegation_targets_json IS NULL OR json_valid(delegation_targets_json));`,
  },
  {
    // v15. Only roles participate in the editable name registry.
    sql: `
      ALTER TABLE agent_profiles ADD COLUMN kind TEXT NOT NULL DEFAULT 'role'
        CHECK (kind IN ('role', 'engine'));
      DROP INDEX idx_agent_profiles_active_name;
      DROP INDEX idx_global_profiles_active_name;
      UPDATE agent_profiles SET kind = 'engine', avatar = NULL,
        name = CASE provider_id
          WHEN 'claude-code' THEN 'Claude Code'
          WHEN 'codex' THEN 'Codex'
          WHEN 'opencode' THEN 'OpenCode'
          WHEN 'pi' THEN 'Pi'
          WHEN 'antigravity' THEN 'Antigravity'
          ELSE name END
        WHERE id LIKE 'engine-%' OR id LIKE 'engine:%';
      CREATE UNIQUE INDEX idx_agent_profiles_active_name
        ON agent_profiles(workspace_id, name)
        WHERE archived_at IS NULL AND kind = 'role';
      CREATE UNIQUE INDEX idx_global_profiles_active_name
        ON agent_profiles(name)
        WHERE archived_at IS NULL AND workspace_id IS NULL AND kind = 'role';
    `,
  },
  {
    // v16. Index child lookups for FK checks and turn activity summaries.
    sql: `
      CREATE INDEX IF NOT EXISTS idx_turn_events_parent
        ON turn_events(parent_id) WHERE parent_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_turn_events_turn_kind
        ON turn_events(turn_id, kind);
      CREATE INDEX IF NOT EXISTS idx_agent_profiles_workspace
        ON agent_profiles(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_artifacts_turn
        ON artifacts(turn_id);
      CREATE INDEX IF NOT EXISTS idx_artifacts_thread
        ON artifacts(thread_id);
      CREATE INDEX IF NOT EXISTS idx_artifacts_workspace
        ON artifacts(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_automation_runs_workspace
        ON automation_runs(workspace_id, automation_id);
      CREATE INDEX IF NOT EXISTS idx_automation_runs_worktree
        ON automation_runs(worktree_id);
      CREATE INDEX IF NOT EXISTS idx_automation_runs_channel
        ON automation_runs(channel_id);
      CREATE INDEX IF NOT EXISTS idx_automations_agent_profile
        ON automations(agent_profile_id);
      CREATE INDEX IF NOT EXISTS idx_channel_members_agent
        ON channel_members(agent_id);
      CREATE INDEX IF NOT EXISTS idx_channels_lead_agent
        ON channels(lead_agent_id);
      CREATE INDEX IF NOT EXISTS idx_channels_workspace
        ON channels(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_context_handoffs_target_agent_profile
        ON context_handoffs(target_agent_profile_id);
      CREATE INDEX IF NOT EXISTS idx_context_handoffs_workspace
        ON context_handoffs(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_decision_gates_turn
        ON decision_gates(turn_id);
      CREATE INDEX IF NOT EXISTS idx_decision_gates_thread
        ON decision_gates(thread_id);
      CREATE INDEX IF NOT EXISTS idx_decision_gates_workspace
        ON decision_gates(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_delegated_questions_child_turn
        ON delegated_questions(child_turn_id);
      CREATE INDEX IF NOT EXISTS idx_delegated_questions_task
        ON delegated_questions(task_id);
      CREATE INDEX IF NOT EXISTS idx_delegated_questions_workspace
        ON delegated_questions(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_delegated_tasks_worktree
        ON delegated_tasks(worktree_id);
      CREATE INDEX IF NOT EXISTS idx_delegated_tasks_target_agent_profile
        ON delegated_tasks(target_agent_profile_id);
      CREATE INDEX IF NOT EXISTS idx_delegated_tasks_parent_turn
        ON delegated_tasks(parent_turn_id);
      CREATE INDEX IF NOT EXISTS idx_delegated_tasks_workspace
        ON delegated_tasks(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_member_sessions_agent_profile
        ON member_sessions(agent_profile_id);
      CREATE INDEX IF NOT EXISTS idx_messages_agent_profile
        ON messages(agent_profile_id);
      CREATE INDEX IF NOT EXISTS idx_threads_active_agent_profile
        ON threads(active_agent_profile_id);
      CREATE INDEX IF NOT EXISTS idx_threads_root_thread
        ON threads(root_thread_id);
      CREATE INDEX IF NOT EXISTS idx_threads_worktree
        ON threads(worktree_id);
      CREATE INDEX IF NOT EXISTS idx_threads_fork_from_turn
        ON threads(fork_from_turn_id);
      CREATE INDEX IF NOT EXISTS idx_threads_workspace
        ON threads(workspace_id);
      CREATE INDEX IF NOT EXISTS idx_threads_channel
        ON threads(channel_id);
      CREATE INDEX IF NOT EXISTS idx_turns_trigger_message
        ON turns(trigger_message_id);
      CREATE INDEX IF NOT EXISTS idx_turns_agent_profile
        ON turns(agent_profile_id);
      CREATE INDEX IF NOT EXISTS idx_turns_member_session
        ON turns(member_session_id);
      CREATE INDEX IF NOT EXISTS idx_work_todo_notes_author_agent
        ON work_todo_notes(author_agent_id);
      CREATE INDEX IF NOT EXISTS idx_work_todos_source_thread
        ON work_todos(source_thread_id);
      CREATE INDEX IF NOT EXISTS idx_work_todos_source_channel
        ON work_todos(source_channel_id);
      CREATE INDEX IF NOT EXISTS idx_work_todos_created_by_agent
        ON work_todos(created_by_agent_id);
      CREATE INDEX IF NOT EXISTS idx_work_todos_worktree
        ON work_todos(worktree_id);
      CREATE INDEX IF NOT EXISTS idx_work_todos_channel
        ON work_todos(channel_id);
      CREATE INDEX IF NOT EXISTS idx_work_todos_agent_profile
        ON work_todos(agent_profile_id);
      CREATE INDEX IF NOT EXISTS idx_worktrees_workspace
        ON worktrees(workspace_id);
    `,
  },
  {
    // v17. NULL starts a scan, an event ID resumes it, '' marks completion.
    sql: `
      CREATE INDEX IF NOT EXISTS idx_human_interruptions
        ON messages(thread_id, created_at) WHERE author_type='human';
      ALTER TABLE turns ADD COLUMN compaction_cursor TEXT;
      CREATE INDEX idx_turn_compaction ON turns(id)
        WHERE status IN ('completed','failed','cancelled')
          AND compaction_cursor IS NOT '';
      CREATE TRIGGER late_turn_event AFTER INSERT ON turn_events
        WHEN (SELECT compaction_cursor FROM turns WHERE id = NEW.turn_id)
          IS NOT NULL
        BEGIN
          UPDATE turns SET compaction_cursor = NULL WHERE id = NEW.turn_id;
        END;
      ALTER TABLE outbox_effects ADD COLUMN settled_at TEXT;
      CREATE INDEX idx_outbox_retention ON outbox_effects(
        status, COALESCE(settled_at, dispatched_at, created_at)
      ) WHERE status IN ('done','failed');
    `,
  },
  {
    // v18. One managed Home per Bot. Projects retain their existing IDs.
    sql: `
      ALTER TABLE workspaces ADD COLUMN kind TEXT NOT NULL DEFAULT 'project'
        CHECK (kind IN ('project', 'bot_home'));
      ALTER TABLE workspaces ADD COLUMN bot_agent_id TEXT
        REFERENCES agent_profiles(id) ON DELETE CASCADE;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_bot_agent
        ON workspaces(bot_agent_id) WHERE bot_agent_id IS NOT NULL;
      ALTER TABLE agent_profiles ADD COLUMN pinned_at TEXT;
      ALTER TABLE agent_profiles ADD COLUMN bot_config_json TEXT
        CHECK (bot_config_json IS NULL OR json_valid(bot_config_json));
    `,
  },
  {
    // v19. A Bot run stays in its Home until detached.
    sql: `
      ALTER TABLE delegated_tasks ADD COLUMN target_workspace_id TEXT
        REFERENCES workspaces(id) ON DELETE SET NULL;
      CREATE INDEX IF NOT EXISTS idx_delegated_tasks_target_workspace
        ON delegated_tasks(target_workspace_id);
    `,
  },
  {
    // v20. Bot and project memory, suggested work and check-in state.
    sql: `
      CREATE TABLE memory_entries (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        agent_profile_id TEXT REFERENCES agent_profiles(id) ON DELETE CASCADE,
        workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        source_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
        created_by TEXT NOT NULL CHECK (created_by IN ('human', 'agent')),
        status TEXT NOT NULL CHECK (status IN ('active', 'forgotten')),
        forgotten_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (
          (scope = 'bot' AND agent_profile_id IS NOT NULL AND workspace_id IS NULL)
          OR
          (scope = 'project' AND workspace_id IS NOT NULL AND agent_profile_id IS NULL)
        )
      );
      CREATE INDEX idx_memory_entries_agent
        ON memory_entries(agent_profile_id, status, updated_at DESC);
      CREATE INDEX idx_memory_entries_workspace
        ON memory_entries(workspace_id, status, updated_at DESC);
      CREATE INDEX idx_memory_entries_source_thread
        ON memory_entries(source_thread_id);

      CREATE TABLE bot_suggestions (
        id TEXT PRIMARY KEY,
        agent_profile_id TEXT NOT NULL
          REFERENCES agent_profiles(id) ON DELETE CASCADE,
        target_workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
        source_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
        check_in_run_id TEXT,
        title TEXT NOT NULL,
        why TEXT NOT NULL,
        ask TEXT NOT NULL,
        dedup_key TEXT NOT NULL,
        status TEXT NOT NULL
          CHECK (status IN ('open', 'started', 'dismissed', 'expired')),
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX idx_bot_suggestions_agent
        ON bot_suggestions(agent_profile_id, dedup_key, status);
      CREATE INDEX idx_bot_suggestions_target_workspace
        ON bot_suggestions(target_workspace_id);
      CREATE INDEX idx_bot_suggestions_source_thread
        ON bot_suggestions(source_thread_id);
      CREATE INDEX idx_bot_suggestions_run ON bot_suggestions(check_in_run_id);
      CREATE INDEX idx_bot_suggestions_open
        ON bot_suggestions(created_at) WHERE status = 'open';

      CREATE TABLE bot_check_ins (
        agent_profile_id TEXT PRIMARY KEY NOT NULL
          REFERENCES agent_profiles(id) ON DELETE CASCADE,
        last_checked_at TEXT,
        last_triggered_at TEXT,
        last_status TEXT NOT NULL,
        last_summary TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    // v21. Latest ACP context window measurement for each member.
    sql: "ALTER TABLE member_sessions ADD COLUMN context_usage TEXT;",
  },
  {
    // v22. Preserve existing timestamps. Edited requests and historical
    // launch times cannot reliably reconstruct original payloads or due dates.
    sql: `
      ALTER TABLE bot_check_ins ADD COLUMN last_checked_id TEXT;
      ALTER TABLE bot_check_ins ADD COLUMN initial_since TEXT;
      ALTER TABLE automation_runs ADD COLUMN scheduled_for TEXT;
      CREATE UNIQUE INDEX idx_automation_runs_occurrence
        ON automation_runs(automation_id, scheduled_for)
        WHERE scheduled_for IS NOT NULL;
      ALTER TABLE message_deliveries ADD COLUMN request_fingerprint TEXT;
      ALTER TABLE message_deliveries ADD COLUMN request_field_hashes TEXT;
      ALTER TABLE delegated_tasks ADD COLUMN request_fingerprint TEXT;
      ALTER TABLE delegated_tasks ADD COLUMN request_field_hashes TEXT;
    `,
  },
]

export function runMigrations(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA user_version").get() as {
    user_version: number
  }
  const current = row.user_version
  for (let version = current; version < MIGRATIONS.length; version++) {
    const migration = MIGRATIONS[version]
    // PRAGMA foreign_keys = OFF is a no-op inside an active transaction, so
    // toggle it outside BEGIN IMMEDIATE for table-rebuild migrations.
    if (migration.disableForeignKeys) {
      db.exec("PRAGMA foreign_keys = OFF")
    }
    try {
      db.exec("BEGIN IMMEDIATE")
      try {
        migration.before?.(db)
        db.exec(migration.sql)
        if (migration.disableForeignKeys) {
          const violations = db.prepare("PRAGMA foreign_key_check").all()
          if (violations.length > 0) {
            throw new Error(
              `foreign key check failed during migration v${version + 1}: ${JSON.stringify(violations)}`,
            )
          }
        }
        db.exec(`PRAGMA user_version = ${version + 1}`)
        db.exec("COMMIT")
      } catch (error) {
        try {
          db.exec("ROLLBACK")
        } catch {
          // transaction already closed by SQLite
        }
        throw error
      }
    } finally {
      if (migration.disableForeignKeys) {
        db.exec("PRAGMA foreign_keys = ON")
      }
    }
  }
}
