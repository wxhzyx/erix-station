export type ContextSource = 'estimated' | 'measured_prompt' | 'pending';
export interface SessionContext {
  seq: number;
  source: ContextSource;
  used_tokens: number | null;
  limit_tokens: number | null;
  compactions?: number;
}

function tokens(n: unknown, min = 0): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= min;
}

export function readSessionContext(raw: unknown): SessionContext | null {
  if (raw === null || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  if (!tokens(data.seq, 1)) return null;
  const source = tokens(data.used_tokens) && (data.source === 'estimated' || data.source === 'measured_prompt')
    ? data.source : 'pending';
  return {
    seq: data.seq,
    source,
    used_tokens: source !== 'pending' && tokens(data.used_tokens) ? data.used_tokens : null,
    limit_tokens: tokens(data.limit_tokens, 1) ? data.limit_tokens : null,
    ...(tokens(data.compactions) ? { compactions: data.compactions } : {}),
  };
}

export function newestSessionContext(previous: SessionContext | null, raw: unknown): SessionContext | null {
  const incoming = readSessionContext(raw);
  return incoming && (previous === null || incoming.seq > previous.seq) ? incoming : previous;
}
