<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { SubagentTaskProjection } from '@bots/protocol';

const props = withDefaults(
  defineProps<{
    subagents: readonly SubagentTaskProjection[];
    hasStreamingContent?: boolean;
  }>(),
  {
    hasStreamingContent: false,
  },
);

const userToggled = ref(false);
const expanded = ref(!props.hasStreamingContent);
const nowMs = ref(Date.now());
let timer: ReturnType<typeof setInterval> | null = null;

const runningCount = computed(
  () => props.subagents.filter((t) => t.status === 'running').length,
);

const completedCount = computed(
  () => props.subagents.filter((t) => t.status === 'completed').length,
);

const failedCount = computed(
  () => props.subagents.filter((t) => t.status === 'failed').length,
);

const totalCount = computed(() => props.subagents.length);

const finishedCount = computed(() => totalCount.value - runningCount.value);

const progressPercent = computed(() => {
  if (totalCount.value === 0) return 0;
  return Math.round((finishedCount.value / totalCount.value) * 100);
});

const headline = computed(() => {
  if (runningCount.value > 0) {
    return runningCount.value === 1
      ? '1 个子代理协作中'
      : `${runningCount.value} 个子代理并行协作中`;
  }
  if (props.hasStreamingContent) {
    return `已完成 ${totalCount.value} 个子代理协作`;
  }
  if (failedCount.value > 0 && completedCount.value === 0) {
    return '子代理任务未完成 · 正在整理回复…';
  }
  return '子代理已完成 · 正在整合最终结果…';
});

const latestSummary = computed(() => {
  for (let i = props.subagents.length - 1; i >= 0; i -= 1) {
    const task = props.subagents[i]!;
    if (task.status === 'running') {
      return task.summary || task.title;
    }
  }
  return undefined;
});

function formatElapsed(task: SubagentTaskProjection): string {
  const start = Date.parse(task.startedAt);
  if (Number.isNaN(start)) {
    return '';
  }
  const end = task.completedAt ? Date.parse(task.completedAt) : nowMs.value;
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

function statusLabel(status: SubagentTaskProjection['status']): string {
  switch (status) {
    case 'running':
      return '进行中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'stopped':
      return '已停止';
  }
}

function toggleExpanded(): void {
  userToggled.value = true;
  expanded.value = !expanded.value;
}

function syncTimer(): void {
  if (runningCount.value > 0) {
    if (timer === null) {
      nowMs.value = Date.now();
      timer = setInterval(() => {
        nowMs.value = Date.now();
      }, 1000);
    }
  } else if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

watch(
  () => props.hasStreamingContent,
  (streaming) => {
    if (!userToggled.value && streaming) {
      expanded.value = false;
    }
  },
);

watch(runningCount, syncTimer);

onMounted(syncTimer);

onBeforeUnmount(() => {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
});
</script>

<template>
  <div
    v-if="props.subagents.length > 0"
    data-testid="subagent-activity-card"
    role="region"
    aria-label="子代理协作状态"
    class="liquid-glass rounded-card overflow-hidden transition-all duration-200 ease-liquid"
  >
    <button
      type="button"
      data-testid="subagent-activity-toggle"
      :aria-expanded="expanded"
      class="w-full flex items-center justify-between gap-3 px-3.5 py-2.5 text-left hover:bg-[var(--glass-item-hover)] transition-colors"
      @click="toggleExpanded"
    >
      <div class="flex items-center gap-2.5 min-w-0">
        <span
          class="w-2 h-2 rounded-pill shrink-0 transition-colors"
          :class="
            runningCount > 0
              ? 'bg-accent animate-pulse'
              : failedCount > 0 && completedCount === 0
                ? 'bg-danger'
                : 'bg-ok'
          "
        />
        <div class="min-w-0 flex items-center gap-2">
          <span class="text-xs font-medium text-ink truncate">
            {{ headline }}
          </span>
          <span
            v-if="!expanded && latestSummary"
            class="hidden sm:inline text-xs text-ink-muted truncate"
          >
            · {{ latestSummary }}
          </span>
        </div>
      </div>

      <div class="flex items-center gap-2 shrink-0">
        <span
          data-testid="subagent-activity-counter"
          class="rounded-pill px-2 py-0.5 text-[11px] font-medium tabular-nums"
          :class="
            runningCount > 0
              ? 'bg-accent-soft text-accent'
              : 'bg-ok-soft text-ok-foreground'
          "
        >
          {{ finishedCount }}/{{ totalCount }}
        </span>
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          class="w-3.5 h-3.5 text-ink-muted transition-transform duration-200 ease-liquid"
          :class="expanded ? 'rotate-180' : ''"
        >
          <path
            d="M4 6l4 4 4-4"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </div>
    </button>

    <!-- Subtle progress bar for multi-subagent runs -->
    <div
      v-if="totalCount > 1 && runningCount > 0"
      class="h-[2px] w-full bg-hairline overflow-hidden"
    >
      <div
        class="h-full bg-accent/70 transition-all duration-300 ease-liquid"
        :style="{ width: `${Math.max(progressPercent, 8)}%` }"
      />
    </div>

    <!-- Expanded subagent list -->
    <div
      v-if="expanded"
      data-testid="subagent-activity-list"
      class="border-t border-hairline px-3 py-2 space-y-1.5"
    >
      <div
        v-for="task in props.subagents"
        :key="task.taskId"
        data-testid="subagent-task-item"
        :data-status="task.status"
        class="flex items-start justify-between gap-3 rounded-item px-2.5 py-2 transition-colors"
        :class="
          task.status === 'running'
            ? 'bg-accent-soft/45'
            : 'bg-transparent'
        "
      >
        <div class="flex items-start gap-2.5 min-w-0">
          <!-- Status indicator -->
          <span
            v-if="task.status === 'running'"
            aria-hidden="true"
            class="mt-1.5 w-1.5 h-1.5 rounded-pill bg-accent animate-pulse shrink-0"
          />
          <span
            v-else-if="task.status === 'completed'"
            aria-hidden="true"
            class="mt-0.5 w-4 h-4 rounded-pill bg-ok-soft text-ok-foreground inline-flex items-center justify-center text-[10px] font-semibold shrink-0"
          >
            ✓
          </span>
          <span
            v-else-if="task.status === 'failed'"
            aria-hidden="true"
            class="mt-0.5 w-4 h-4 rounded-pill bg-danger-soft text-danger-foreground inline-flex items-center justify-center text-[10px] font-semibold shrink-0"
          >
            !
          </span>
          <span
            v-else
            aria-hidden="true"
            class="mt-0.5 w-4 h-4 rounded-pill bg-hairline text-ink-muted inline-flex items-center justify-center text-[10px] font-semibold shrink-0"
          >
            –
          </span>

          <div class="min-w-0 space-y-0.5">
            <div class="text-xs font-medium text-ink leading-snug break-words">
              {{ task.title }}
            </div>
            <div
              v-if="task.summary && task.summary !== task.title"
              data-testid="subagent-task-summary"
              class="text-[11.5px] text-ink-secondary leading-snug break-words"
            >
              {{ task.summary }}
            </div>
          </div>
        </div>

        <div class="flex items-center gap-1.5 shrink-0 pt-0.5">
          <span
            v-if="formatElapsed(task)"
            class="text-[11px] text-ink-muted tabular-nums font-mono"
          >
            {{ formatElapsed(task) }}
          </span>
          <span
            class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium"
            :class="
              task.status === 'running'
                ? 'bg-accent-soft text-accent'
                : task.status === 'completed'
                  ? 'bg-ok-soft text-ok-foreground'
                  : task.status === 'failed'
                    ? 'bg-danger-soft text-danger-foreground'
                    : 'bg-hairline text-ink-muted'
            "
          >
            {{ statusLabel(task.status) }}
          </span>
        </div>
      </div>
    </div>
  </div>
</template>
