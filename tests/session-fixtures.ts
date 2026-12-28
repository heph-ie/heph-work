import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"

export function seedLocalSessions(home: string, repo: string) {
  const claudeDir = join(home, ".claude/projects")
  const codexDir = join(home, ".codex/sessions")
  const opencodeDbPath = join(home, ".local/share/opencode/opencode.db")
  const antigravityDir = join(home, ".gemini/antigravity-cli")
  const logs = join(
    antigravityDir,
    "brain/antigravity-id/.system_generated/logs",
  )
  for (const dir of [
    logs,
    join(claudeDir, "fixture"),
    join(codexDir, "2026"),
    dirname(opencodeDbPath),
    `${repo}-other`,
  ])
    mkdirSync(dir, { recursive: true })
  const body = "Please locate cobaltneedle in the appendix"
  const file = join(claudeDir, "fixture", "session.jsonl")
  const transcript = [
    { type: "user", message: { content: "Draft a report" } },
    { type: "assistant", message: { content: body } },
  ]
    .map((row) => JSON.stringify({ ...row, cwd: repo, sessionId: "claude-id" }))
    .join("\n")
  writeFileSync(file, transcript)
  writeFileSync(
    join(claudeDir, "fixture", "other.jsonl"),
    JSON.stringify({
      type: "user",
      cwd: `${repo}-other`,
      sessionId: "decoy",
      message: { content: "Sibling decoy" },
    }),
  )
  writeFileSync(
    join(codexDir, "2026", "rollout.jsonl"),
    [
      { type: "session_meta", payload: { cwd: repo, id: "codex-id" } },
      {
        type: "event_msg",
        payload: { type: "user_message", message: "Codex notes" },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  )
  const db = new DatabaseSync(opencodeDbPath)
  try {
    db.exec(`
      CREATE TABLE session_v2(id, directory, path, title, parent_id, time_archived, time_created, time_updated);
      CREATE TABLE session_message(id, session_id, type, seq, time_created, data);
      CREATE TABLE session_part(message_id, type, ordinal, data);
      INSERT INTO session_message VALUES ('u','opencode-id','user',1,1000,'{"text":"Explain this"}'), ('a','opencode-id','assistant',2,2000,'{}');
      INSERT INTO session_part VALUES ('a','text',1,'{"text":"Explanation"}');
    `)
    db.prepare(
      "INSERT INTO session_v2 VALUES ('opencode-id', NULL, ?, 'OpenCode notes', NULL, NULL, 1000, 2000)",
    ).run(repo)
  } finally {
    db.close()
  }
  const summaries = new DatabaseSync(
    join(antigravityDir, "conversation_summaries.db"),
  )
  try {
    summaries.exec(`
      CREATE TABLE conversation_summaries(
        conversation_id, title, last_modified_time, workspace_uris,
        parent_conversation_id, non_top_level
      );
    `)
    summaries
      .prepare(
        "INSERT INTO conversation_summaries VALUES ('antigravity-id', 'Antigravity notes', '2026-12-28 12:11:31.301154+00:00', ?, NULL, 0)",
      )
      .run(JSON.stringify([pathToFileURL(repo).href]))
  } finally {
    summaries.close()
  }
  writeFileSync(
    join(logs, "transcript.jsonl"),
    [
      {
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>Summarize the report</USER_REQUEST>",
      },
      {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Report summary",
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  )
  return {
    paths: {
      claudeDir,
      codexDir,
      opencodeDbPath,
      antigravityDirs: [antigravityDir],
    },
    body,
    file,
    transcript,
  }
}
