<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { RotatedRoutineWebhookSecret } from '@bots/client-core';
import type {
  BotDto,
  GroupDto,
  ModelTierStatuses,
  RoutineDto,
} from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import {
  MODEL_TIER_LABELS,
  formatModelTierWarningSummary,
  resolveModelTierWarnings,
} from '../utils/formatModelTier.js';
import { formatRunBudgetPills } from '../utils/formatRunBudget.js';
import {
  formatRoutineStatusMeta,
  formatRoutineTimestamp,
  formatRoutineTriggerSummary,
  resolveRoutineTarget,
} from '../utils/routineFormat.js';
import RoutineRotateDialog from './RoutineRotateDialog.vue';

export interface RoutineUiFeedback {
  readonly error: string | null;
  readonly busyIds: Readonly<Record<string, boolean>>;
  readonly runFeedbackById: Readonly<Record<string, string | undefined>>;
  readonly writeGuardBusy?: boolean;
  readonly writeGuardError?: string | null;
}

const props = withDefaults(
  defineProps<{
    open: boolean;
    routines: readonly RoutineDto[];
    bots?: readonly BotDto[];
    groups?: readonly GroupDto[];
    routineWriteGuardEnabled?: boolean;
    writeGuardBusy?: boolean;
    writeGuardError?: string | null;
    error?: string | null;
    busyIds?: Readonly<Record<string, boolean>>;
    runFeedbackById?: Readonly<Record<string, string | undefined>>;
    rotatedWebhook?: RotatedRoutineWebhookSecret | null;
    modelTierStatuses?: ModelTierStatuses | null;
  }>(),
  {
    bots: () => [],
    groups: () => [],
    routineWriteGuardEnabled: true,
    writeGuardBusy: false,
    writeGuardError: null,
    error: null,
    busyIds: () => ({}),
    runFeedbackById: () => ({}),
    rotatedWebhook: null,
    modelTierStatuses: null,
  },
);

const emit = defineEmits<{
  close: [];
  toggleRoutineWriteGuard: [enabled: boolean];
  toggleRoutine: [routineId: string, enabled: boolean];
  runRoutineNow: [routineId: string];
  rotateRoutineWebhook: [routineId: string];
  dismissRotatedWebhook: [];
  deleteRoutine: [routineId: string];
  jumpToTarget: [sessionId: string];
}>();

const drawerRef = ref<HTMLElement | null>(null);
const confirmingDeleteId = ref<string | null>(null);

const isDrawerOpen = computed(() => props.open);
const isTrapActive = computed(
  () => props.open && props.rotatedWebhook === null,
);

useDialogFocusTrap({
  containerRef: drawerRef,
  isOpen: isTrapActive,
  onClose: () => emit('close'),
});

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) {
      confirmingDeleteId.value = null;
    }
  },
);

watch(
  () => props.routines,
  (list) => {
    if (
      confirmingDeleteId.value &&
      !list.some((r) => r.id === confirmingDeleteId.value)
    ) {
      confirmingDeleteId.value = null;
    }
  },
);

function nextRunLabel(routine: RoutineDto): string {
  if (routine.trigger.kind === 'webhook') {
    return '按 Webhook 触发';
  }
  if (!routine.enabled) {
    return '已暂停';
  }
  return formatRoutineTimestamp(routine.nextRunAt, routine.trigger.timezone);
}

function confirmDelete(routineId: string): void {
  confirmingDeleteId.value = null;
  emit('deleteRoutine', routineId);
}

function routineTierWarningText(routine: RoutineDto): string {
  if (!routine.modelTier) return '';
  return formatModelTierWarningSummary(
    resolveModelTierWarnings(routine.modelTier, props.modelTierStatuses),
  );
}
</script>

<template>
  <Transition name="bots-backdrop">
    <div
      v-if="isDrawerOpen"
      data-testid="routines-drawer-backdrop"
      class="fixed inset-0 z-40 bg-black/35 backdrop-blur-xs lg:hidden"
      @click="emit('close')"
    />
  </Transition>

  <Transition name="bots-drawer-right">
    <aside
      v-if="isDrawerOpen"
      ref="drawerRef"
      role="dialog"
      aria-modal="true"
      aria-label="例程总览"
      tabindex="-1"
      data-testid="routines-drawer"
      class="fixed inset-y-2.5 right-2.5 z-50 w-[380px] max-w-[calc(100vw-1.25rem)] liquid-glass-strong rounded-sheet overflow-hidden flex flex-col text-ink lg:static lg:z-20 lg:my-3.5 lg:mr-3.5 lg:w-[380px] lg:shrink-0 lg:liquid-glass pt-[env(safe-area-inset-top)] lg:pt-0 focus:outline-none"
    >
      <!-- Header -->
      <div
        class="flex items-center justify-between px-4 h-14 border-b border-hairline shrink-0"
      >
        <div class="flex items-center gap-2 min-w-0">
          <span class="text-xs font-semibold tracking-wide text-ink-muted">
            例程总览
          </span>
          <span
            v-if="props.routines.length > 0"
            data-testid="routines-drawer-count"
            class="rounded-pill bg-ink/[0.05] px-2 py-0.5 text-[10px] font-medium text-ink-secondary tabular-nums"
          >
            {{ props.routines.length }}
          </span>
        </div>
        <button
          type="button"
          data-testid="close-routines-drawer-btn"
          aria-label="关闭例程总览"
          class="w-11 h-11 md:w-8 md:h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
          @click="emit('close')"
        >
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>

      <!-- Content -->
      <div class="flex-1 overflow-y-auto px-4 py-4 space-y-3 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        <p class="text-xs text-ink-secondary leading-relaxed">
          通过与任意 Bot 自然语言对话创建或调整例程；此处提供全局总览与快捷控制。
        </p>

        <section
          data-testid="routine-write-guard-card"
          class="rounded-item border border-hairline bg-code p-3.5 space-y-2"
        >
          <div class="flex items-start justify-between gap-3">
            <div class="min-w-0 space-y-0.5">
              <div class="text-xs font-semibold text-ink">后台例程写入保护</div>
              <p class="text-[11px] text-ink-secondary leading-relaxed">
                默认开启：后台例程修改用户记忆或 Bot 人设指令前，需先经你审批确认。
              </p>
            </div>
            <button
              type="button"
              role="switch"
              :aria-checked="props.routineWriteGuardEnabled"
              aria-label="切换后台例程写入保护"
              :disabled="props.writeGuardBusy"
              data-testid="routine-write-guard-toggle"
              class="relative inline-flex h-6 w-10 shrink-0 cursor-pointer rounded-pill border-2 border-transparent transition-colors duration-200 ease-liquid disabled:opacity-50 disabled:cursor-not-allowed"
              :class="props.routineWriteGuardEnabled ? 'bg-ok' : 'bg-ink/20'"
              @click="emit('toggleRoutineWriteGuard', !props.routineWriteGuardEnabled)"
            >
              <span
                class="pointer-events-none inline-block h-5 w-5 transform rounded-pill bg-white shadow-xs transition-transform duration-200 ease-out-expo"
                :class="props.routineWriteGuardEnabled ? 'translate-x-4' : 'translate-x-0'"
              />
            </button>
          </div>
          <p
            v-if="props.writeGuardError"
            data-testid="routine-write-guard-error"
            role="alert"
            aria-live="assertive"
            class="rounded-control bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger-foreground ring-1 ring-inset ring-danger/25"
          >
            {{ props.writeGuardError }}
          </p>
        </section>

        <div
          v-if="props.error"
          data-testid="routines-drawer-error"
          role="alert"
          aria-live="assertive"
          class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
        >
          {{ props.error }}
        </div>

        <div
          v-if="props.routines.length === 0"
          data-testid="routines-drawer-empty"
          class="rounded-item border border-hairline bg-code p-4 text-xs text-ink-muted italic leading-relaxed text-center"
        >
          暂无例程。试试告诉任意 Bot：“每天早上 9 点帮我汇总一次待办”或“帮我创建一个 Webhook 例程”。
        </div>

        <div v-else class="space-y-2.5">
          <article
            v-for="routine in props.routines"
            :key="routine.id"
            :data-testid="`routine-card-${routine.id}`"
            class="rounded-item border border-hairline bg-code p-3.5 space-y-2.5"
          >
            <!-- Top Row: Name + Enable Switch -->
            <div class="flex items-start justify-between gap-2.5">
              <div class="min-w-0 space-y-1">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <h4 class="text-xs font-semibold text-ink break-words">
                    {{ routine.name }}
                  </h4>
                  <span
                    :data-testid="`routine-status-${routine.id}`"
                    class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium shrink-0"
                    :class="formatRoutineStatusMeta(routine.lastRunStatus).badgeClass"
                  >
                    {{ formatRoutineStatusMeta(routine.lastRunStatus).label }}
                  </span>
                  <span
                    v-if="routine.modelTier"
                    :data-testid="`routine-model-tier-${routine.id}`"
                    :title="routineTierWarningText(routine) || undefined"
                    class="rounded-pill border px-1.5 py-0.5 text-[10px] font-medium shrink-0"
                    :class="
                      routineTierWarningText(routine)
                        ? 'border-warn/30 bg-warn-soft text-warn-foreground'
                        : 'border-hairline bg-ink/[0.03] text-ink-secondary'
                    "
                  >
                    {{ MODEL_TIER_LABELS[routine.modelTier] }}
                  </span>
                  <span
                    v-for="pill in formatRunBudgetPills(routine)"
                    :key="pill.key"
                    :data-testid="`routine-${pill.key}-${routine.id}`"
                    class="rounded-pill border border-hairline bg-ink/[0.03] px-1.5 py-0.5 text-[10px] font-medium text-ink-secondary shrink-0"
                  >
                    {{ pill.label }}
                  </span>
                </div>
                <button
                  type="button"
                  :data-testid="`routine-jump-${routine.id}`"
                  :disabled="!resolveRoutineTarget(routine, props.bots, props.groups).exists"
                  class="inline-flex items-center gap-1 rounded-pill bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent hover:opacity-85 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
                  @click="emit('jumpToTarget', routine.target.id)"
                >
                  <span>{{ resolveRoutineTarget(routine, props.bots, props.groups).kindLabel }}</span>
                  <span>·</span>
                  <span class="truncate max-w-[180px]">
                    {{ resolveRoutineTarget(routine, props.bots, props.groups).name }}
                  </span>
                  <span aria-hidden="true">↗</span>
                </button>
              </div>

              <button
                type="button"
                role="switch"
                :aria-checked="routine.enabled"
                :aria-label="routine.enabled ? `暂停例程 ${routine.name}` : `启用例程 ${routine.name}`"
                :disabled="Boolean(props.busyIds[routine.id])"
                :data-testid="`routine-toggle-${routine.id}`"
                class="relative inline-flex h-6 w-10 shrink-0 cursor-pointer rounded-pill border-2 border-transparent transition-colors duration-200 ease-liquid disabled:opacity-50 disabled:cursor-not-allowed"
                :class="routine.enabled ? 'bg-ok' : 'bg-ink/20'"
                @click="emit('toggleRoutine', routine.id, !routine.enabled)"
              >
                <span
                  class="pointer-events-none inline-block h-5 w-5 transform rounded-pill bg-white shadow-xs transition-transform duration-200 ease-out-expo"
                  :class="routine.enabled ? 'translate-x-4' : 'translate-x-0'"
                />
              </button>
            </div>

            <!-- Trigger & Next Run Meta -->
            <div class="space-y-1 text-[11px] text-ink-secondary">
              <div
                :data-testid="`routine-trigger-${routine.id}`"
                class="font-mono break-all"
              >
                {{ formatRoutineTriggerSummary(routine) }}
              </div>
              <div class="flex items-center justify-between gap-2 text-ink-muted">
                <span>
                  下次运行：
                  <span
                    :data-testid="`routine-next-run-${routine.id}`"
                    class="text-ink-secondary font-mono"
                  >
                    {{ nextRunLabel(routine) }}
                  </span>
                </span>
                <span v-if="routine.lastRunAt" class="font-mono shrink-0">
                  上次：{{ formatRoutineTimestamp(routine.lastRunAt) }}
                </span>
              </div>
              <p
                v-if="routineTierWarningText(routine)"
                :data-testid="`routine-model-tier-warning-${routine.id}`"
                class="rounded-control border border-warn/30 bg-warn-soft px-2 py-1 text-[11px] text-warn-foreground leading-relaxed"
              >
                {{ routineTierWarningText(routine) }}
              </p>
              <p
                v-if="routine.lastError"
                class="text-[11px] text-danger-foreground bg-danger-soft rounded-control px-2 py-1 break-words"
              >
                {{ routine.lastError }}
              </p>
            </div>

            <!-- Actions Bar -->
            <div class="pt-2 border-t border-hairline flex flex-wrap items-center justify-between gap-1.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  :disabled="Boolean(props.busyIds[routine.id])"
                  :data-testid="`routine-run-now-${routine.id}`"
                  class="min-h-[32px] md:min-h-0 rounded-pill border border-hairline bg-ink/[0.04] px-2.5 py-1 text-[11px] font-medium text-ink hover:bg-[var(--glass-item-hover)] transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
                  @click="emit('runRoutineNow', routine.id)"
                >
                  {{ props.runFeedbackById[routine.id] || '立即运行' }}
                </button>
                <button
                  v-if="routine.trigger.kind === 'webhook'"
                  type="button"
                  :disabled="Boolean(props.busyIds[routine.id])"
                  :data-testid="`routine-rotate-${routine.id}`"
                  class="min-h-[32px] md:min-h-0 rounded-pill border border-hairline bg-ink/[0.04] px-2.5 py-1 text-[11px] font-medium text-ink-secondary hover:text-ink hover:bg-[var(--glass-item-hover)] transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
                  @click="emit('rotateRoutineWebhook', routine.id)"
                >
                  轮换密钥
                </button>
              </div>

              <div
                v-if="confirmingDeleteId === routine.id"
                class="flex items-center gap-1"
              >
                <button
                  type="button"
                  :disabled="Boolean(props.busyIds[routine.id])"
                  :data-testid="`routine-delete-confirm-${routine.id}`"
                  class="min-h-[32px] md:min-h-0 rounded-pill bg-danger-soft px-2.5 py-1 text-[11px] font-medium text-danger-foreground hover:opacity-90 transition-opacity disabled:opacity-45"
                  @click="confirmDelete(routine.id)"
                >
                  确认删除
                </button>
                <button
                  type="button"
                  :data-testid="`routine-delete-cancel-${routine.id}`"
                  class="min-h-[32px] md:min-h-0 rounded-pill px-2 py-1 text-[11px] text-ink-muted hover:text-ink transition-colors"
                  @click="confirmingDeleteId = null"
                >
                  取消
                </button>
              </div>
              <button
                v-else
                type="button"
                :disabled="Boolean(props.busyIds[routine.id])"
                :data-testid="`routine-delete-${routine.id}`"
                class="min-h-[32px] md:min-h-0 rounded-pill px-2.5 py-1 text-[11px] text-ink-muted hover:bg-danger-soft hover:text-danger-foreground transition-colors disabled:opacity-45"
                @click="confirmingDeleteId = routine.id"
              >
                删除
              </button>
            </div>
          </article>
        </div>
      </div>
    </aside>
  </Transition>

  <RoutineRotateDialog
    :secret="props.rotatedWebhook"
    @dismiss="emit('dismissRotatedWebhook')"
  />
</template>
