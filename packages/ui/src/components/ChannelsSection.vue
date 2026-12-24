<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type {
  BotDto,
  ChannelBindingDto,
  ChannelPairingCodeDto,
  ChannelStatus,
  ChannelTargetType,
  ExternalChannelDto,
  GroupDto,
} from '@bots/protocol';
import type {
  CreateChannelInput,
  CreateChannelPairingInput,
  TestChannelInput,
  TestChannelResult,
} from '@bots/client-core';

const props = withDefaults(
  defineProps<{
    channels?: readonly ExternalChannelDto[];
    bots?: readonly BotDto[];
    groups?: readonly GroupDto[];
    error?: string | null;
    testChannel?: (input: TestChannelInput) => Promise<TestChannelResult>;
    createChannel?: (input: CreateChannelInput) => Promise<boolean>;
    createPairingCode?: (
      input: CreateChannelPairingInput,
    ) => Promise<ChannelPairingCodeDto | null>;
  }>(),
  {
    channels: () => [],
    bots: () => [],
    groups: () => [],
    error: null,
  },
);

const emit = defineEmits<{
  toggleChannel: [channelId: string, enabled: boolean];
  deleteChannel: [channelId: string];
  toggleBindingNotify: [bindingId: string, notifyProactive: boolean];
  unbindChannel: [bindingId: string];
}>();

const isAddFormOpen = ref(false);
const draftName = ref('');
const draftToken = ref('');
const formError = ref<string | null>(null);
const isTesting = ref(false);
const isSaving = ref(false);
const testResult = ref<TestChannelResult | null>(null);

const confirmingDeleteChannelId = ref<string | null>(null);
const selectedTargetByChannelId = ref<Record<string, string>>({});
const pairingByChannelId = ref<Record<string, ChannelPairingCodeDto>>({});
const pairingBusyByChannelId = ref<Record<string, boolean>>({});
const pairingErrorByChannelId = ref<Record<string, string | null>>({});
const copiedChannelId = ref<string | null>(null);
const nowMs = ref(Date.now());
let countdownTimer: ReturnType<typeof setInterval> | null = null;
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

const defaultTargetValue = computed(() => {
  const defaultBot = props.bots.find((b) => b.isDefault) ?? props.bots[0];
  if (defaultBot) return `bot:${defaultBot.id}`;
  const firstGroup = props.groups[0];
  return firstGroup ? `group:${firstGroup.id}` : '';
});

function ensureCountdownTimer(): void {
  if (countdownTimer !== null) return;
  countdownTimer = setInterval(() => {
    nowMs.value = Date.now();
  }, 1000);
}

onBeforeUnmount(() => {
  if (countdownTimer !== null) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
  if (copyResetTimer !== null) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
});

watch(
  () => props.channels,
  (channels) => {
    if (
      confirmingDeleteChannelId.value &&
      !channels.some((c) => c.id === confirmingDeleteChannelId.value)
    ) {
      confirmingDeleteChannelId.value = null;
    }
  },
);

function resetAddForm(): void {
  draftName.value = '';
  draftToken.value = '';
  formError.value = null;
  testResult.value = null;
}

function toggleAddForm(): void {
  isAddFormOpen.value = !isAddFormOpen.value;
  if (!isAddFormOpen.value) {
    resetAddForm();
  }
}

const STATUS_DOT: Record<ChannelStatus, string> = {
  connected: 'bg-ok shadow-[0_0_6px_var(--ok)]',
  connecting: 'bg-warn animate-pulse',
  error: 'bg-danger',
  disconnected: 'bg-ink-muted',
};
const STATUS_LABEL: Record<ChannelStatus, string> = {
  connected: '已连接',
  connecting: '连接中',
  error: '异常',
  disconnected: '空闲',
};
const statusDotClass = (s: ChannelStatus) => STATUS_DOT[s];
const statusLabel = (s: ChannelStatus) => STATUS_LABEL[s];

function resolveBindingTargetName(b: ChannelBindingDto): string {
  const list = b.targetType === 'group' ? props.groups : props.bots;
  return list.find((item) => item.id === b.targetId)?.name ?? b.targetId;
}

const getSelectedTarget = (id: string) => selectedTargetByChannelId.value[id] ?? defaultTargetValue.value;
const setSelectedTarget = (id: string, v: string) => {
  selectedTargetByChannelId.value = { ...selectedTargetByChannelId.value, [id]: v };
};

function parseTargetValue(raw: string): { targetType: ChannelTargetType; targetId: string } | null {
  const sep = raw.indexOf(':');
  const targetType = sep > 0 ? raw.slice(0, sep) : '';
  const targetId = sep > 0 ? raw.slice(sep + 1).trim() : '';
  return (targetType === 'bot' || targetType === 'group') && targetId ? { targetType, targetId } : null;
}

function formatCountdown(expiresAt: string): string {
  const rem = Math.max(0, Math.ceil((Date.parse(expiresAt) - nowMs.value) / 1000));
  return `${String(Math.floor(rem / 60)).padStart(2, '0')}:${String(rem % 60).padStart(2, '0')}`;
}

const isPairingExpired = (expiresAt: string) => Date.parse(expiresAt) <= nowMs.value;

async function handleTestToken(): Promise<void> {
  const botToken = draftToken.value.trim();
  if (!botToken) { formError.value = '请先输入 Bot Token'; return; }
  if (!props.testChannel) return;
  formError.value = null;
  testResult.value = null;
  isTesting.value = true;
  try {
    testResult.value = await props.testChannel({ provider: 'telegram', botToken });
  } catch (err) {
    testResult.value = { ok: false, error: err instanceof Error ? err.message : '连接测试失败' };
  } finally {
    isTesting.value = false;
  }
}

async function handleSaveChannel(): Promise<void> {
  const name = draftName.value.trim();
  const botToken = draftToken.value.trim();
  if (!name) { formError.value = '请输入渠道名称'; return; }
  if (!botToken) { formError.value = '请输入 Bot Token'; return; }
  if (!props.createChannel) return;
  formError.value = null;
  isSaving.value = true;
  try {
    if (await props.createChannel({ provider: 'telegram', name, botToken })) {
      resetAddForm();
      isAddFormOpen.value = false;
    }
  } finally {
    isSaving.value = false;
  }
}

async function handleGeneratePairing(channelId: string): Promise<void> {
  const parsed = parseTargetValue(getSelectedTarget(channelId));
  if (!parsed) {
    pairingErrorByChannelId.value = { ...pairingErrorByChannelId.value, [channelId]: '请选择目标 Bot 或群组' };
    return;
  }
  if (!props.createPairingCode) return;
  pairingErrorByChannelId.value = { ...pairingErrorByChannelId.value, [channelId]: null };
  pairingBusyByChannelId.value = { ...pairingBusyByChannelId.value, [channelId]: true };
  try {
    const pairing = await props.createPairingCode({ channelId, targetType: parsed.targetType, targetId: parsed.targetId });
    if (pairing) {
      nowMs.value = Date.now();
      pairingByChannelId.value = { ...pairingByChannelId.value, [channelId]: pairing };
      ensureCountdownTimer();
    }
  } catch (err) {
    pairingErrorByChannelId.value = { ...pairingErrorByChannelId.value, [channelId]: err instanceof Error ? err.message : '生成配对码失败' };
  } finally {
    pairingBusyByChannelId.value = { ...pairingBusyByChannelId.value, [channelId]: false };
  }
}

async function handleCopyPairing(channelId: string, code: string): Promise<void> {
  const command = `/pair ${code}`;
  try {
    await navigator.clipboard?.writeText(command);
    copiedChannelId.value = channelId;
    if (copyResetTimer !== null) clearTimeout(copyResetTimer);
    copyResetTimer = setTimeout(() => {
      if (copiedChannelId.value === channelId) copiedChannelId.value = null;
      copyResetTimer = null;
    }, 2000);
  } catch {
    // Clipboard access may be blocked in non-HTTPS contexts
  }
}

function handleConfirmDelete(channelId: string): void {
  confirmingDeleteChannelId.value = null;
  emit('deleteChannel', channelId);
}
</script>

<template>
  <section class="space-y-2.5" data-testid="account-channels-section">
    <div class="flex items-center justify-between gap-2">
      <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
        外部 IM 渠道
      </div>
      <button
        type="button"
        data-testid="channels-add-toggle"
        class="min-h-[30px] md:min-h-0 rounded-pill bg-ink/[0.05] px-2.5 py-1 text-[11px] font-medium text-ink-secondary hover:bg-accent-soft hover:text-accent transition-colors"
        @click="toggleAddForm"
      >
        {{ isAddFormOpen ? '收起' : '+ 添加 Telegram' }}
      </button>
    </div>

    <div
      v-if="props.error"
      data-testid="account-channels-error"
      role="alert"
      aria-live="assertive"
      class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
    >
      {{ props.error }}
    </div>

    <!-- Inline Add Telegram Form -->
    <div
      v-if="isAddFormOpen"
      data-testid="channel-add-form"
      class="rounded-item border border-hairline bg-code p-3 space-y-2.5"
    >
      <div class="text-[11px] font-medium text-ink">
        添加 Telegram Bot 渠道
      </div>
      <input
        v-model="draftName"
        type="text"
        placeholder="显示名称，如：Personal TG"
        data-testid="channel-form-name"
        class="w-full rounded-control border border-hairline bg-canvas px-2.5 py-1.5 text-xs text-ink placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-accent"
      />
      <input
        v-model="draftToken"
        type="password"
        autocomplete="off"
        placeholder="Bot Token（仅保存加密凭据，不回显）"
        data-testid="channel-form-token"
        class="w-full rounded-control border border-hairline bg-canvas px-2.5 py-1.5 text-xs font-mono text-ink placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-accent"
      />
      <div
        v-if="formError"
        data-testid="channel-form-error"
        role="alert"
        class="text-[11px] text-danger-foreground"
      >
        {{ formError }}
      </div>
      <div
        v-if="testResult"
        data-testid="channel-form-test-result"
        class="rounded-control px-2 py-1 text-[11px]"
        :class="
          testResult.ok
            ? 'bg-ok/10 text-ok'
            : 'bg-danger-soft text-danger-foreground'
        "
      >
        {{
          testResult.ok
            ? `连接成功：@${testResult.botUsername ?? testResult.botDisplayName ?? 'bot'}`
            : (testResult.error ?? '连接测试失败')
        }}
      </div>
      <div class="flex items-center justify-end gap-1.5 pt-0.5">
        <button
          type="button"
          :disabled="isTesting"
          data-testid="channel-form-test"
          class="min-h-[32px] md:min-h-0 rounded-pill border border-hairline px-2.5 py-1 text-[11px] text-ink-secondary hover:text-ink transition-colors disabled:opacity-40"
          @click="handleTestToken"
        >
          {{ isTesting ? '测试中…' : '测试连接' }}
        </button>
        <button
          type="button"
          :disabled="isSaving"
          data-testid="channel-form-save"
          class="min-h-[32px] md:min-h-0 rounded-pill bg-accent px-3 py-1 text-[11px] font-medium text-white hover:opacity-90 transition-opacity disabled:opacity-40"
          @click="handleSaveChannel"
        >
          {{ isSaving ? '保存中…' : '保存' }}
        </button>
      </div>
    </div>

    <div
      v-if="props.channels.length === 0 && !isAddFormOpen"
      data-testid="account-channels-empty"
      class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-muted italic leading-relaxed"
    >
      暂未配置外部 IM 渠道，点击上方按钮接入 Telegram Bot。
    </div>

    <div v-else-if="props.channels.length > 0" class="space-y-2.5">
      <div
        v-for="channel in props.channels"
        :key="channel.id"
        :data-testid="`channel-card-${channel.id}`"
        class="rounded-item border border-hairline bg-code p-3 space-y-2.5"
      >
        <!-- Header Row -->
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0 flex-1 space-y-0.5">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent shrink-0">
                Telegram
              </span>
              <span class="text-xs font-medium text-ink truncate">
                {{ channel.name }}
              </span>
            </div>
            <div class="flex items-center gap-1.5 text-[11px] text-ink-muted font-mono">
              <span class="truncate">{{ channel.credentialHint }}</span>
              <span>·</span>
              <span
                class="inline-flex items-center gap-1 shrink-0 font-sans"
                :title="channel.lastError ?? undefined"
              >
                <span
                  class="w-1.5 h-1.5 rounded-pill"
                  :class="statusDotClass(channel.status)"
                />
                <span>{{ statusLabel(channel.status) }}</span>
              </span>
            </div>
            <div
              v-if="channel.lastError"
              :data-testid="`channel-error-${channel.id}`"
              class="text-[11px] text-danger-foreground break-words pt-0.5"
            >
              {{ channel.lastError }}
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              role="switch"
              :aria-checked="channel.enabled"
              :data-testid="`channel-toggle-${channel.id}`"
              class="relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-pill border-2 border-transparent transition-colors duration-200 ease-liquid"
              :class="channel.enabled ? 'bg-ok' : 'bg-ink/20'"
              @click="emit('toggleChannel', channel.id, !channel.enabled)"
            >
              <span
                class="pointer-events-none inline-block h-4 w-4 transform rounded-pill bg-white shadow-xs transition-transform duration-200 ease-out-expo"
                :class="channel.enabled ? 'translate-x-4' : 'translate-x-0'"
              />
            </button>
            <button
              type="button"
              :data-testid="`channel-delete-${channel.id}`"
              class="min-h-[30px] md:min-h-0 rounded-pill px-2 py-0.5 text-[11px] text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground transition-colors"
              @click="confirmingDeleteChannelId = channel.id"
            >
              删除
            </button>
          </div>
        </div>

        <!-- Two-step Confirmed Channel Delete Bar -->
        <div
          v-if="confirmingDeleteChannelId === channel.id"
          :data-testid="`channel-delete-confirm-bar-${channel.id}`"
          role="alert"
          class="rounded-item bg-danger-soft/75 px-2.5 py-2 space-y-2 ring-1 ring-inset ring-danger/25"
        >
          <div class="text-[11px] text-danger-foreground leading-relaxed">
            确认删除「{{ channel.name }}」？该渠道下的所有绑定会话将被一并解除。
          </div>
          <div class="flex items-center justify-end gap-1.5">
            <button
              type="button"
              :data-testid="`channel-delete-cancel-${channel.id}`"
              class="min-h-[30px] md:min-h-0 rounded-pill px-2.5 py-1 text-[11px] text-ink-secondary hover:bg-ink/[0.06] transition-colors"
              @click="confirmingDeleteChannelId = null"
            >
              取消
            </button>
            <button
              type="button"
              :data-testid="`channel-delete-confirm-${channel.id}`"
              class="min-h-[30px] md:min-h-0 rounded-pill bg-danger px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90 transition-opacity"
              @click="handleConfirmDelete(channel.id)"
            >
              确认删除
            </button>
          </div>
        </div>

        <!-- Pairing Flow -->
        <div class="pt-2 border-t border-hairline space-y-2">
          <div class="flex items-center gap-1.5">
            <select
              :value="getSelectedTarget(channel.id)"
              :data-testid="`channel-pair-target-${channel.id}`"
              class="min-w-0 flex-1 rounded-control border border-hairline bg-canvas px-2 py-1 text-[11px] text-ink focus:outline-none focus:ring-1 focus:ring-accent"
              @change="setSelectedTarget(channel.id, ($event.target as HTMLSelectElement).value)"
            >
              <option v-for="bot in props.bots" :key="`bot:${bot.id}`" :value="`bot:${bot.id}`">
                Bot · {{ bot.name }}
              </option>
              <option v-for="group in props.groups" :key="`group:${group.id}`" :value="`group:${group.id}`">
                群组 · {{ group.name }}
              </option>
            </select>
            <button
              type="button"
              :disabled="Boolean(pairingBusyByChannelId[channel.id])"
              :data-testid="`channel-pair-generate-${channel.id}`"
              class="shrink-0 min-h-[30px] md:min-h-0 rounded-pill bg-ink/[0.06] px-2.5 py-1 text-[11px] font-medium text-ink hover:bg-accent-soft hover:text-accent transition-colors disabled:opacity-40"
              @click="handleGeneratePairing(channel.id)"
            >
              {{ pairingBusyByChannelId[channel.id] ? '生成中…' : '生成配对码' }}
            </button>
          </div>
          <div
            v-if="pairingErrorByChannelId[channel.id]"
            class="text-[11px] text-danger-foreground"
          >
            {{ pairingErrorByChannelId[channel.id] }}
          </div>
          <div
            v-if="pairingByChannelId[channel.id]"
            :data-testid="`channel-pair-result-${channel.id}`"
            class="flex items-center justify-between gap-2 rounded-control bg-canvas px-2.5 py-1.5 ring-1 ring-inset ring-hairline"
          >
            <div class="min-w-0">
              <code class="text-[11px] font-mono text-ink select-all">
                /pair {{ pairingByChannelId[channel.id]!.code }}
              </code>
              <span class="ml-2 text-[10px] text-ink-muted tabular-nums">
                {{
                  isPairingExpired(pairingByChannelId[channel.id]!.expiresAt)
                    ? '已过期'
                    : formatCountdown(pairingByChannelId[channel.id]!.expiresAt)
                }}
              </span>
            </div>
            <button
              type="button"
              :data-testid="`channel-pair-copy-${channel.id}`"
              class="shrink-0 rounded-pill px-2 py-0.5 text-[10px] font-medium text-accent hover:bg-accent-soft transition-colors"
              @click="handleCopyPairing(channel.id, pairingByChannelId[channel.id]!.code)"
            >
              {{ copiedChannelId === channel.id ? '已复制' : '复制' }}
            </button>
          </div>
        </div>

        <!-- Paired Chats (Bindings) -->
        <div
          v-if="channel.bindings.length > 0"
          class="pt-2 border-t border-hairline space-y-1.5"
        >
          <div class="text-[10px] font-medium uppercase tracking-wider text-ink-muted">
            已绑定会话 ({{ channel.bindings.length }})
          </div>
          <div
            v-for="binding in channel.bindings"
            :key="binding.id"
            :data-testid="`channel-binding-${binding.id}`"
            class="rounded-control bg-canvas px-2.5 py-2 space-y-1.5 ring-1 ring-inset ring-hairline"
          >
            <div class="flex items-center justify-between gap-2">
              <div class="min-w-0">
                <div class="text-[11px] font-medium text-ink truncate">
                  {{ binding.externalChatTitle || binding.externalChatId }}
                  <span class="ml-1 text-[10px] font-normal text-ink-muted">
                    {{ binding.externalChatType === 'group' ? '群聊' : '私聊' }}
                  </span>
                </div>
                <div class="text-[10px] text-ink-secondary truncate">
                  → {{ binding.targetType === 'group' ? '群组' : 'Bot' }}：{{
                    resolveBindingTargetName(binding)
                  }}
                </div>
              </div>
              <button
                type="button"
                :data-testid="`channel-binding-unbind-${binding.id}`"
                class="shrink-0 rounded-pill px-2 py-0.5 text-[10px] text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground transition-colors"
                @click="emit('unbindChannel', binding.id)"
              >
                解绑
              </button>
            </div>
            <div class="flex items-center justify-between gap-2">
              <span class="text-[10px] text-ink-muted">同步 Web 主动消息</span>
              <button
                type="button"
                role="switch"
                :aria-checked="binding.notifyProactive"
                :data-testid="`channel-binding-notify-${binding.id}`"
                class="relative inline-flex h-4 w-7 shrink-0 cursor-pointer rounded-pill border border-transparent transition-colors duration-200 ease-liquid"
                :class="binding.notifyProactive ? 'bg-ok' : 'bg-ink/20'"
                @click="emit('toggleBindingNotify', binding.id, !binding.notifyProactive)"
              >
                <span
                  class="pointer-events-none inline-block h-3.5 w-3.5 transform rounded-pill bg-white shadow-xs transition-transform duration-200 ease-out-expo"
                  :class="binding.notifyProactive ? 'translate-x-3' : 'translate-x-0'"
                />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
