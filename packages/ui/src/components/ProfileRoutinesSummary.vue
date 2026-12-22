<script setup lang="ts">
import type { RoutineDto } from '@bots/protocol';
import {
  formatRoutineStatusMeta,
  formatRoutineTriggerSummary,
} from '../utils/routineFormat.js';

const props = withDefaults(
  defineProps<{
    routines?: readonly RoutineDto[];
    emptyText?: string;
  }>(),
  {
    routines: () => [],
    emptyText: '暂无绑定例程，可在对话中让 Bot 创建定时或 Webhook 例程。',
  },
);

const emit = defineEmits<{
  openRoutines: [];
}>();
</script>

<template>
  <section class="space-y-2.5" data-testid="profile-routines-section">
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-1.5">
        <span class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          例程
        </span>
        <span
          v-if="props.routines.length > 0"
          data-testid="profile-routines-count"
          class="rounded-pill bg-ink/[0.05] px-2 py-0.5 text-[10px] font-medium text-ink-secondary tabular-nums"
        >
          {{ props.routines.length }}
        </span>
      </div>
      <button
        type="button"
        data-testid="profile-open-routines-btn"
        class="text-[11px] font-medium text-accent hover:underline"
        @click="emit('openRoutines')"
      >
        管理例程
      </button>
    </div>

    <div
      v-if="props.routines.length === 0"
      data-testid="profile-routines-empty"
      class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-muted italic leading-relaxed"
    >
      {{ props.emptyText }}
    </div>

    <ul v-else class="space-y-1.5" data-testid="profile-routines-list">
      <li
        v-for="routine in props.routines"
        :key="routine.id"
        :data-testid="`profile-routine-item-${routine.id}`"
        class="rounded-item border border-hairline bg-code px-3 py-2.5 space-y-1"
      >
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 min-w-0">
            <span
              class="w-1.5 h-1.5 rounded-pill shrink-0"
              :class="routine.enabled ? 'bg-ok' : 'bg-ink-muted'"
              :title="routine.enabled ? '已启用' : '已暂停'"
            />
            <span class="text-xs font-medium text-ink truncate">
              {{ routine.name }}
            </span>
          </div>
          <span
            class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium shrink-0"
            :class="formatRoutineStatusMeta(routine.lastRunStatus).badgeClass"
          >
            {{ formatRoutineStatusMeta(routine.lastRunStatus).label }}
          </span>
        </div>
        <div class="text-[11px] text-ink-secondary truncate font-mono">
          {{ formatRoutineTriggerSummary(routine) }}
        </div>
      </li>
    </ul>
  </section>
</template>
