<script setup lang="ts">
import { computed } from 'vue';
import {
  isApprovalSessionExemptible,
  type AttentionItem,
  type ExecutionApprovalDecision,
} from '@bots/protocol';
import {
  APPROVAL_CATEGORY_LABELS,
  DESTRUCTIVE_MODE_LABELS,
  DESTRUCTIVE_PERMANENT_BANNER,
  DESTRUCTIVE_TARGET_KIND_LABELS,
  DESTRUCTIVE_TRUNCATED_WARNING,
  formatApprovalActionLabels,
  formatDestructiveApproveLabel,
  formatDestructiveImpactSummary,
  formatRemainingExpiry,
  formatTaintBanner,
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

const MAX_COMPACT_TARGETS = 3;

const destructivePreview = computed(() => props.item.destructivePreview);
const isPermanentDelete = computed(
  () => destructivePreview.value?.mode === 'permanent',
);
const compactTargets = computed(
  () => destructivePreview.value?.targets.slice(0, MAX_COMPACT_TARGETS) ?? [],
);
const remainingTargetCount = computed(() =>
  Math.max(0, (destructivePreview.value?.targets.length ?? 0) - MAX_COMPACT_TARGETS),
);
const actionLabels = computed(() =>
  formatApprovalActionLabels(props.item.category),
);
const approveLabel = computed(() =>
  destructivePreview.value
    ? formatDestructiveApproveLabel(destructivePreview.value.mode)
    : actionLabels.value.allowOnce,
);

function submit(decision: ExecutionApprovalDecision): void {
  if (props.submitting) return;
  emit('resolve', decision);
}
</script>

<template>
  <article
    :data-testid="`attention-card-${props.item.approvalId}`"
    :class="[
      'rounded-item border bg-code p-3.5 space-y-2.5',
      isPermanentDelete ? 'border-danger/50' : 'border-warn/30',
    ]"
  >
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-1.5 min-w-0">
        <span
          :class="[
            'w-1.5 h-1.5 rounded-pill animate-pulse shrink-0',
            isPermanentDelete ? 'bg-danger' : 'bg-warn',
          ]"
        />
        <span
          :class="[
            'rounded-pill px-1.5 py-0.5 text-[10px] font-semibold shrink-0',
            isPermanentDelete
              ? 'bg-danger-soft text-danger-foreground'
              : 'bg-warn-soft text-warn-foreground',
          ]"
        >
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
      v-if="props.item.secretNames && props.item.secretNames.length > 0"
      :data-testid="`attention-secret-badges-${props.item.approvalId}`"
      role="note"
      class="rounded-control bg-accent-soft/80 px-2.5 py-1.5 space-y-1 ring-1 ring-inset ring-accent/25"
    >
      <div class="text-[10.5px] font-medium text-accent">
        请求注入密钥（仅支持单次允许）：
      </div>
      <div class="flex flex-wrap items-center gap-1">
        <span
          v-for="secretName in props.item.secretNames"
          :key="secretName"
          :data-testid="`attention-secret-badge-${props.item.approvalId}-${secretName}`"
          class="rounded-pill border border-accent/30 bg-panel/80 px-1.5 py-0.5 text-[10px] font-mono font-medium text-ink"
        >
          {{ secretName }}
        </span>
      </div>
    </div>

    <div
      v-if="destructivePreview"
      :data-testid="`attention-destructive-preview-${props.item.approvalId}`"
      :data-mode="destructivePreview.mode"
      :class="[
        'rounded-control border p-2.5 space-y-1.5',
        isPermanentDelete
          ? 'border-danger/35 bg-danger-soft/40'
          : 'border-warn/25 bg-ink/[0.025]',
      ]"
    >
      <div class="flex flex-wrap items-center justify-between gap-1.5">
        <span
          :data-testid="`attention-destructive-mode-${props.item.approvalId}`"
          :class="[
            'rounded-pill px-1.5 py-0.5 text-[10px] font-semibold',
            isPermanentDelete
              ? 'bg-danger-soft text-danger-foreground'
              : 'bg-warn-soft text-warn-foreground',
          ]"
        >
          {{ DESTRUCTIVE_MODE_LABELS[destructivePreview.mode] }}
        </span>
        <span
          :data-testid="`attention-destructive-summary-${props.item.approvalId}`"
          class="text-[10.5px] text-ink-secondary tabular-nums"
        >
          {{ formatDestructiveImpactSummary(destructivePreview) }}
        </span>
      </div>

      <div
        v-if="isPermanentDelete"
        :data-testid="`attention-destructive-permanent-banner-${props.item.approvalId}`"
        role="alert"
        class="rounded-control bg-danger-soft px-2 py-1 text-[10.5px] font-medium leading-relaxed text-danger-foreground ring-1 ring-inset ring-danger/30"
      >
        {{ DESTRUCTIVE_PERMANENT_BANNER }}
      </div>

      <div
        v-if="destructivePreview.truncated"
        :data-testid="`attention-destructive-truncated-${props.item.approvalId}`"
        role="note"
        class="rounded-control bg-warn-soft px-2 py-1 text-[10.5px] leading-relaxed text-warn-foreground"
      >
        {{ DESTRUCTIVE_TRUNCATED_WARNING }}
      </div>

      <ul
        v-if="compactTargets.length > 0"
        :data-testid="`attention-destructive-targets-${props.item.approvalId}`"
        class="space-y-0.5 text-[10.5px]"
      >
        <li
          v-for="(target, index) in compactTargets"
          :key="`${index}-${target.path}`"
          class="flex items-start gap-1"
        >
          <span class="rounded bg-ink/[0.06] px-1 py-0.25 text-[9.5px] text-ink-secondary shrink-0">
            {{ DESTRUCTIVE_TARGET_KIND_LABELS[target.kind] }}
          </span>
          <span class="font-mono text-ink break-all">{{ target.path }}</span>
        </li>
        <li
          v-if="remainingTargetCount > 0"
          class="text-[10px] text-ink-muted"
        >
          … 其余 {{ remainingTargetCount }} 项
        </li>
      </ul>

      <div
        v-if="destructivePreview.missingPaths.length > 0"
        :data-testid="`attention-destructive-missing-${props.item.approvalId}`"
        class="text-[10px] text-ink-muted"
      >
        含 {{ destructivePreview.missingPaths.length }} 个不存在路径（将被跳过）
      </div>
    </div>

    <div
      v-if="props.item.taintSource"
      :data-testid="`attention-taint-banner-${props.item.approvalId}`"
      role="note"
      class="rounded-control bg-warn-soft px-2.5 py-1.5 text-[11px] leading-relaxed text-warn-foreground ring-1 ring-inset ring-warn/25"
    >
      {{ formatTaintBanner(props.item.taintSource) }}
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
        :class="[
          'min-h-[32px] md:min-h-0 rounded-pill px-2.5 py-1 text-[11px] font-medium text-accent-foreground hover:opacity-90 disabled:opacity-45 transition-opacity',
          isPermanentDelete ? 'bg-danger font-semibold' : 'bg-accent',
        ]"
        @click="submit('allow_once')"
      >
        {{ approveLabel }}
      </button>
      <button
        v-if="isApprovalSessionExemptible(props.item.category, props.item.taintSource, props.item.secretNames)"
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
        {{ actionLabels.deny }}
      </button>
    </div>
  </article>
</template>
