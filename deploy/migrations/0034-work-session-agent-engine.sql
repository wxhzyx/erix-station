-- Existing sessions always remain on the original engine.
ALTER TABLE chat_sessions
  ADD COLUMN agent_engine text NOT NULL DEFAULT 'erix'
  CHECK (agent_engine IN ('erix', 'opencode'));

-- OpenCode reports native per-run usage separately; gateway data is unchanged.
ALTER TABLE usage_ledger DROP CONSTRAINT usage_ledger_source_check;
ALTER TABLE usage_ledger ADD CONSTRAINT usage_ledger_source_check
  CHECK (source IN ('erix', 'opencode', 'gateway'));

ALTER TABLE chat_sessions ADD COLUMN agent_reasoning text NOT NULL DEFAULT 'auto'
  CHECK (agent_reasoning IN ('auto', 'off', 'on', 'low', 'high', 'max'));
ALTER TABLE runs ADD COLUMN agent_reasoning text NOT NULL DEFAULT 'auto'
  CHECK (agent_reasoning IN ('auto', 'off', 'on', 'low', 'high', 'max'));
