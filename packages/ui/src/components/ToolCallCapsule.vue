<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ToolCallProjection, ToolCallStatus } from '@bots/protocol';

const props = defineProps<{
  toolCalls: ToolCallProjection[];
}>();

const isExpanded = ref(false);

const runningTool = computed(
  () => props.toolCalls.find((tc) => tc.status === 'running') ?? null,
);

const isRunning = computed(() => runningTool.value !== null);

const hasError = computed(() =>
  props.toolCalls.some((tc) => tc.status === 'error'),
);

const hasCancelled = computed(() =>
  props.toolCalls.some((tc) => tc.status === 'cancelled'),
);

const capsuleLabel = computed(() => {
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
