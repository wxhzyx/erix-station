<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SessionContext } from '../lib/sessionContext';

const props = defineProps<{ usage: SessionContext | null }>();
const { locale } = useI18n();
const english = computed(() => locale.value === 'en');
const title = computed(() => english.value ? 'Session context' : '会话上下文');
const used = computed(() => props.usage?.used_tokens ?? null);
const limit = computed(() => props.usage?.limit_tokens ?? null);
const pct = computed(() => used.value !== null && limit.value !== null
  ? Math.round(used.value / limit.value * 100) : null);
const formatted = (n: number) => n.toLocaleString(locale.value);
const status = computed(() => {
  if (used.value === null) {
    return limit.value === null
      ? (english.value ? 'Awaiting data' : '待统计')
      : (english.value ? 'Awaiting data · limit ' : '待统计 · 上限 ') + formatted(limit.value) + ' tokens';
  }
  const approx = props.usage?.source === 'estimated' ? (english.value ? '≈ ' : '约 ') : '';
  const total = approx + formatted(used.value) + (limit.value === null ? '' : ' / ' + formatted(limit.value)) + ' tokens';
  return pct.value === null ? total : total + ' · ' + pct.value + '%';
});
const sourceText = computed(() => {
  if (props.usage?.source === 'estimated') return english.value ? 'OpenCode estimate' : 'OpenCode 估算';
  if (props.usage?.source === 'measured_prompt') return english.value ? 'Latest model input' : '最近一次模型输入';
  return english.value ? 'Not total token usage' : '非累计用量';
});
const detail = computed(() => (english.value
  ? 'Current session only. Updated during work and after compaction. One run can make multiple model calls; those costs do not measure the context window.'
  : '仅统计当前会话。运行及压缩后更新，不等于多轮模型调用的累计用量。'));
</script>

<template>
  <div class="session-context-meter" aria-live="polite" :title="detail" data-test="session-context-meter">
    <strong>{{ title }}</strong>
    <span>{{ status }}</span>
    <progress v-if="pct !== null" :aria-label="title" max="100" :value="Math.min(100, pct)" />
    <small>{{ sourceText }}</small>
    <small v-if="usage?.compactions && usage.compactions > 0">
      {{ english ? 'Compacted ' + usage.compactions : '已压缩 ' + usage.compactions + ' 次' }}
    </small>
  </div>
</template>

<style scoped>
.session-context-meter { display: flex; gap: 0.45rem 0.7rem; align-items: center; flex-wrap: wrap;
  padding: 6px 22px; color: #475569; background: #f7f9fd; font-size: 0.77rem; }
.session-context-meter progress { width: min(105px, 28vw); height: 7px; accent-color: #3b66ee; }
.session-context-meter small { color: #64748b; font-size: 0.68rem; }
</style>
