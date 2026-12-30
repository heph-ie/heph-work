export const downgradeToV21 = `
DROP INDEX idx_automation_runs_occurrence;
ALTER TABLE automation_runs DROP COLUMN scheduled_for;
ALTER TABLE delegated_tasks DROP COLUMN request_fingerprint;
ALTER TABLE delegated_tasks DROP COLUMN request_field_hashes;
ALTER TABLE message_deliveries DROP COLUMN request_fingerprint;
ALTER TABLE message_deliveries DROP COLUMN request_field_hashes;
ALTER TABLE bot_check_ins DROP COLUMN last_checked_id;
ALTER TABLE bot_check_ins DROP COLUMN initial_since;
PRAGMA user_version = 21;
`
