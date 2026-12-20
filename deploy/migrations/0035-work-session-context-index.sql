-- Keep context snapshot lookup cheap even in long sessions with many streaming events.
CREATE INDEX IF NOT EXISTS run_events_session_context_idx
  ON run_events (session_id, seq DESC)
  WHERE type = 'context_usage';
