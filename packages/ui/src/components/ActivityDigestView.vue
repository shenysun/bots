<script lang="ts">
export interface DigestUiState {
  readonly windowHours: number;
  readonly loading: boolean;
  readonly error: string | null;
  readonly defaultTimezone?: string;
  readonly savingSettings?: boolean;
  readonly settingsError?: string | null;
  readonly settingsFeedback?: string | null;
  readonly isSendingDigest?: boolean;
  readonly sendError?: string | null;
  readonly sendFeedback?: string | null;
}
</script>

<script setup lang="ts">
import { computed } from 'vue';
import type { BotDto, GroupDto, RoutineDigestDto } from '@bots/protocol';
import {
  formatActivityDuration,
  formatActivityStatusMeta,
  resolveSessionLabel,
  truncateActivityText,
} from '../utils/activityFormat.js';
import {
  DIGEST_WINDOW_PRESETS,
  buildDigestSummaryPills,
  formatDigestWindowLabel,
} from '../utils/digestFormat.js';
import { formatRoutineTimestamp } from '../utils/routineFormat.js';

const props = withDefaults(
  defineProps<{
    digest: RoutineDigestDto | null;
    windowHours?: number;
    loading?: boolean;
    error?: string | null;
    attentionCount?: number;
    bots?: readonly BotDto[];
    groups?: readonly GroupDto[];
    routineBusyIds?: Readonly<Record<string, boolean>>;
    routineRunFeedbackById?: Readonly<Record<string, string | undefined>>;
    routineError?: string | null;
  }>(),
  {
    windowHours: 24,
    loading: false,
    error: null,
    attentionCount: 0,
    bots: () => [],
    groups: () => [],
    routineBusyIds: () => ({}),
    routineRunFeedbackById: () => ({}),
    routineError: null,
  },
);

const emit = defineEmits<{
  selectWindow: [windowHours: number];
  refresh: [];
  jumpToSession: [sessionId: string];
  runRoutineNow: [routineId: string];
}>();

const summaryPills = computed(() =>
  props.digest
    ? buildDigestSummaryPills(props.digest.counts, props.attentionCount)
    : [],
);

const activeWindowLabel = computed(() =>
  formatDigestWindowLabel(props.digest?.windowHours ?? props.windowHours),
);
</script>

<template>
  <section
    data-testid="activity-digest-section"
    class="space-y-3.5"
  >
    <!-- Window Preset Bar -->
    <div class="flex items-center justify-between gap-2">
      <div
        role="group"
        aria-label="摘要时间窗口"
        class="inline-flex items-center rounded-pill border border-hairline bg-ink/[0.04] p-0.5"
      >
        <button
          v-for="preset in DIGEST_WINDOW_PRESETS"
          :key="preset.hours"
          type="button"
          :data-testid="`digest-window-preset-${preset.hours}`"
          :aria-pressed="props.windowHours === preset.hours"
          class="rounded-pill px-2.5 py-1 text-[11px] font-medium transition-colors duration-150 tabular-nums"
          :class="
            props.windowHours === preset.hours
              ? 'bg-accent text-accent-foreground shadow-2xs'
              : 'text-ink-secondary hover:text-ink'
          "
          @click="emit('selectWindow', preset.hours)"
        >
          {{ preset.shortLabel }}
        </button>
      </div>

      <button
        type="button"
        data-testid="digest-refresh-btn"
        :disabled="props.loading"
        class="rounded-pill border border-hairline bg-ink/[0.04] px-2.5 py-1 text-[10.5px] font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors disabled:opacity-45"
        @click="emit('refresh')"
      >
        {{ props.loading ? '刷新中…' : '刷新' }}
      </button>
    </div>

    <!-- Error Alerts -->
    <div
      v-if="props.error"
      role="alert"
      data-testid="digest-error-banner"
      class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
    >
      {{ props.error }}
    </div>

    <div
      v-if="props.routineError"
      role="alert"
      class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
    >
      {{ props.routineError }}
    </div>

    <!-- Loading Skeleton (initial load without digest) -->
    <div
      v-if="props.loading && !props.digest"
      data-testid="digest-loading"
      class="rounded-item border border-hairline bg-code p-4 text-xs text-ink-muted text-center"
    >
      正在生成{{ formatDigestWindowLabel(props.windowHours) }}摘要…
    </div>

    <template v-else-if="props.digest">
      <!-- 200-run Truncation Banner -->
      <div
        v-if="props.digest.truncated"
        data-testid="digest-truncated-banner"
        role="status"
        class="rounded-item border border-warn/30 bg-warn-soft px-3 py-2 text-[11px] text-warn-foreground leading-relaxed"
      >
        当前窗口已达 200 条运行记录上限，统计与列表仅反映最近 200 次执行。
      </div>

      <!-- Summary Count Pills -->
      <div
        data-testid="digest-summary-pills"
        class="grid grid-cols-4 gap-1.5"
      >
        <div
          v-for="pill in summaryPills"
          :key="pill.key"
          :data-testid="`digest-pill-${pill.key}`"
          class="rounded-item px-2 py-2 text-center space-y-0.5"
          :class="pill.badgeClass"
        >
          <div class="text-sm font-semibold tabular-nums leading-none">
            {{ pill.count }}
          </div>
          <div class="text-[10px] font-medium opacity-90">
            {{ pill.label }}
          </div>
        </div>
      </div>

      <!-- Empty State -->
      <div
        v-if="props.digest.counts.total === 0"
        data-testid="digest-empty-state"
        class="rounded-item border border-hairline bg-code p-4 text-xs text-ink-muted italic text-center"
      >
        {{ activeWindowLabel }}内暂无例程运行记录
      </div>

      <template v-else>
        <!-- Failures & Anomalies -->
        <section
          v-if="props.digest.failures.length > 0"
          data-testid="digest-failures-section"
          class="space-y-2"
        >
          <h4 class="text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
            异常与失败（{{ props.digest.failures.length }}）
          </h4>

          <article
            v-for="item in props.digest.failures"
            :key="item.runId"
            :data-testid="`digest-failure-${item.runId}`"
            class="rounded-item border border-danger/25 bg-code p-3 space-y-2"
          >
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0 space-y-0.5">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="text-xs font-semibold text-ink break-words">
                    {{ item.routineName }}
                  </span>
                  <span
                    :data-testid="`digest-failure-status-${item.runId}`"
                    class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium shrink-0"
                    :class="formatActivityStatusMeta(item.status).badgeClass"
                  >
                    {{ formatActivityStatusMeta(item.status).label }}
                  </span>
                </div>
                <div class="text-[10.5px] text-ink-muted font-mono">
                  {{ formatRoutineTimestamp(item.triggeredAt) }}
                </div>
              </div>
            </div>

            <p
              v-if="truncateActivityText(item.errorMessage)"
              :data-testid="`digest-failure-error-${item.runId}`"
              class="text-[11px] rounded-control bg-danger-soft px-2 py-1 text-danger-foreground break-words"
            >
              {{ truncateActivityText(item.errorMessage) }}
            </p>

            <div class="flex flex-wrap items-center gap-1.5 pt-1 border-t border-hairline">
              <button
                v-if="item.targetId"
                type="button"
                :data-testid="`digest-failure-jump-${item.runId}`"
                :disabled="!resolveSessionLabel(item.targetId, props.bots, props.groups).exists"
                class="inline-flex items-center gap-1 rounded-pill bg-accent-soft px-2 py-0.5 text-[10.5px] font-medium text-accent hover:opacity-85 transition-opacity disabled:opacity-45 disabled:cursor-not-allowed"
                @click="emit('jumpToSession', item.targetId)"
              >
                <span>{{ resolveSessionLabel(item.targetId, props.bots, props.groups).label }}</span>
                <span aria-hidden="true">↗</span>
              </button>
              <button
                type="button"
                :data-testid="`digest-failure-retry-${item.runId}`"
                :disabled="Boolean(props.routineBusyIds[item.routineId])"
                class="min-h-[28px] md:min-h-0 rounded-pill border border-hairline bg-ink/[0.04] px-2.5 py-0.5 text-[10.5px] font-medium text-ink hover:bg-[var(--glass-item-hover)] transition-colors disabled:opacity-45"
                @click="emit('runRoutineNow', item.routineId)"
              >
                {{ props.routineRunFeedbackById[item.routineId] || '重试' }}
              </button>
            </div>
          </article>
        </section>

        <!-- Succeeded Key Outputs -->
        <section
          v-if="props.digest.highlights.length > 0"
          data-testid="digest-highlights-section"
          class="space-y-2"
        >
          <h4 class="text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
            成功关键输出（{{ props.digest.highlights.length }}）
          </h4>

          <article
            v-for="item in props.digest.highlights"
            :key="item.runId"
            :data-testid="`digest-highlight-${item.runId}`"
            class="rounded-item border border-hairline bg-code p-3 space-y-2"
          >
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0 space-y-0.5">
                <div class="text-xs font-semibold text-ink break-words">
                  {{ item.routineName }}
                </div>
                <div class="flex items-center gap-2 text-[10.5px] text-ink-muted font-mono">
                  <span>{{ formatRoutineTimestamp(item.finishedAt) }}</span>
                  <span v-if="formatActivityDuration(item.durationMs)" class="tabular-nums">
                    {{ formatActivityDuration(item.durationMs) }}
                  </span>
                </div>
              </div>
              <button
                v-if="item.targetId"
                type="button"
                :data-testid="`digest-highlight-jump-${item.runId}`"
                :disabled="!resolveSessionLabel(item.targetId, props.bots, props.groups).exists"
                class="inline-flex items-center gap-1 rounded-pill bg-accent-soft px-2 py-0.5 text-[10.5px] font-medium text-accent hover:opacity-85 transition-opacity disabled:opacity-45 disabled:cursor-not-allowed shrink-0"
                @click="emit('jumpToSession', item.targetId)"
              >
                <span>{{ resolveSessionLabel(item.targetId, props.bots, props.groups).label }}</span>
                <span aria-hidden="true">↗</span>
              </button>
            </div>

            <p
              :data-testid="`digest-highlight-summary-${item.runId}`"
              class="text-[11px] rounded-control bg-ink/[0.03] px-2 py-1.5 text-ink-secondary break-words leading-relaxed"
            >
              {{ item.summary?.trim() || '已完成，无文本输出' }}
            </p>
          </article>
        </section>
      </template>
    </template>

    <!-- Named slot for DigestSettingsPanel (wired in #137) -->
    <slot name="settings" />
  </section>
</template>
