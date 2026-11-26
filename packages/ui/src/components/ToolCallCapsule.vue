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
  running: 'bg-amber-500/15 text-amber-300',
  awaiting_approval: 'bg-amber-500/20 text-amber-200',
  completed: 'bg-emerald-500/15 text-emerald-300',
  error: 'bg-rose-500/15 text-rose-300',
  cancelled: 'bg-zinc-500/15 text-zinc-300',
};

const dotClass = computed(() => {
  if (isRunning.value) return 'bg-amber-400 animate-pulse';
  if (hasError.value) return 'bg-rose-400';
  if (hasCancelled.value) return 'bg-zinc-400';
  return 'bg-emerald-400';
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
      class="inline-flex max-w-full items-center gap-2 rounded-full border border-white/10 bg-zinc-900/80 px-3 py-1 text-xs text-zinc-300 hover:bg-zinc-800/80 hover:text-white transition-colors"
      @click="isExpanded = !isExpanded"
    >
      <span
        class="w-1.5 h-1.5 rounded-full shrink-0"
        :class="dotClass"
      />
      <span class="truncate">{{ capsuleLabel }}</span>
      <svg
        class="w-3.5 h-3.5 shrink-0 text-zinc-500 transition-transform duration-150"
        :class="isExpanded ? 'rotate-180' : ''"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
      >
        <path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7" />
      </svg>
    </button>

    <div
      v-for="tool in awaitingApprovalTools"
      :key="`approval-${tool.approval!.approvalId}`"
      data-testid="execution-approval-card"
      class="mt-2 rounded-xl border border-amber-500/30 bg-amber-950/25 p-3 space-y-2.5 text-xs"
    >
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          <span class="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-200 shrink-0">
            {{ tool.approval!.category === 'shell' ? 'Shell' : 'File write' }}
          </span>
          <span class="font-medium text-zinc-100 truncate">
            {{ tool.approval!.machineLabel }}
          </span>
        </div>
        <span class="text-[11px] text-amber-300 shrink-0">Approval required</span>
      </div>

      <div class="font-mono text-[11px] text-zinc-200 break-all">
        {{ tool.approval!.summary }}
      </div>

      <pre
        v-if="tool.input !== undefined"
        class="max-h-32 overflow-auto rounded-lg bg-zinc-950/80 p-2 text-[11px] text-zinc-300 font-mono"
      >{{ formatPayload(tool.input) }}</pre>

      <div class="flex flex-wrap items-center gap-2 pt-0.5">
        <button
          type="button"
          data-testid="approval-allow-once"
          :disabled="isSubmittingApproval(tool.approval!.approvalId)"
          class="rounded-lg bg-white px-2.5 py-1 text-[11px] font-medium text-zinc-950 hover:bg-zinc-200 disabled:opacity-50 transition-colors"
          @click="submitDecision(tool.approval!.approvalId, 'allow_once')"
        >
          Allow once
        </button>
        <button
          type="button"
          data-testid="approval-allow-thread"
          :disabled="isSubmittingApproval(tool.approval!.approvalId)"
          class="rounded-lg border border-amber-400/30 bg-amber-500/15 px-2.5 py-1 text-[11px] font-medium text-amber-100 hover:bg-amber-500/25 disabled:opacity-50 transition-colors"
          @click="submitDecision(tool.approval!.approvalId, 'allow_for_thread')"
        >
          Allow for this thread
        </button>
        <button
          type="button"
          data-testid="approval-deny"
          :disabled="isSubmittingApproval(tool.approval!.approvalId)"
          class="rounded-lg border border-white/10 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-300 hover:bg-rose-950/60 hover:text-rose-200 disabled:opacity-50 transition-colors"
          @click="submitDecision(tool.approval!.approvalId, 'deny')"
        >
          Deny
        </button>
      </div>
    </div>

    <div
      v-if="isExpanded"
      data-testid="tool-capsule-details"
      class="mt-2 rounded-xl border border-white/10 bg-zinc-900/60 p-3 space-y-2.5 text-xs"
    >
      <div
        v-for="tool in props.toolCalls"
        :key="tool.id"
        class="space-y-1.5 border-b border-white/5 pb-2 last:border-b-0 last:pb-0"
      >
        <div class="flex items-center justify-between gap-2">
          <span class="font-medium text-zinc-200 truncate">{{ tool.summary }}</span>
          <span
            class="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium uppercase"
            :class="STATUS_TONE[tool.status]"
          >
            {{ tool.status }}
          </span>
        </div>

        <div v-if="tool.input !== undefined" class="space-y-0.5">
          <div class="text-[10px] uppercase tracking-wider text-zinc-500">Input</div>
          <pre
            class="overflow-x-auto rounded-lg bg-zinc-950/80 p-2 text-[11px] text-zinc-300 font-mono"
          >{{ formatPayload(tool.input) }}</pre>
        </div>

        <div v-if="tool.output !== undefined" class="space-y-0.5">
          <div class="text-[10px] uppercase tracking-wider text-zinc-500">Output</div>
          <pre
            class="overflow-x-auto rounded-lg bg-zinc-950/80 p-2 text-[11px] text-zinc-300 font-mono"
          >{{ formatPayload(tool.output) }}</pre>
        </div>
      </div>
    </div>
  </div>
</template>
