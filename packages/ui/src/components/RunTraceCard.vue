<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { ToolCallProjection, TurnRunTrace } from '@bots/protocol';
import { formatRunBudgetStopDisplay } from '../utils/formatRunBudget.js';
import {
  formatExecutionTargetLabel,
  formatLiveToolSummary,
  formatRunTraceDuration,
  formatToolDisplayName,
  formatToolErrorSummary,
  formatToolStatusMeta,
  formatToolStepDetail,
  resolveRunTraceDurationMs,
  resolveRunTraceTargets,
  resolveToolStepDurationMs,
} from '../utils/runTraceFormat.js';

const props = withDefaults(
  defineProps<{
    toolCalls: readonly ToolCallProjection[];
    runTrace?: TurnRunTrace;
    streaming?: boolean;
  }>(),
  {
    streaming: false,
  },
);

const expanded = ref(false);
const nowMs = ref(Date.now());
let timer: ReturnType<typeof setInterval> | null = null;

const runningCount = computed(
  () => props.toolCalls.filter((tc) => tc.status === 'running').length,
);

const awaitingApprovalCount = computed(
  () => props.toolCalls.filter((tc) => tc.status === 'awaiting_approval').length,
);

const hasActiveTools = computed(
  () => runningCount.value > 0 || awaitingApprovalCount.value > 0,
);

const errorCount = computed(
  () =>
    props.toolCalls.filter((tc) => tc.status === 'error' || (tc.isError && tc.status !== 'cancelled'))
      .length,
);

const cancelledCount = computed(
  () => props.toolCalls.filter((tc) => tc.status === 'cancelled').length,
);

const targetResolution = computed(() =>
  resolveRunTraceTargets(props.toolCalls, props.runTrace),
);

const headerTargetLabel = computed(() =>
  targetResolution.value.headerTarget
    ? formatExecutionTargetLabel(targetResolution.value.headerTarget)
    : null,
);

const liveActiveSummary = computed(() => {
  if (!props.streaming && !hasActiveTools.value) return null;
  for (let i = props.toolCalls.length - 1; i >= 0; i -= 1) {
    const tc = props.toolCalls[i]!;
    if (tc.status === 'running' || tc.status === 'awaiting_approval') {
      return formatLiveToolSummary(tc);
    }
  }
  return null;
});

const formattedDuration = computed(() =>
  formatRunTraceDuration(
    resolveRunTraceDurationMs(props.toolCalls, props.runTrace, nowMs.value),
  ),
);

const budgetStop = computed(() => props.runTrace?.budgetStop ?? null);

const budgetStopDisplay = computed(() =>
  budgetStop.value ? formatRunBudgetStopDisplay(budgetStop.value) : null,
);

const statusDotClass = computed(() => {
  if (runningCount.value > 0) return 'bg-accent animate-pulse';
  if (awaitingApprovalCount.value > 0) return 'bg-warn animate-pulse';
  if (errorCount.value > 0) return 'bg-danger';
  if (budgetStop.value) return 'bg-warn';
  if (cancelledCount.value > 0) return 'bg-ink-muted';
  return 'bg-ok';
});

function clearTimer(): void {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

function syncTimer(): void {
  if (hasActiveTools.value) {
    if (timer === null) {
      nowMs.value = Date.now();
      timer = setInterval(() => {
        nowMs.value = Date.now();
      }, 1000);
    }
  } else {
    clearTimer();
  }
}

function stepDurationText(step: ToolCallProjection): string | null {
  return formatRunTraceDuration(resolveToolStepDurationMs(step, nowMs.value));
}

watch(hasActiveTools, syncTimer);
onMounted(syncTimer);
onBeforeUnmount(clearTimer);
</script>

<template>
  <div
    v-if="props.toolCalls.length > 0 || Boolean(budgetStop)"
    data-testid="run-trace-card"
    role="region"
    aria-label="运行轨迹"
    class="liquid-glass rounded-card overflow-hidden transition-all duration-200 ease-liquid"
  >
    <button
      v-if="props.toolCalls.length > 0"
      type="button"
      data-testid="run-trace-toggle"
      :aria-expanded="expanded"
      class="w-full flex items-center justify-between gap-2.5 px-3.5 py-2 text-left hover:bg-[var(--glass-item-hover)] transition-colors"
      @click="expanded = !expanded"
    >
      <div class="flex items-center gap-2 min-w-0 flex-wrap">
        <span
          aria-hidden="true"
          class="w-2 h-2 rounded-pill shrink-0 transition-colors"
          :class="statusDotClass"
        />
        <span class="text-xs font-medium text-ink shrink-0">
          {{ props.toolCalls.length }} 次工具调用
        </span>
        <span
          v-if="budgetStop"
          class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium bg-warn-soft text-warn-foreground shrink-0"
        >
          预算熔断
        </span>
        <span
          v-if="errorCount > 0"
          class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium bg-danger-soft text-danger-foreground shrink-0"
        >
          {{ errorCount }} 失败
        </span>
        <span
          v-if="cancelledCount > 0"
          class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium bg-hairline text-ink-muted shrink-0"
        >
          {{ cancelledCount }} 已停止
        </span>
        <span
          v-if="awaitingApprovalCount > 0"
          class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium bg-warn-soft text-warn-foreground shrink-0"
        >
          待审批
        </span>
        <span
          v-if="headerTargetLabel"
          data-testid="run-trace-target"
          class="rounded-pill px-2 py-0.5 text-[10.5px] font-medium bg-ink/[0.06] text-ink-secondary shrink-0"
        >
          {{ headerTargetLabel }}
        </span>
        <span
          v-if="!expanded && liveActiveSummary"
          class="text-xs text-ink-muted truncate max-w-[260px]"
        >
          · {{ liveActiveSummary }}
        </span>
      </div>

      <div class="flex items-center gap-2 shrink-0">
        <span
          v-if="formattedDuration"
          data-testid="run-trace-duration"
          class="text-[11px] text-ink-muted tabular-nums font-mono"
        >
          {{ formattedDuration }}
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

    <div
      v-if="budgetStop && budgetStopDisplay"
      data-testid="run-trace-budget-stop"
      role="status"
      class="bg-warn-soft/55 px-3.5 py-2.5 space-y-1 text-xs"
      :class="props.toolCalls.length > 0 ? 'border-t border-hairline' : ''"
    >
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <div class="flex items-center gap-1.5 flex-wrap min-w-0">
          <span
            aria-hidden="true"
            class="w-2 h-2 rounded-pill bg-warn shrink-0"
          />
          <span class="rounded-pill bg-warn-soft px-1.5 py-0.5 text-[10px] font-semibold text-warn-foreground shrink-0">
            预算熔断
          </span>
          <span class="font-medium text-warn-foreground">
            {{ budgetStopDisplay.reasonLabel }}
          </span>
          <span class="font-mono text-[11px] text-ink-secondary tabular-nums">
            · {{ budgetStopDisplay.stepsText }}
          </span>
          <span
            v-if="budgetStopDisplay.costText"
            class="font-mono text-[11px] text-ink-secondary tabular-nums"
          >
            · {{ budgetStopDisplay.costText }}
          </span>
        </div>
        <div
          v-if="props.toolCalls.length === 0 && (headerTargetLabel || formattedDuration)"
          class="flex items-center gap-2 shrink-0"
        >
          <span
            v-if="headerTargetLabel"
            data-testid="run-trace-target"
            class="rounded-pill px-2 py-0.5 text-[10.5px] font-medium bg-ink/[0.06] text-ink-secondary shrink-0"
          >
            {{ headerTargetLabel }}
          </span>
          <span
            v-if="formattedDuration"
            data-testid="run-trace-duration"
            class="text-[11px] text-ink-muted tabular-nums font-mono"
          >
            {{ formattedDuration }}
          </span>
        </div>
      </div>
      <p class="text-[11.5px] text-ink-secondary leading-snug break-words">
        {{ budgetStop.summary }}
      </p>
    </div>

    <ol
      v-if="expanded && props.toolCalls.length > 0"
      data-testid="run-trace-list"
      class="border-t border-hairline px-3 py-2 space-y-1.5"
    >
      <li
        v-for="(step, idx) in props.toolCalls"
        :key="step.id"
        data-testid="run-trace-step"
        :data-status="step.status"
        class="rounded-item px-2.5 py-1.5 space-y-1 transition-colors"
        :class="
          step.status === 'running'
            ? 'bg-accent-soft/40'
            : step.status === 'error'
              ? 'bg-danger-soft/35'
              : 'bg-transparent'
        "
      >
        <div class="flex items-start justify-between gap-2.5">
          <div class="flex items-baseline gap-2 min-w-0">
            <span
              class="text-[10.5px] font-mono tabular-nums text-ink-muted shrink-0"
            >
              {{ idx + 1 }}
            </span>
            <div class="min-w-0 text-xs leading-snug break-words">
              <span class="font-medium text-ink">
                {{ formatToolDisplayName(step.name) }}
              </span>
              <span
                v-if="formatToolStepDetail(step)"
                class="text-ink-secondary ml-1.5"
              >
                {{ formatToolStepDetail(step) }}
              </span>
            </div>
          </div>

          <div class="flex items-center gap-1.5 shrink-0">
            <span
              v-if="targetResolution.showStepTargets && step.executionTarget"
              data-testid="run-trace-step-target"
              class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium bg-ink/[0.06] text-ink-secondary"
            >
              {{ formatExecutionTargetLabel(step.executionTarget) }}
            </span>
            <span
              v-if="stepDurationText(step)"
              class="text-[11px] text-ink-muted tabular-nums font-mono"
            >
              {{ stepDurationText(step) }}
            </span>
            <span
              class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium"
              :class="formatToolStatusMeta(step.status).badgeClass"
            >
              {{ formatToolStatusMeta(step.status).label }}
            </span>
          </div>
        </div>

        <div
          v-if="formatToolErrorSummary(step)"
          data-testid="run-trace-error"
          class="pl-4 text-[11.5px] text-danger-foreground leading-snug break-words"
        >
          {{ formatToolErrorSummary(step) }}
        </div>
      </li>
    </ol>
  </div>
</template>
