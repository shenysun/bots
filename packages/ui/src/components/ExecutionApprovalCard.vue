<script setup lang="ts">
import {
  isApprovalSessionExemptible,
  type ExecutionApprovalDecision,
  type ToolCallProjection,
} from '@bots/protocol';
import {
  APPROVAL_CATEGORY_LABELS,
  formatTaintBanner,
} from '../utils/activityFormat.js';

const props = defineProps<{
  toolCalls: readonly ToolCallProjection[];
  pendingApprovalIds?: Readonly<Record<string, boolean>>;
  approvalErrors?: Readonly<Record<string, string | undefined>>;
}>();

const emit = defineEmits<{
  resolveApproval: [
    payload: { approvalId: string; decision: ExecutionApprovalDecision },
  ];
  openLiveView: [payload: { approvalId: string }];
}>();

function formatPayload(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function isSubmittingApproval(approvalId: string): boolean {
  return Boolean(props.pendingApprovalIds?.[approvalId]);
}

function submitDecision(
  approvalId: string,
  decision: ExecutionApprovalDecision,
): void {
  if (isSubmittingApproval(approvalId)) {
    return;
  }
  emit('resolveApproval', { approvalId, decision });
}
</script>

<template>
  <div v-if="props.toolCalls.length > 0" class="my-1.5 space-y-2.5">
    <div
      v-for="tool in props.toolCalls"
      :key="`approval-${tool.approval!.approvalId}`"
      role="region"
      :aria-label="`等待审批：${tool.approval!.summary}`"
      data-testid="execution-approval-card"
      class="liquid-glass-strong rounded-card p-4 space-y-3 text-xs ring-1 ring-inset ring-warn/30"
    >
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          <span class="w-2 h-2 rounded-pill bg-warn animate-pulse shrink-0" />
          <span
            class="rounded-pill bg-warn-soft px-2 py-0.5 text-[10px] font-semibold text-warn-foreground shrink-0"
          >
            {{ APPROVAL_CATEGORY_LABELS[tool.approval!.category] }}
          </span>
          <span class="font-semibold text-ink truncate">
            {{ tool.approval!.machineLabel }}
          </span>
        </div>
        <span
          class="rounded-pill bg-warn-soft px-2 py-0.5 text-[10px] font-medium text-warn-foreground shrink-0"
        >
          需要审批
        </span>
      </div>

      <div class="font-mono text-[12px] text-ink break-all">
        {{ tool.approval!.summary }}
      </div>

      <div
        v-if="tool.approval!.secretNames && tool.approval!.secretNames.length > 0"
        data-testid="approval-secret-badges"
        role="note"
        class="rounded-item bg-accent-soft/80 px-3 py-2 space-y-1.5 ring-1 ring-inset ring-accent/25"
      >
        <div class="text-[11px] font-medium text-accent">
          本次命令请求注入以下执行密钥（仅支持单次允许）：
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <span
            v-for="secretName in tool.approval!.secretNames"
            :key="secretName"
            :data-testid="`approval-secret-badge-${secretName}`"
            class="rounded-pill border border-accent/30 bg-panel/80 px-2 py-0.5 text-[10.5px] font-mono font-medium text-ink"
          >
            {{ secretName }}
          </span>
        </div>
      </div>

      <div
        v-if="tool.approval!.taintSource"
        data-testid="approval-taint-banner"
        role="note"
        class="rounded-item bg-warn-soft px-3 py-2 text-[11.5px] leading-relaxed text-warn-foreground ring-1 ring-inset ring-warn/25"
      >
        {{ formatTaintBanner(tool.approval!.taintSource) }}
      </div>

      <pre
        v-if="tool.input !== undefined"
        class="max-h-36 overflow-auto rounded-control border border-code-border bg-code p-2.5 text-[11.5px] leading-relaxed text-ink-secondary font-mono"
      >{{ formatPayload(tool.input) }}</pre>

      <div
        v-if="props.approvalErrors?.[tool.approval!.approvalId]"
        data-testid="execution-approval-error"
        role="alert"
        aria-live="assertive"
        class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
      >
        {{ props.approvalErrors[tool.approval!.approvalId] }}
      </div>

      <div class="flex flex-wrap items-center gap-2 pt-0.5">
        <button
          v-if="tool.approval!.category === 'human_handoff'"
          type="button"
          data-testid="approval-open-live-view"
          class="min-h-[44px] md:min-h-0 rounded-pill border border-accent/40 bg-accent/10 px-3.5 py-1.5 text-[11.5px] font-medium text-accent hover:bg-accent/20 transition-all duration-200 ease-liquid active:scale-[0.97]"
          @click="emit('openLiveView', { approvalId: tool.approval!.approvalId })"
        >
          打开实时画面
        </button>
        <button
          type="button"
          data-testid="approval-allow-once"
          :disabled="isSubmittingApproval(tool.approval!.approvalId)"
          class="min-h-[44px] md:min-h-0 rounded-pill bg-accent px-3.5 py-1.5 text-[11.5px] font-medium text-accent-foreground hover:opacity-90 disabled:opacity-45 transition-all duration-200 ease-liquid active:scale-[0.97]"
          @click="submitDecision(tool.approval!.approvalId, 'allow_once')"
        >
          {{
            tool.approval!.category === 'human_handoff'
              ? '已完成，继续执行'
              : '仅本次允许'
          }}
        </button>
        <button
          v-if="
            isApprovalSessionExemptible(
              tool.approval!.category,
              tool.approval!.taintSource,
              tool.approval!.secretNames,
            )
          "
          type="button"
          data-testid="approval-allow-session"
          :disabled="isSubmittingApproval(tool.approval!.approvalId)"
          class="min-h-[44px] md:min-h-0 rounded-pill bg-warn-soft px-3.5 py-1.5 text-[11.5px] font-medium text-warn-foreground hover:opacity-85 disabled:opacity-45 transition-all duration-200 ease-liquid active:scale-[0.97]"
          @click="
            submitDecision(tool.approval!.approvalId, 'allow_for_session')
          "
        >
          本会话均允许
        </button>
        <button
          type="button"
          data-testid="approval-deny"
          :disabled="isSubmittingApproval(tool.approval!.approvalId)"
          class="min-h-[44px] md:min-h-0 rounded-pill border border-hairline bg-ink/[0.04] px-3.5 py-1.5 text-[11.5px] font-medium text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground disabled:opacity-45 transition-all duration-200 ease-liquid active:scale-[0.97]"
          @click="submitDecision(tool.approval!.approvalId, 'deny')"
        >
          {{
            tool.approval!.category === 'human_handoff'
              ? '拒绝接管并交还 Bot'
              : '拒绝'
          }}
        </button>
      </div>
    </div>
  </div>
</template>
