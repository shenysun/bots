import { computed, onBeforeUnmount, ref } from 'vue';
import { detectClientTimezone, type BotsClient } from '@bots/client-core';
import {
  DIGEST_SETTINGS_DEFAULTS,
  type DigestSettingsDto,
  type DigestSettingsUpdateParams,
} from '@bots/protocol';
import type { DigestUiState } from '../components/ActivityDigestView.vue';

const FEEDBACK_RESET_MS = 4000;

export function resolveDigestFormTimezone(
  settings: DigestSettingsDto | null,
  detectedTimezone: string | null = detectClientTimezone() ?? null,
): string {
  const fallback = detectedTimezone?.trim() || 'UTC';
  if (!settings) {
    return fallback;
  }
  const isUntouchedServerDefault =
    settings.timezone === DIGEST_SETTINGS_DEFAULTS.timezone &&
    settings.enabled === DIGEST_SETTINGS_DEFAULTS.enabled &&
    settings.deliveryTimeLocal === DIGEST_SETTINGS_DEFAULTS.deliveryTimeLocal &&
    settings.lookbackHours === DIGEST_SETTINGS_DEFAULTS.lookbackHours &&
    settings.skipIfEmpty === DIGEST_SETTINGS_DEFAULTS.skipIfEmpty &&
    settings.channelBindingId === DIGEST_SETTINGS_DEFAULTS.channelBindingId &&
    settings.lastDeliveredAt === DIGEST_SETTINGS_DEFAULTS.lastDeliveredAt &&
    settings.nextDeliveryAt === DIGEST_SETTINGS_DEFAULTS.nextDeliveryAt &&
    settings.lastError === DIGEST_SETTINGS_DEFAULTS.lastError;
  return isUntouchedServerDefault ? fallback : settings.timezone;
}

export function useDigestActions(getClient: () => BotsClient) {
  const windowHours = ref<number>(24);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const savingSettings = ref(false);
  const settingsError = ref<string | null>(null);
  const settingsFeedback = ref<string | null>(null);
  const isSendingDigest = ref(false);
  const sendError = ref<string | null>(null);
  const sendFeedback = ref<string | null>(null);
  const defaultTimezone = detectClientTimezone() ?? 'UTC';

  let digestReqSeq = 0;
  let settingsFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
  let sendFeedbackTimer: ReturnType<typeof setTimeout> | null = null;

  const digestUi = computed<DigestUiState>(() => ({
    windowHours: windowHours.value,
    loading: loading.value,
    error: error.value,
    defaultTimezone,
    savingSettings: savingSettings.value,
    settingsError: settingsError.value,
    settingsFeedback: settingsFeedback.value,
    isSendingDigest: isSendingDigest.value,
    sendError: sendError.value,
    sendFeedback: sendFeedback.value,
  }));

  function clearTimer(timer: ReturnType<typeof setTimeout> | null): void {
    if (timer !== null) clearTimeout(timer);
  }

  async function handleRefreshDigest(
    nextWindowHours = windowHours.value,
  ): Promise<void> {
    const seq = ++digestReqSeq;
    windowHours.value = nextWindowHours;
    loading.value = true;
    error.value = null;
    const [res] = await Promise.allSettled([
      getClient().refreshDigest({ windowHours: nextWindowHours }),
      getClient().refreshDigestSettings(),
    ]);
    if (seq !== digestReqSeq) return;
    const err = res.status === 'rejected' ? res.reason : null;
    loading.value = false;
    error.value = err
      ? err instanceof Error && err.message
        ? err.message
        : '加载摘要失败，请稍后重试'
      : null;
  }

  async function handleUpdateDigestSettings(
    params: DigestSettingsUpdateParams,
  ): Promise<boolean> {
    if (savingSettings.value) return false;
    clearTimer(settingsFeedbackTimer);
    settingsFeedbackTimer = null;
    settingsError.value = null;
    settingsFeedback.value = null;
    savingSettings.value = true;
    try {
      await getClient().updateDigestSettings(params);
      settingsFeedback.value = '推送设置已保存';
      settingsFeedbackTimer = setTimeout(() => {
        settingsFeedbackTimer = null;
        settingsFeedback.value = null;
      }, FEEDBACK_RESET_MS);
      return true;
    } catch (err) {
      settingsError.value =
        err instanceof Error && err.message
          ? err.message
          : '保存摘要推送设置失败，请重试';
      return false;
    } finally {
      savingSettings.value = false;
    }
  }

  async function handleSendDigestNow(
    nextWindowHours = windowHours.value,
  ): Promise<void> {
    if (isSendingDigest.value) return;
    clearTimer(sendFeedbackTimer);
    sendFeedbackTimer = null;
    sendError.value = null;
    sendFeedback.value = null;
    isSendingDigest.value = true;
    try {
      const result = await getClient().sendDigestNow({
        windowHours: nextWindowHours,
      });
      if (result.delivered) {
        sendFeedback.value = '摘要已发送到私聊';
        sendFeedbackTimer = setTimeout(() => {
          sendFeedbackTimer = null;
          sendFeedback.value = null;
        }, FEEDBACK_RESET_MS);
      } else {
        sendError.value = result.error || '发送摘要失败，请稍后重试';
      }
    } catch (err) {
      sendError.value =
        err instanceof Error && err.message
          ? err.message
          : '发送摘要失败，请稍后重试';
    } finally {
      isSendingDigest.value = false;
    }
  }

  onBeforeUnmount(() => {
    clearTimer(settingsFeedbackTimer);
    clearTimer(sendFeedbackTimer);
    settingsFeedbackTimer = null;
    sendFeedbackTimer = null;
  });

  return {
    digestUi,
    defaultTimezone,
    isSendingDigest,
    handleRefreshDigest,
    handleUpdateDigestSettings,
    handleSendDigestNow,
  };
}
