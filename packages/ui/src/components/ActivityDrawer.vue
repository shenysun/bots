<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import {
  isSessionExemptibleApprovalCategory,
  type ActivityItem,
  type AttentionItem,
  type BotDto,
  type ConnectorsSetupRequestedPayload,
  type ExecutionApprovalDecision,
  type GroupDto,
  type PushCapability,
  type RoutineDigestDto,
} from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import ActivityDigestView from './ActivityDigestView.vue';
import {
  APPROVAL_CATEGORY_LABELS,
  detectBrowserPushSupport,
  formatActivityDuration,
  formatActivityStatusMeta,
  formatActivityTriggerKind,
  formatApprovalActionLabels,
  formatRemainingExpiry,
  resolveSessionLabel,
  truncateActivityText,
} from '../utils/activityFormat.js';
import { formatRoutineTimestamp } from '../utils/routineFormat.js';

const props = withDefaults(
  defineProps<{
    open: boolean;
    attentionItems: readonly AttentionItem[];
    activityItems: readonly ActivityItem[];
    routineDigest?: RoutineDigestDto | null;
    digestWindowHours?: number;
    digestLoading?: boolean;
    digestError?: string | null;
    pendingConnectorSetup?: ConnectorsSetupRequestedPayload | null;
    pushCapability: PushCapability;
    pushSupported?: boolean;
    pushBusy?: boolean;
    pushError?: string | null;
    bots?: readonly BotDto[];
    groups?: readonly GroupDto[];
    pendingApprovalIds?: Readonly<Record<string, boolean>>;
    approvalErrors?: Readonly<Record<string, string | undefined>>;
    routineBusyIds?: Readonly<Record<string, boolean>>;
    routineRunFeedbackById?: Readonly<Record<string, string | undefined>>;
    routineError?: string | null;
    nowMs?: number;
  }>(),
  {
    routineDigest: null,
    digestWindowHours: 24,
    digestLoading: false,
    digestError: null,
    pendingConnectorSetup: null,
    pushSupported: undefined,
    pushBusy: false,
    pushError: null,
    bots: () => [],
    groups: () => [],
    pendingApprovalIds: () => ({}),
    approvalErrors: () => ({}),
    routineBusyIds: () => ({}),
    routineRunFeedbackById: () => ({}),
    routineError: null,
    nowMs: undefined,
  },
);

const emit = defineEmits<{
  close: [];
  resolveApproval: [
    payload: {
      sessionId: string;
      runId: string;
      approvalId: string;
      decision: ExecutionApprovalDecision;
    },
  ];
  jumpToSession: [sessionId: string];
  runRoutineNow: [routineId: string];
  refreshDigest: [windowHours: number];
  togglePush: [enabled: boolean];
}>();

type ActivityDrawerTab = 'feed' | 'digest';

const drawerRef = ref<HTMLElement | null>(null);
const activeTab = ref<ActivityDrawerTab>('feed');
const selectedDigestWindow = ref<number>(props.digestWindowHours);
const liveNowMs = ref<number>(props.nowMs ?? Date.now());
let expiryTimer: ReturnType<typeof setInterval> | null = null;

const effectiveNowMs = computed(() => props.nowMs ?? liveNowMs.value);
const isPushSupported = computed(
  () => props.pushSupported ?? detectBrowserPushSupport(),
);
const canTogglePush = computed(
  () =>
    props.pushCapability.configured &&
    isPushSupported.value &&
    !props.pushBusy,
);
const isPushSubscribed = computed(() => Boolean(props.pushCapability.subscribed));
const pushStatusHint = computed(() => {
  if (!props.pushCapability.configured) return '服务端未配置 VAPID 推送';
  if (!isPushSupported.value) return '当前浏览器不支持 Web Push';
  return isPushSubscribed.value ? '已开启审批与失败通知' : '接收后台审批与例程失败通知';
});

const connectorSetupSessionId = computed(() => {
  const setup = props.pendingConnectorSetup;
  if (!setup) return null;
  return setup.sessionId ?? setup.botId;
});

useDialogFocusTrap({
  containerRef: drawerRef,
  isOpen: computed(() => props.open),
  onClose: () => emit('close'),
});

function stopExpiryTimer(): void {
  if (expiryTimer !== null) {
    clearInterval(expiryTimer);
    expiryTimer = null;
  }
}

watch(
  () => [props.open, props.attentionItems.length, props.nowMs] as const,
  ([isOpen, count, fixedNow]) => {
    stopExpiryTimer();
    if (isOpen && count > 0 && fixedNow === undefined) {
      liveNowMs.value = Date.now();
      expiryTimer = setInterval(() => {
        liveNowMs.value = Date.now();
      }, 1000);
    }
  },
  { immediate: true },
);

onBeforeUnmount(stopExpiryTimer);

function submitApproval(
  item: AttentionItem,
  decision: ExecutionApprovalDecision,
): void {
  if (props.pendingApprovalIds[item.approvalId]) return;
  emit('resolveApproval', {
    sessionId: item.sessionId,
    runId: item.runId,
    approvalId: item.approvalId,
    decision,
  });
}

function handleTogglePush(): void {
  if (!canTogglePush.value) return;
  emit('togglePush', !isPushSubscribed.value);
}

function activityMessage(item: ActivityItem): string | null {
  return truncateActivityText(item.errorMessage ?? item.summary);
}

watch(
  () => props.digestWindowHours,
  (hours) => {
    selectedDigestWindow.value = hours;
  },
);

function selectTab(tab: ActivityDrawerTab): void {
  if (activeTab.value === tab) return;
  activeTab.value = tab;
  if (tab === 'digest') {
    emit('refreshDigest', selectedDigestWindow.value);
  }
}

function handleSelectDigestWindow(hours: number): void {
  selectedDigestWindow.value = hours;
  emit('refreshDigest', hours);
}
</script>

<template>
  <Transition name="bots-backdrop">
    <div
      v-if="props.open"
      data-testid="activity-drawer-backdrop"
      class="fixed inset-0 z-40 bg-black/35 backdrop-blur-xs lg:hidden"
      @click="emit('close')"
    />
  </Transition>

  <Transition name="bots-drawer-right">
    <aside
      v-if="props.open"
      ref="drawerRef"
      role="dialog"
      aria-modal="true"
      aria-label="动态与待处理"
      tabindex="-1"
      data-testid="activity-drawer"
      class="fixed inset-y-2.5 right-2.5 z-50 w-[380px] max-w-[calc(100vw-1.25rem)] liquid-glass-strong rounded-sheet overflow-hidden flex flex-col text-ink lg:static lg:z-20 lg:my-3.5 lg:mr-3.5 lg:w-[380px] lg:shrink-0 lg:liquid-glass pt-[env(safe-area-inset-top)] lg:pt-0 focus:outline-none"
    >
      <!-- Header -->
      <div
        class="flex items-center justify-between px-4 h-14 border-b border-hairline shrink-0"
      >
        <div class="flex items-center gap-2 min-w-0">
          <span class="text-xs font-semibold tracking-wide text-ink-muted">
            动态与待处理
          </span>
          <span
            v-if="props.attentionItems.length > 0"
            data-testid="activity-drawer-attention-count"
            class="rounded-pill bg-warn-soft px-2 py-0.5 text-[10px] font-semibold text-warn-foreground tabular-nums"
          >
            {{ props.attentionItems.length }}
          </span>
        </div>
        <button
          type="button"
          data-testid="close-activity-drawer-btn"
          aria-label="关闭动态与待处理"
          class="w-11 h-11 md:w-8 md:h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
          @click="emit('close')"
        >
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>

      <!-- Content -->
      <div class="flex-1 overflow-y-auto px-4 py-4 space-y-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        <!-- Top Pinned Attention Inbox -->
        <section
          data-testid="attention-inbox-section"
          class="space-y-2.5"
        >
          <div class="flex items-center justify-between">
            <h3 class="text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
              待处理
            </h3>
            <span
              v-if="props.attentionItems.length > 0"
              class="text-[10px] text-warn-foreground font-medium tabular-nums"
            >
              {{ props.attentionItems.length }} 项待审批
            </span>
          </div>

          <div
            v-if="props.attentionItems.length === 0 && !props.pendingConnectorSetup"
            data-testid="attention-inbox-empty"
            class="rounded-item border border-hairline bg-code p-3.5 text-xs text-ink-muted italic text-center"
          >
            当前没有待审批操作
          </div>

          <article
            v-for="item in props.attentionItems"
            :key="item.approvalId"
            :data-testid="`attention-card-${item.approvalId}`"
            class="rounded-item border border-warn/30 bg-code p-3.5 space-y-2.5"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="w-1.5 h-1.5 rounded-pill bg-warn animate-pulse shrink-0" />
                <span class="rounded-pill bg-warn-soft px-1.5 py-0.5 text-[10px] font-semibold text-warn-foreground shrink-0">
                  {{ APPROVAL_CATEGORY_LABELS[item.category] }}
                </span>
                <span class="text-xs font-semibold text-ink truncate">
                  {{ item.machineLabel }}
                </span>
              </div>
              <span
                :data-testid="`attention-expiry-${item.approvalId}`"
                class="text-[10px] font-mono text-ink-muted shrink-0 tabular-nums"
              >
                {{ formatRemainingExpiry(item.expiresAt, effectiveNowMs) }}
              </span>
            </div>

            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] text-ink-secondary truncate">
                {{ resolveSessionLabel(item.sessionId, props.bots, props.groups).label }}
                · {{ item.toolName }}
              </span>
              <button
                type="button"
                :data-testid="`attention-jump-${item.approvalId}`"
                class="inline-flex items-center gap-1 rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent hover:opacity-85 transition-opacity shrink-0"
                @click="emit('jumpToSession', item.sessionId)"
              >
                跳转会话 ↗
              </button>
            </div>

            <p class="font-mono text-[11.5px] text-ink break-all">
              {{ item.summary }}
            </p>

            <div
              v-if="props.approvalErrors[item.approvalId]"
              role="alert"
              class="rounded-control bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger-foreground"
            >
              {{ props.approvalErrors[item.approvalId] }}
            </div>

            <div class="flex flex-wrap items-center gap-1.5 pt-0.5">
              <button
                type="button"
                :data-testid="`attention-allow-once-${item.approvalId}`"
                :disabled="Boolean(props.pendingApprovalIds[item.approvalId])"
                class="min-h-[32px] md:min-h-0 rounded-pill bg-accent px-2.5 py-1 text-[11px] font-medium text-accent-foreground hover:opacity-90 disabled:opacity-45 transition-opacity"
                @click="submitApproval(item, 'allow_once')"
              >
                {{ formatApprovalActionLabels(item.category).allowOnce }}
              </button>
              <button
                v-if="isSessionExemptibleApprovalCategory(item.category)"
                type="button"
                :data-testid="`attention-allow-session-${item.approvalId}`"
                :disabled="Boolean(props.pendingApprovalIds[item.approvalId])"
                class="min-h-[32px] md:min-h-0 rounded-pill bg-warn-soft px-2.5 py-1 text-[11px] font-medium text-warn-foreground hover:opacity-85 disabled:opacity-45 transition-opacity"
                @click="submitApproval(item, 'allow_for_session')"
              >
                本会话均允许
              </button>
              <button
                type="button"
                :data-testid="`attention-deny-${item.approvalId}`"
                :disabled="Boolean(props.pendingApprovalIds[item.approvalId])"
                class="min-h-[32px] md:min-h-0 rounded-pill border border-hairline bg-ink/[0.04] px-2.5 py-1 text-[11px] font-medium text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground disabled:opacity-45 transition-colors"
                @click="submitApproval(item, 'deny')"
              >
                {{ formatApprovalActionLabels(item.category).deny }}
              </button>
            </div>
          </article>

          <!-- Optional Read-Only Pending Connector Setup Card -->
          <article
            v-if="props.pendingConnectorSetup"
            data-testid="attention-connector-setup-card"
            class="rounded-item border border-hairline bg-code p-3 space-y-1.5"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent shrink-0">
                  待配置连接器
                </span>
                <span class="text-xs font-semibold text-ink truncate">
                  {{ props.pendingConnectorSetup.name || '外部 MCP' }}
                </span>
              </div>
              <button
                v-if="connectorSetupSessionId"
                type="button"
                data-testid="attention-connector-jump-btn"
                class="inline-flex items-center gap-1 rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent hover:opacity-85 transition-opacity shrink-0"
                @click="emit('jumpToSession', connectorSetupSessionId)"
              >
                前往配置 ↗
              </button>
            </div>
            <p v-if="props.pendingConnectorSetup.reason" class="text-[11px] text-ink-secondary leading-relaxed">
              {{ props.pendingConnectorSetup.reason }}
            </p>
          </article>
        </section>

        <!-- Segmented Tab Switcher (动态 | 摘要) -->
        <div
          role="tablist"
          aria-label="动态视图切换"
          data-testid="activity-drawer-tabs"
          class="grid grid-cols-2 rounded-pill border border-hairline bg-ink/[0.04] p-0.5"
        >
          <button
            type="button"
            role="tab"
            data-testid="activity-tab-feed"
            :aria-selected="activeTab === 'feed'"
            class="rounded-pill px-3 py-1.5 text-xs font-medium transition-colors duration-150"
            :class="
              activeTab === 'feed'
                ? 'bg-accent text-accent-foreground shadow-2xs'
                : 'text-ink-secondary hover:text-ink'
            "
            @click="selectTab('feed')"
          >
            动态
          </button>
          <button
            type="button"
            role="tab"
            data-testid="activity-tab-digest"
            :aria-selected="activeTab === 'digest'"
            class="rounded-pill px-3 py-1.5 text-xs font-medium transition-colors duration-150"
            :class="
              activeTab === 'digest'
                ? 'bg-accent text-accent-foreground shadow-2xs'
                : 'text-ink-secondary hover:text-ink'
            "
            @click="selectTab('digest')"
          >
            摘要
          </button>
        </div>

        <!-- Activity Feed -->
        <section
          v-if="activeTab === 'feed'"
          data-testid="activity-feed-section"
          class="space-y-2.5"
        >
          <h3 class="text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
            例程动态
          </h3>

          <div
            v-if="props.routineError"
            role="alert"
            class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
          >
            {{ props.routineError }}
          </div>

          <div
            v-if="props.activityItems.length === 0"
            data-testid="activity-feed-empty"
            class="rounded-item border border-hairline bg-code p-4 text-xs text-ink-muted italic text-center"
          >
            暂无例程运行记录
          </div>

          <div v-else class="space-y-2">
            <article
              v-for="item in props.activityItems"
              :key="item.id"
              :data-testid="`activity-card-${item.id}`"
              class="rounded-item border border-hairline bg-code p-3 space-y-2"
            >
              <div class="flex items-start justify-between gap-2">
                <div class="min-w-0 space-y-0.5">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <h4 class="text-xs font-semibold text-ink break-words">
                      {{ item.routineName }}
                    </h4>
                    <span
                      :data-testid="`activity-status-${item.id}`"
                      class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium shrink-0"
                      :class="formatActivityStatusMeta(item.status).badgeClass"
                    >
                      {{ formatActivityStatusMeta(item.status).label }}
                    </span>
                  </div>
                  <div class="flex items-center gap-2 text-[10.5px] text-ink-muted font-mono">
                    <span>{{ formatActivityTriggerKind(item.triggerKind) }}</span>
                    <span>{{ formatRoutineTimestamp(item.triggeredAt) }}</span>
                    <span v-if="formatActivityDuration(item.durationMs)" class="tabular-nums">
                      {{ formatActivityDuration(item.durationMs) }}
                    </span>
                  </div>
                </div>
              </div>

              <p
                v-if="activityMessage(item)"
                :data-testid="`activity-message-${item.id}`"
                class="text-[11px] rounded-control px-2 py-1 break-words"
                :class="
                  item.errorMessage
                    ? 'bg-danger-soft text-danger-foreground'
                    : 'bg-ink/[0.03] text-ink-secondary'
                "
              >
                {{ activityMessage(item) }}
              </p>

              <div class="flex flex-wrap items-center gap-1.5 pt-1 border-t border-hairline">
                <button
                  v-if="item.targetId"
                  type="button"
                  :data-testid="`activity-jump-${item.id}`"
                  :disabled="!resolveSessionLabel(item.targetId, props.bots, props.groups).exists"
                  class="inline-flex items-center gap-1 rounded-pill bg-accent-soft px-2 py-0.5 text-[10.5px] font-medium text-accent hover:opacity-85 transition-opacity disabled:opacity-45 disabled:cursor-not-allowed"
                  @click="emit('jumpToSession', item.targetId)"
                >
                  <span>{{ resolveSessionLabel(item.targetId, props.bots, props.groups).label }}</span>
                  <span aria-hidden="true">↗</span>
                </button>
                <button
                  type="button"
                  :data-testid="`activity-retry-${item.id}`"
                  :disabled="Boolean(props.routineBusyIds[item.routineId])"
                  class="min-h-[28px] md:min-h-0 rounded-pill border border-hairline bg-ink/[0.04] px-2.5 py-0.5 text-[10.5px] font-medium text-ink hover:bg-[var(--glass-item-hover)] transition-colors disabled:opacity-45"
                  @click="emit('runRoutineNow', item.routineId)"
                >
                  {{ props.routineRunFeedbackById[item.routineId] || '重试' }}
                </button>
              </div>
            </article>
          </div>
        </section>

        <!-- Routine Digest View -->
        <ActivityDigestView
          v-else
          :digest="props.routineDigest"
          :window-hours="selectedDigestWindow"
          :loading="props.digestLoading"
          :error="props.digestError"
          :attention-count="props.attentionItems.length"
          :bots="props.bots"
          :groups="props.groups"
          :routine-busy-ids="props.routineBusyIds"
          :routine-run-feedback-by-id="props.routineRunFeedbackById"
          :routine-error="props.routineError"
          @select-window="handleSelectDigestWindow"
          @refresh="emit('refreshDigest', selectedDigestWindow)"
          @jump-to-session="(sessionId) => emit('jumpToSession', sessionId)"
          @run-routine-now="(id) => emit('runRoutineNow', id)"
        >
          <template #settings>
            <slot name="digest-settings" />
          </template>
        </ActivityDigestView>
      </div>

      <!-- Footer: Web Push Toggle bound directly to pushCapability -->
      <div class="border-t border-hairline px-4 py-3 shrink-0 space-y-1.5">
        <div class="flex items-center justify-between gap-3">
          <div class="min-w-0">
            <div class="text-xs font-medium text-ink">浏览器推送通知</div>
            <div class="text-[10.5px] text-ink-muted truncate">
              {{ pushStatusHint }}
            </div>
          </div>
          <button
            type="button"
            role="switch"
            data-testid="push-toggle-btn"
            aria-label="切换浏览器推送通知"
            :aria-checked="isPushSubscribed"
            :disabled="!canTogglePush"
            class="relative inline-flex h-6 w-10 shrink-0 cursor-pointer rounded-pill border-2 border-transparent transition-colors duration-200 ease-liquid disabled:opacity-45 disabled:cursor-not-allowed"
            :class="isPushSubscribed ? 'bg-ok' : 'bg-ink/20'"
            @click="handleTogglePush"
          >
            <span
              class="pointer-events-none inline-block h-5 w-5 transform rounded-pill bg-white shadow-xs transition-transform duration-200 ease-out-expo"
              :class="isPushSubscribed ? 'translate-x-4' : 'translate-x-0'"
            />
          </button>
        </div>
        <p
          v-if="props.pushError"
          data-testid="push-toggle-error"
          role="alert"
          class="text-[10.5px] text-danger-foreground"
        >
          {{ props.pushError }}
        </p>
      </div>
    </aside>
  </Transition>
</template>
