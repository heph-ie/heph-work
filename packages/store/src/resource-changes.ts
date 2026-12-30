import type { DatabaseSync } from "node:sqlite"

// Collect parent IDs inside the writer's transaction. Triggers also see
// FK cascades and attempt settlement SQL that bypass repository methods.
export function trackResourceChanges(db: DatabaseSync) {
  db.exec(`CREATE TEMP TABLE resource_changes (
    type TEXT NOT NULL, workspaceId TEXT NOT NULL, entityId TEXT NOT NULL,
    PRIMARY KEY (type, workspaceId, entityId)
  ) WITHOUT ROWID`)
  for (const [table, type, column] of [
    ["work_todos", "work_todo.changed", "id"],
    ["work_todo_notes", "work_todo.changed", "todo_id"],
    ["automations", "automation.changed", "id"],
    ["automation_runs", "automation.changed", "automation_id"],
  ] as const) {
    for (const action of ["INSERT", "UPDATE", "DELETE"]) {
      const row = action === "DELETE" ? "OLD" : "NEW"
      // A deleted parent already invalidates all its cascading notes.
      const source =
        table === "work_todo_notes"
          ? `workspace_id, id FROM work_todos WHERE id = ${row}.todo_id`
          : `${row}.workspace_id, ${row}.${column}`
      db.exec(`CREATE TEMP TRIGGER invalidate_${table}_${action}
        AFTER ${action} ON main.${table} BEGIN
          INSERT INTO resource_changes SELECT '${type}', ${source}
          ON CONFLICT DO NOTHING;
        END`)
    }
  }
  const drain = db.prepare("DELETE FROM resource_changes RETURNING *")
  return () =>
    drain.all() as {
      type: "work_todo.changed" | "automation.changed"
      workspaceId: string
      entityId: string
    }[]
}
