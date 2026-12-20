// Only context-window metrics cross the worker/portal boundary, never prompt text or parts.
function count(value, min = 0) {
  return Number.isSafeInteger(value) && value >= min ? value : null;
}

export function normalizeContext(payload) {
  const limit = count(payload?.limit_tokens, 1);
  const used = count(payload?.used_tokens);
  const source = used !== null && ['estimated', 'measured_prompt'].includes(payload?.source)
    ? payload.source : 'pending';
  const compactions = count(payload?.compactions);
  return {
    source,
    used_tokens: source === 'pending' ? null : used,
    limit_tokens: limit,
    ...(compactions === null ? {} : { compactions }),
  };
}

// The caller has already checked this Work session's owner/active status.
export async function latestSessionContext(pool, sessionId) {
  const result = await pool.query(
    "SELECT seq, payload FROM run_events WHERE session_id = $1 AND type = 'context_usage' ORDER BY seq DESC LIMIT 1",
    [sessionId],
  );
  if (!result.rows?.length) return null;
  const row = result.rows[0];
  const seq = count(Number(row.seq), 1);
  return seq === null ? null : { seq, ...normalizeContext(row.payload) };
}
