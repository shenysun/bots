<script setup lang="ts">
import { computed, ref } from 'vue';
import type {
  ExecutionApprovalDecision,
  ToolCallProjection,
  ToolCallStatus,
} from '@bots/protocol';

const props = defineProps<{
  toolCalls: ToolCallProjection[];
  pendingApprovalIds?: Readonly<Record<string, boolean>>;
}>();

const emit = defineEmits<{
  resolveApproval: [
    payload: { approvalId: string; decision: ExecutionApprovalDecision },
  ];
}>();

const isExpanded = ref(false);

const awaitingApprovalTools = computed(() =>
  props.toolCalls.filter(
    (tc) => tc.status === 'awaiting_approval' && tc.approval !== undefined,
  ),
);

const runningTool = computed(
  () => props.toolCalls.find((tc) => tc.status === 'running') ?? null,
);

const isRunning = computed(
  () => runningTool.value !== null || awaitingApprovalTools.value.length > 0,
);

const hasError = computed(() =>
  props.toolCalls.some((tc) => tc.status === 'error'),
);

const hasCancelled = computed(() =>
  props.toolCalls.some((tc) => tc.status === 'cancelled'),
);

const capsuleLabel = computed(() => {
  const pending = awaitingApprovalTools.value[0];
  if (pending) {
    return `Awaiting approval: ${pending.summary}`;
  }
  if (runningTool.value) {
    return runningTool.value.summary;
  }
  const count = props.toolCalls.length;
  const stepWord = count === 1 ? 'step' : 'steps';
  if (hasError.value) {
    return `${count} tool ${stepWord} (with errors)`;
  }
  if (hasCancelled.value) {
    return `${count} tool ${stepWord} stopped`;
  }
  return `${count} tool ${stepWord} completed`;
});

const STATUS_TONE: Record<ToolCallStatus, string> = {
  running: 'bg-warn-soft text-warn-foreground',
  awaiting_approval: 'bg-warn-soft text-warn-foreground',
  completed: 'bg-ok-soft text-ok-foreground',
  error: 'bg-danger-soft text-danger-foreground',
  cancelled: 'bg-ink/[0.06] text-ink-secondary',
};

const dotClass = computed(() => {
  if (isRunning.value) return 'bg-warn animate-pulse';
  if (hasError.value) return 'bg-danger';
  if (hasCancelled.value) return 'bg-ink-muted';
  return 'bg-ok';
});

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
  <div v-if="props.toolCalls.length > 0" class="my-1.5" data-testid="tool-capsule">
    <button
      type="button"
      data-testid="tool-capsule-toggle"
      :aria-expanded="isExpanded ? 'true' : 'false'"
      class="liquid-glass-pill liquid-interactive inline-flex max-w-full items-center gap-2 rounded-pill px-3.5 py-1.5 text-xs font-medium text-ink-secondary hover:text-ink transition-all duration-200 ease-liquid active:scale-[0.985]"
      @click="isExpanded = !isExpanded"
    >
      <span
        class="w-1.5 h-1.5 rounded-pill shrink-0"
        :class="dotClass"
      />
      <span class="truncate">{{ capsuleLabel }}</span>
      <svg
        class="w-3.5 h-3.5 shrink-0 text-ink-muted transition-transform duration-200 ease-liquid"
        :class="isExpanded ? 'rotate-180' : ''"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
      >
        <path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7" />
      </svg>
    </button>

    <!-- In-Band Execution Approval Card -->
    <div
      v-for="tool in awaitingApprovalTools"
      :key="`approval-${tool.approval!.approvalId}`"
      data-testid="execution-approval-card"
      class="liquid-glass-strong mt-2.5 rounded-card p-4 space-y-3 text-xs ring-1 ring-inset ring-warn/30"
    >
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          <span class="w-2 h-2 rounded-pill bg-warn animate-pulse shrink-0" />
          <span class="rounded-pill bg-warn-soft px-2 py-0.5 text-[10px] font-semibold text-warn-foreground shrink-0">
            {{ tool.approval!.category === 'shell' ? 'Shell' : 'File write' }}
          </span>
          <span class="font-semibold text-ink truncate">
            {{ tool.approval!.machineLabel }}
          </span>
        </div>
        <span class="rounded-pill bg-warn-soft px-2 py-0.5 text-[10px] font-medium text-warn-foreground shrink-0">
          Approval required
        </span>
      </div>

      <div class="font-mono text-[12px] text-ink break-all">
        {{ tool.approval!.summary }}
      </div>

      <pre
        v-if="tool.input !== undefined"
        class="max-h-36 overflow-auto rounded-control border border-code-border bg-code p-2.5 text-[11.5px] leading-relaxed text-ink-secondary font-mono"
      >{{ formatPayload(tool.input) }}</pre>

      <div class="flex flex-wrap items-center gap-2 pt-0.5">
        <button
          type="button"
          data-testid="approval-allow-once"
          :disabled="isSubmittingApproval(tool.approval!.approvalId)"
          class="rounded-pill bg-accent px-3.5 py-1.5 text-[11.5px] font-medium text-accent-foreground hover:opacity-90 disabled:opacity-45 transition-all duration-200 ease-liquid active:scale-[0.97]"
          @click="submitDecision(tool.approval!.approvalId, 'allow_once')"
        >
          Allow once
        </button>
        <button
          type="button"
          data-testid="approval-allow-session"
          :disabled="isSubmittingApproval(tool.approval!.approvalId)"
          class="rounded-pill bg-warn-soft px-3.5 py-1.5 text-[11.5px] font-medium text-warn-foreground hover:opacity-85 disabled:opacity-45 transition-all duration-200 ease-liquid active:scale-[0.97]"
          @click="submitDecision(tool.approval!.approvalId, 'allow_for_session')"
        >
          Allow for this session
        </button>
        <button
          type="button"
          data-testid="approval-deny"
          :disabled="isSubmittingApproval(tool.approval!.approvalId)"
          class="rounded-pill border border-hairline bg-ink/[0.04] px-3.5 py-1.5 text-[11.5px] font-medium text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground disabled:opacity-45 transition-all duration-200 ease-liquid active:scale-[0.97]"
          @click="submitDecision(tool.approval!.approvalId, 'deny')"
        >
          Deny
        </button>
      </div>
    </div>

    <!-- Expanded Tool Details -->
    <div
      v-if="isExpanded"
      data-testid="tool-capsule-details"
      class="liquid-glass mt-2.5 rounded-card p-3.5 space-y-3 text-xs"
    >
      <div
        v-for="tool in props.toolCalls"
        :key="tool.id"
        class="space-y-2 border-b border-hairline pb-3 last:border-b-0 last:pb-0"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="font-medium text-ink truncate">{{ tool.summary }}</span>
          <span
            class="shrink-0 rounded-pill px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide"
            :class="STATUS_TONE[tool.status]"
          >
            {{ tool.status }}
          </span>
        </div>

        <div v-if="tool.input !== undefined" class="space-y-1">
          <div class="text-[10px] font-medium uppercase tracking-wider text-ink-muted">Input</div>
          <pre
            class="overflow-x-auto rounded-control border border-code-border bg-code p-2.5 text-[11.5px] leading-relaxed text-ink-secondary font-mono"
          >{{ formatPayload(tool.input) }}</pre>
        </div>

        <div v-if="tool.output !== undefined" class="space-y-1">
          <div class="text-[10px] font-medium uppercase tracking-wider text-ink-muted">Output</div>
          <pre
            class="overflow-x-auto rounded-control border border-code-border bg-code p-2.5 text-[11.5px] leading-relaxed text-ink-secondary font-mono"
          >{{ formatPayload(tool.output) }}</pre>
        </div>
      </div>
    </div>
  </div>
</template>
