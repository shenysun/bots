<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { detectClientTimezone } from '@bots/client-core';
import {
  DIGEST_DELIVERY_TIME_REGEX,
  type DigestSettingsDto,
  type DigestSettingsUpdateParams,
  type ExternalChannelDto,
} from '@bots/protocol';
import { resolveDigestFormTimezone } from '../composables/useDigestActions.js';
import {
  DIGEST_WINDOW_PRESETS,
  listEligibleDigestDmBindings,
  resolveSavedDigestBindingStatus,
} from '../utils/digestFormat.js';
import { formatRoutineTimestamp } from '../utils/routineFormat.js';

const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Singapore',
  'UTC',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
] as const;

const props = withDefaults(
  defineProps<{
    settings: DigestSettingsDto | null;
    channels?: readonly ExternalChannelDto[];
    windowHours?: number;
    defaultTimezone?: string;
    saving?: boolean;
    saveError?: string | null;
    saveFeedback?: string | null;
    sendingNow?: boolean;
    sendError?: string | null;
    sendFeedback?: string | null;
    defaultExpanded?: boolean;
  }>(),
  {
    channels: () => [],
    windowHours: 24,
    defaultTimezone: undefined,
    saving: false,
    saveError: null,
    saveFeedback: null,
    sendingNow: false,
    sendError: null,
    sendFeedback: null,
    defaultExpanded: false,
  },
);

const emit = defineEmits<{
  save: [payload: DigestSettingsUpdateParams];
  sendNow: [windowHours: number];
}>();

const isExpanded = ref(props.defaultExpanded);
const draftEnabled = ref(false);
const draftTime = ref('08:00');
const draftTimezone = ref('');
const draftLookbackHours = ref<number>(24);
const draftSkipIfEmpty = ref(true);
const draftBindingId = ref<string>('');
const validationError = ref<string | null>(null);
const explicitSavedTimezone = ref<string | null>(null);

const eligibleBindings = computed(() =>
  listEligibleDigestDmBindings(props.channels),
);

const savedBindingStatus = computed(() =>
  resolveSavedDigestBindingStatus(
    props.channels,
    props.settings?.channelBindingId ?? null,
  ),
);

const schedulerDisabled = computed(
  () => props.settings?.schedulerEnabled === false,
);

const isEnableSwitchDisabled = computed(
  () => props.saving || (schedulerDisabled.value && !draftEnabled.value),
);

const canSendNow = computed(
  () => savedBindingStatus.value.kind === 'eligible',
);

const lookbackOptions = computed(() => {
  const presetHours = DIGEST_WINDOW_PRESETS.map((p) => p.hours);
  if (
    !presetHours.includes(draftLookbackHours.value as 12 | 24 | 72) &&
    draftLookbackHours.value >= 1 &&
    draftLookbackHours.value <= 72
  ) {
    return [
      ...DIGEST_WINDOW_PRESETS,
      {
        hours: draftLookbackHours.value,
        shortLabel: `${draftLookbackHours.value}h`,
        label: `近 ${draftLookbackHours.value} 小时`,
      },
    ];
  }
  return DIGEST_WINDOW_PRESETS;
});

const headerSummaryText = computed(() => {
  if (schedulerDisabled.value) return '调度未启用';
  if (props.settings?.enabled) {
    return `每日 ${props.settings.deliveryTimeLocal}`;
  }
  return '未开启';
});

const effectiveSaveError = computed(
  () => validationError.value ?? props.saveError,
);

function hydrateDraft(settings: DigestSettingsDto | null): void {
  validationError.value = null;
  const detected = props.defaultTimezone ?? detectClientTimezone() ?? null;
  draftEnabled.value = settings?.enabled ?? false;
  draftTime.value = settings?.deliveryTimeLocal ?? '08:00';
  draftTimezone.value =
    explicitSavedTimezone.value && settings?.timezone === explicitSavedTimezone.value
      ? explicitSavedTimezone.value
      : resolveDigestFormTimezone(settings, detected);
  draftLookbackHours.value = settings?.lookbackHours ?? 24;
  draftSkipIfEmpty.value = settings?.skipIfEmpty ?? true;
  draftBindingId.value = settings?.channelBindingId ?? '';
}

watch(
  () => props.settings,
  (next) => hydrateDraft(next),
  { immediate: true },
);

function handleToggleEnabled(): void {
  if (isEnableSwitchDisabled.value) return;
  validationError.value = null;
  draftEnabled.value = !draftEnabled.value;
}

function handleToggleSkipIfEmpty(): void {
  if (props.saving) return;
  draftSkipIfEmpty.value = !draftSkipIfEmpty.value;
}

function handleSave(): void {
  if (props.saving) return;
  validationError.value = null;

  const trimmedTime = draftTime.value.trim();
  if (!DIGEST_DELIVERY_TIME_REGEX.test(trimmedTime)) {
    validationError.value = '发送时间格式无效，请使用 24 小时制 HH:MM';
    return;
  }

  const trimmedTz = draftTimezone.value.trim();
  if (!trimmedTz) {
    validationError.value = '请填写有效的 IANA 时区（例如 Asia/Shanghai）';
    return;
  }

  const normalizedBindingId = draftBindingId.value.trim() || null;
  const isBindingEligible =
    normalizedBindingId !== null &&
    eligibleBindings.value.some((opt) => opt.bindingId === normalizedBindingId);

  if (draftEnabled.value && !isBindingEligible) {
    validationError.value =
      savedBindingStatus.value.kind === 'channel_disabled' &&
      normalizedBindingId === savedBindingStatus.value.option.bindingId
        ? '当前私聊绑定的渠道已停用，请先重新启用或选择其他私聊渠道'
        : savedBindingStatus.value.kind === 'binding_inbound_only' &&
            normalizedBindingId === savedBindingStatus.value.option.bindingId
          ? '当前私聊绑定为只读入站，请先切换为双向私聊绑定或选择其他私聊渠道'
          : '开启定时推送前请选择一个已启用的私聊渠道绑定';
    return;
  }

  const isUnchangedDisabledBinding =
    (savedBindingStatus.value.kind === 'channel_disabled' ||
      savedBindingStatus.value.kind === 'binding_inbound_only') &&
    normalizedBindingId === savedBindingStatus.value.option.bindingId;

  explicitSavedTimezone.value = trimmedTz;
  emit('save', {
    enabled: schedulerDisabled.value ? false : draftEnabled.value,
    deliveryTimeLocal: trimmedTime,
    timezone: trimmedTz,
    lookbackHours: draftLookbackHours.value,
    skipIfEmpty: draftSkipIfEmpty.value,
    ...(isUnchangedDisabledBinding
      ? {}
      : { channelBindingId: normalizedBindingId }),
  });
}

function handleSendNow(): void {
  if (props.sendingNow || !canSendNow.value) return;
  emit('sendNow', props.windowHours);
}
</script>

<template>
  <section
    data-testid="digest-settings-panel"
    class="rounded-item border border-hairline bg-code overflow-hidden"
  >
    <!-- Collapsible Header -->
    <button
      type="button"
      data-testid="digest-settings-toggle"
      :aria-expanded="isExpanded ? 'true' : 'false'"
      class="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left hover:bg-[var(--glass-item-hover)] transition-colors"
      @click="isExpanded = !isExpanded"
    >
      <div class="flex items-center gap-2 min-w-0">
        <span class="text-xs font-semibold text-ink">每日私聊推送</span>
        <span
          class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium shrink-0"
          :class="
            props.settings?.enabled && !schedulerDisabled
              ? 'bg-ok-soft text-ok-foreground'
              : 'bg-ink/[0.06] text-ink-secondary'
          "
        >
          {{ headerSummaryText }}
        </span>
        <span
          v-if="props.settings?.lastError"
          class="w-1.5 h-1.5 rounded-pill bg-danger shrink-0"
          title="最近一次发送失败"
        />
      </div>
      <svg
        class="w-3.5 h-3.5 text-ink-muted transition-transform duration-150 shrink-0"
        :class="isExpanded ? 'rotate-180' : ''"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
      >
        <path stroke-linecap="round" stroke-linejoin="round" d="M6 9l6 6 6-6" />
      </svg>
    </button>

    <!-- Collapsible Body -->
    <div
      v-if="isExpanded"
      data-testid="digest-settings-body"
      class="border-t border-hairline px-3 py-3 space-y-3"
    >
      <!-- Server-disabled Scheduler Notice -->
      <div
        v-if="schedulerDisabled"
        data-testid="digest-scheduler-disabled-notice"
        role="status"
        class="rounded-control border border-warn/30 bg-warn-soft px-2.5 py-2 text-[11px] text-warn-foreground leading-relaxed"
      >
        服务端未启用外部渠道调度（CHANNELS_ENABLED=false），定时每日推送已停用。
      </div>

      <!-- Last Delivery Error Banner -->
      <div
        v-if="props.settings?.lastError"
        data-testid="digest-last-error"
        role="alert"
        class="rounded-control bg-danger-soft px-2.5 py-2 text-[11px] text-danger-foreground ring-1 ring-inset ring-danger/25 break-words"
      >
        上次发送失败：{{ props.settings.lastError }}
      </div>

      <!-- Daily Delivery Switch -->
      <div class="flex items-center justify-between gap-3">
        <div class="min-w-0">
          <div class="text-xs font-medium text-ink">开启每日定时推送</div>
          <div class="text-[10.5px] text-ink-muted">
            按设定时间将摘要发送到绑定的私聊渠道
          </div>
        </div>
        <button
          type="button"
          role="switch"
          data-testid="digest-enabled-switch"
          aria-label="开启每日定时推送"
          :aria-checked="draftEnabled"
          :disabled="isEnableSwitchDisabled"
          class="relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-pill border-2 border-transparent transition-colors duration-200 ease-liquid disabled:opacity-45 disabled:cursor-not-allowed"
          :class="draftEnabled ? 'bg-ok' : 'bg-ink/20'"
          @click="handleToggleEnabled"
        >
          <span
            class="pointer-events-none inline-block h-4 w-4 transform rounded-pill bg-white shadow-xs transition-transform duration-200 ease-out-expo"
            :class="draftEnabled ? 'translate-x-4' : 'translate-x-0'"
          />
        </button>
      </div>

      <!-- Delivery Time + Lookback Window -->
      <div class="grid grid-cols-2 gap-2">
        <label class="space-y-1 block">
          <span class="text-[11px] font-medium text-ink-secondary">发送时间 (HH:MM)</span>
          <input
            v-model="draftTime"
            type="time"
            data-testid="digest-time-input"
            :disabled="props.saving"
            class="w-full rounded-control border border-hairline bg-canvas px-2 py-1.5 text-xs text-ink font-mono focus:outline-none focus:ring-1 focus:ring-accent disabled:opacity-50"
          />
        </label>

        <label class="space-y-1 block">
          <span class="text-[11px] font-medium text-ink-secondary">统计窗口</span>
          <select
            v-model.number="draftLookbackHours"
            data-testid="digest-lookback-select"
            :disabled="props.saving"
            class="w-full rounded-control border border-hairline bg-canvas px-2 py-1.5 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-accent disabled:opacity-50"
          >
            <option
              v-for="opt in lookbackOptions"
              :key="opt.hours"
              :value="opt.hours"
            >
              {{ opt.label }}
            </option>
          </select>
        </label>
      </div>

      <!-- IANA Timezone Input -->
      <label class="space-y-1 block">
        <span class="text-[11px] font-medium text-ink-secondary">时区 (IANA)</span>
        <input
          v-model="draftTimezone"
          type="text"
          list="digest-timezone-suggestions"
          data-testid="digest-timezone-input"
          placeholder="例如 Asia/Shanghai"
          :disabled="props.saving"
          class="w-full rounded-control border border-hairline bg-canvas px-2.5 py-1.5 text-xs text-ink font-mono focus:outline-none focus:ring-1 focus:ring-accent disabled:opacity-50"
        />
        <datalist id="digest-timezone-suggestions">
          <option v-for="tz in COMMON_TIMEZONES" :key="tz" :value="tz" />
        </datalist>
      </label>

      <!-- DM-only External Channel Binding Dropdown -->
      <div class="space-y-1">
        <label class="space-y-1 block">
          <span class="text-[11px] font-medium text-ink-secondary">接收私聊渠道（仅 DM）</span>
          <select
            v-model="draftBindingId"
            data-testid="digest-binding-select"
            :disabled="props.saving"
            class="w-full rounded-control border border-hairline bg-canvas px-2 py-1.5 text-xs text-ink focus:outline-none focus:ring-1 focus:ring-accent disabled:opacity-50"
          >
            <option value="">未选择私聊渠道</option>
            <option
              v-if="
                (savedBindingStatus.kind === 'channel_disabled' ||
                  savedBindingStatus.kind === 'binding_inbound_only') &&
                draftBindingId === savedBindingStatus.option.bindingId
              "
              :value="savedBindingStatus.option.bindingId"
              disabled
            >
              {{ savedBindingStatus.option.label
              }}{{
                savedBindingStatus.kind === 'binding_inbound_only'
                  ? '（只读入站）'
                  : '（渠道已停用）'
              }}
            </option>
            <option
              v-for="opt in eligibleBindings"
              :key="opt.bindingId"
              :value="opt.bindingId"
            >
              {{ opt.label }}
            </option>
          </select>
        </label>

        <p
          v-if="savedBindingStatus.kind === 'channel_disabled'"
          data-testid="digest-binding-disabled-hint"
          class="text-[10.5px] text-warn-foreground leading-relaxed"
        >
          已保存的私聊绑定（{{ savedBindingStatus.option.label }}）所属渠道已停用，请重新启用渠道或切换其他私聊绑定。
        </p>

        <p
          v-if="savedBindingStatus.kind === 'binding_inbound_only'"
          data-testid="digest-binding-inbound-only-hint"
          class="text-[10.5px] text-warn-foreground leading-relaxed"
        >
          已保存的私聊绑定（{{ savedBindingStatus.option.label }}）为只读入站，无法接收推送，请切换为双向私聊绑定后再开启定时推送。
        </p>

        <p
          v-if="eligibleBindings.length === 0"
          data-testid="digest-no-dm-hint"
          class="text-[10.5px] text-ink-muted leading-relaxed"
        >
          暂无可用的外部私聊（DM）绑定。请先在账户设置中配置并配对私聊渠道（群聊不可用于推送摘要）。
        </p>
      </div>

      <!-- Skip If Empty Toggle -->
      <div class="flex items-center justify-between gap-3">
        <div class="min-w-0">
          <div class="text-xs font-medium text-ink">静默期跳过发送</div>
          <div class="text-[10.5px] text-ink-muted">
            窗口内无例程运行且无待审批项时不发送
          </div>
        </div>
        <button
          type="button"
          role="switch"
          data-testid="digest-skip-empty-switch"
          aria-label="静默期跳过发送"
          :aria-checked="draftSkipIfEmpty"
          :disabled="props.saving"
          class="relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-pill border-2 border-transparent transition-colors duration-200 ease-liquid disabled:opacity-45 disabled:cursor-not-allowed"
          :class="draftSkipIfEmpty ? 'bg-ok' : 'bg-ink/20'"
          @click="handleToggleSkipIfEmpty"
        >
          <span
            class="pointer-events-none inline-block h-4 w-4 transform rounded-pill bg-white shadow-xs transition-transform duration-200 ease-out-expo"
            :class="draftSkipIfEmpty ? 'translate-x-4' : 'translate-x-0'"
          />
        </button>
      </div>

      <!-- Delivery Status Timestamps -->
      <div
        v-if="props.settings?.lastDeliveredAt || (props.settings?.enabled && props.settings?.nextDeliveryAt)"
        class="space-y-0.5 text-[10.5px] text-ink-muted font-mono pt-1 border-t border-hairline"
      >
        <div v-if="props.settings?.lastDeliveredAt" data-testid="digest-last-delivered">
          上次发送：{{ formatRoutineTimestamp(props.settings.lastDeliveredAt, props.settings.timezone) }}
        </div>
        <div
          v-if="props.settings?.enabled && props.settings?.nextDeliveryAt"
          data-testid="digest-next-delivery"
        >
          下次计划：{{ formatRoutineTimestamp(props.settings.nextDeliveryAt, props.settings.timezone) }}
        </div>
      </div>

      <!-- Action Feedback & Errors -->
      <div
        v-if="effectiveSaveError"
        data-testid="digest-settings-error"
        role="alert"
        class="rounded-control bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger-foreground"
      >
        {{ effectiveSaveError }}
      </div>
      <div
        v-if="props.saveFeedback"
        data-testid="digest-settings-feedback"
        role="status"
        class="rounded-control bg-ok-soft px-2.5 py-1.5 text-[11px] text-ok-foreground"
      >
        {{ props.saveFeedback }}
      </div>
      <div
        v-if="props.sendError"
        data-testid="digest-send-error"
        role="alert"
        class="rounded-control bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger-foreground"
      >
        {{ props.sendError }}
      </div>
      <div
        v-if="props.sendFeedback"
        data-testid="digest-send-feedback"
        role="status"
        class="rounded-control bg-ok-soft px-2.5 py-1.5 text-[11px] text-ok-foreground"
      >
        {{ props.sendFeedback }}
      </div>

      <!-- Footer Action Buttons -->
      <div class="flex items-center justify-between gap-2 pt-1">
        <button
          type="button"
          data-testid="digest-save-btn"
          :disabled="props.saving"
          class="rounded-pill bg-accent px-3 py-1.5 text-[11px] font-medium text-accent-foreground hover:opacity-90 disabled:opacity-45 transition-opacity"
          @click="handleSave"
        >
          {{ props.saving ? '保存中…' : '保存设置' }}
        </button>

        <button
          type="button"
          data-testid="digest-send-now-btn"
          :disabled="props.sendingNow || !canSendNow"
          class="rounded-pill border border-hairline bg-ink/[0.04] px-3 py-1.5 text-[11px] font-medium text-ink hover:bg-[var(--glass-item-hover)] transition-colors disabled:opacity-45 disabled:cursor-not-allowed"
          @click="handleSendNow"
        >
          {{ props.sendingNow ? '发送中…' : '立即发送' }}
        </button>
      </div>
    </div>
  </section>
</template>
