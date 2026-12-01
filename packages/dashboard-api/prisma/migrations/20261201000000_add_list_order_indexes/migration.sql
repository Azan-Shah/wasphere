BEGIN;

-- Create the replacement indexes before removing their shorter prefixes.
CREATE INDEX "contacts_workspace_id_updated_at_id_idx"
  ON "contacts" ("workspace_id", "updated_at" DESC, "id" DESC);
CREATE INDEX "conversations_workspace_status_activity_idx"
  ON "conversations" ("workspace_id", "status", "last_message_at" DESC, "id" DESC);
CREATE INDEX "conversations_workspace_session_status_activity_idx"
  ON "conversations" ("workspace_id", "session_id", "status", "last_message_at" DESC, "id" DESC);
CREATE INDEX "conversations_workspace_activity_idx"
  ON "conversations" ("workspace_id", "last_message_at" DESC, "id" DESC);
CREATE INDEX "messages_conversation_id_wa_timestamp_id_idx"
  ON "messages" ("conversation_id", "wa_timestamp" DESC, "id" DESC);
DROP INDEX "conversations_workspace_id_status_last_message_at_idx";
DROP INDEX "messages_conversation_id_wa_timestamp_idx";

COMMIT;
