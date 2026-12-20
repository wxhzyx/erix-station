export const ERIX_ENGINE = 'erix';
export const OPENCODE_ENGINE = 'opencode';

export function canUseOpenCode(config, fdeName) {
  return typeof fdeName === 'string' && fdeName.length > 0
    && config?.openCodePilotFdes?.has(fdeName) === true;
}

export function parseReasoningProfiles(raw = '') {
  const profiles = new Map();
  for (const entry of raw.split(',')) {
    if (!entry.trim()) continue;
    const [model, profile, extra] = entry.trim().split('=');
    if (!model || extra !== undefined || !['deepseek-v4', 'qwen-template'].includes(profile)) {
      throw new Error('FDE_OPENCODE_REASONING_PROFILES: expected exact model=deepseek-v4 or model=qwen-template');
    }
    profiles.set(model, profile);
  }
  return profiles;
}

export function allowedReasoning(profile) {
  if (profile === 'deepseek-v4') return ['auto', 'off', 'low', 'high', 'max'];
  if (profile === 'qwen-template') return ['auto', 'off', 'on'];
  return ['auto'];
}

export async function openCodeReasoningProfile(pool, config, userId) {
  if (!config?.openCodeReasoningProfiles?.size) return null;
  const { rows } = await pool.query(
    "SELECT main_model_name FROM fde_llm_bindings WHERE fde_id = $1 AND state = 'active' AND gateway = 'litellm'", [userId],
  );
  return config.openCodeReasoningProfiles.get(rows[0]?.main_model_name) ?? null;
}
