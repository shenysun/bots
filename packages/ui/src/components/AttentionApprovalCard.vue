<script setup lang="ts">
import {
  isApprovalSessionExemptible,
  type AttentionItem,
  type ExecutionApprovalDecision,
} from '@bots/protocol';
import {
  APPROVAL_CATEGORY_LABELS,
  TAINT_SOURCE_LABELS,
  formatRemainingExpiry,
} from '../utils/activityFormat.js';

const props = defineProps<{
  item: AttentionItem;
  sessionLabel: string;
  nowMs: number;
  submitting: boolean;
  error?: string;
}>();

const emit = defineEmits<{
  resolve: [decision: ExecutionApprovalDecision];
  jumpToSession: [sessionId: string];
}>();

function submit(decision: ExecutionApprovalDecision): void {
  if (props.submitting) return;
  emit('resolve', decision);
}
</script>

<template>
  <article
    :data-testid="`attention-card-${props.item.approvalId}`"
    class="rounded-item border border-warn/30 bg-code p-3.5 space-y-2.5"
  >
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-1.5 min-w-0">
        <span class="w-1.5 h-1.5 rounded-pill bg-warn animate-pulse shrink-0" />
        <span class="rounded-pill bg-warn-soft px-1.5 py-0.5 text-[10px] font-semibold text-warn-foreground shrink-0">
          {{ APPROVAL_CATEGORY_LABELS[props.item.category] }}
        </span>
        <span class="text-xs font-semibold text-ink truncate">
          {{ props.item.machineLabel }}
        </span>
      </div>
      <span
        :data-testid="`attention-expiry-${props.item.approvalId}`"
        class="text-[10px] font-mono text-ink-muted shrink-0 tabular-nums"
      >
        {{ formatRemainingExpiry(props.item.expiresAt, props.nowMs) }}
      </span>
    </div>

    <div class="flex items-center justify-between gap-2">
      <span class="text-[11px] text-ink-secondary truncate">
        {{ props.sessionLabel }} · {{ props.item.toolName }}
      </span>
      <button
        type="button"
        :data-testid="`attention-jump-${props.item.approvalId}`"
        class="inline-flex items-center gap-1 rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent hover:opacity-85 transition-opacity shrink-0"
        @click="emit('jumpToSession', props.item.sessionId)"
      >
        跳转会话 ↗
      </button>
    </div>

    <p class="font-mono text-[11.5px] text-ink break-all">
      {{ props.item.summary }}
    </p>

    <div
      v-if="props.item.taintSource"
      :data-testid="`attention-taint-banner-${props.item.approvalId}`"
      role="note"
      class="rounded-control bg-warn-soft px-2.5 py-1.5 text-[11px] leading-relaxed text-warn-foreground ring-1 ring-inset ring-warn/25"
    >
      本轮已读取外部内容（{{ TAINT_SOURCE_LABELS[props.item.taintSource] }}），已临时暂停本会话自动放行，请单次确认。
    </div>

    <div
      v-if="props.error"
      role="alert"
      class="rounded-control bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger-foreground"
    >
      {{ props.error }}
    </div>

    <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
      <button
        type="button"
        :data-testid="`attention-allow-once-${props.item.approvalId}`"
        :disabled="props.submitting"
        class="min-h-[32px] md:min-h-0 rounded-pill bg-accent px-2.5 py-1 text-[11px] font-medium text-accent-foreground hover:opacity-90 disabled:opacity-45 transition-opacity"
        @click="submit('allow_once')"
      >
        仅本次允许
      </button>
      <button
        v-if="isApprovalSessionExemptible(props.item.category, props.item.taintSource)"
        type="button"
        :data-testid="`attention-allow-session-${props.item.approvalId}`"
        :disabled="props.submitting"
        class="min-h-[32px] md:min-h-0 rounded-pill bg-warn-soft px-2.5 py-1 text-[11px] font-medium text-warn-foreground hover:opacity-85 disabled:opacity-45 transition-opacity"
        @click="submit('allow_for_session')"
      >
        本会话均允许
      </button>
      <button
        type="button"
        :data-testid="`attention-deny-${props.item.approvalId}`"
        :disabled="props.submitting"
        class="min-h-[32px] md:min-h-0 rounded-pill border border-hairline bg-ink/[0.04] px-2.5 py-1 text-[11px] font-medium text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground disabled:opacity-45 transition-colors"
        @click="submit('deny')"
      >
        拒绝
      </button>
    </div>
  </article>
</template>
