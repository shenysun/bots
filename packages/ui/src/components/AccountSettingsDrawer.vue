<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type {
  BotDto,
  ChannelPairingCodeDto,
  DesktopHostDto,
  ExecutionSecretDto,
  ExternalChannelDto,
  GroupDto,
  MemoryDto,
  SkillDto,
  UserDto,
} from '@bots/protocol';
import type {
  CreateChannelInput,
  CreateChannelPairingInput,
  TestChannelInput,
  TestChannelResult,
  UpdateChannelBindingInput,
  WsConnectionStatus,
} from '@bots/client-core';
import { useDesktopHostMode } from '../composables/useDesktopHostMode.js';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import type { SecretsUiControl } from '../composables/useSecretActions.js';
import ChannelsSection from './ChannelsSection.vue';
import MemoryListSection from './MemoryListSection.vue';
import PortabilitySection from './PortabilitySection.vue';
import SecretsSection from './SecretsSection.vue';
import SkillListSection from './SkillListSection.vue';
import SkillPreviewModal from './SkillPreviewModal.vue';
import {
  useTheme,
  type GlassVariant,
  type ThemeMode,
} from '../composables/useTheme.js';
import { formatWsStatusLabel } from '../utils/botVisualState.js';
import { resolveMountedBots } from '../utils/resolveMountedBots.js';

const props = withDefaults(
  defineProps<{
    open: boolean;
    user: UserDto | null;
    wsStatus: WsConnectionStatus;
    machines?: readonly DesktopHostDto[];
    machineError?: string | null;
    userMemories?: readonly MemoryDto[];
    memoryError?: string | null;
    deletingMemoryIds?: Readonly<Record<string, boolean>>;
    updateUserMemory?: (memoryId: string, content: string) => Promise<boolean>;
    skills?: readonly SkillDto[];
    secrets?: readonly ExecutionSecretDto[];
    secretsUi?: SecretsUiControl;
    bots?: readonly BotDto[];
    groups?: readonly GroupDto[];
    channels?: readonly ExternalChannelDto[];
    channelError?: string | null;
    testChannel?: (input: TestChannelInput) => Promise<TestChannelResult>;
    createChannel?: (input: CreateChannelInput) => Promise<boolean>;
    createPairingCode?: (
      input: CreateChannelPairingInput,
    ) => Promise<ChannelPairingCodeDto | null>;
    skillError?: string | null;
    deletingSkillIds?: Readonly<Record<string, boolean>>;
  }>(),
  {
    machines: () => [],
    machineError: null,
    userMemories: () => [],
    memoryError: null,
    deletingMemoryIds: () => ({}),
    skills: () => [],
    secrets: () => [],
    secretsUi: undefined,
    bots: () => [],
    groups: () => [],
    channels: () => [],
    channelError: null,
    skillError: null,
    deletingSkillIds: () => ({}),
  },
);

const emit = defineEmits<{
  close: [];
  toggleMachineRemoteUse: [machineId: string, enabled: boolean];
  removeMachine: [machineId: string];
  deleteUserMemory: [memoryId: string];
  deleteSkill: [skillId: string];
  toggleChannel: [channelId: string, enabled: boolean];
  deleteChannel: [channelId: string];
  updateBinding: [input: UpdateChannelBindingInput];
  unbindChannel: [bindingId: string];
  exportWorkspace: [];
  importBundle: [];
  logout: [];
}>();

const { mode, variant, setMode, setVariant } = useTheme();
const { desktopHostMode, isRemoteOnly, isHostModeBusy, toggleHostMode } =
  useDesktopHostMode();
const drawerRef = ref<HTMLElement | null>(null);
const memorySectionRef = ref<InstanceType<typeof MemoryListSection> | null>(null);
const isDrawerOpen = computed(() => props.open);
const isEditingMemory = computed(() => Boolean(memorySectionRef.value?.isEditing));
const confirmingRemoveMachineId = ref<string | null>(null);
const previewSkillId = ref<string | null>(null);

const activePreviewSkill = computed(
  () => props.skills.find((s) => s.id === previewSkillId.value) ?? null,
);

const previewMountedBots = computed(() => {
  const skill = activePreviewSkill.value;
  return skill ? resolveMountedBots(skill, props.bots) : [];
});

const isPreviewOpen = computed(() => activePreviewSkill.value !== null);

watch(
  () => props.open,
  (open) => {
    if (!open) {
      confirmingRemoveMachineId.value = null;
      previewSkillId.value = null;
    }
  },
);

function handleRemoveMachineClick(machine: DesktopHostDto): void {
  if (machine.online) {
    confirmingRemoveMachineId.value = machine.machineId;
    return;
  }
  confirmingRemoveMachineId.value = null;
  emit('removeMachine', machine.machineId);
}

function confirmRemoveMachine(machineId: string): void {
  confirmingRemoveMachineId.value = null;
  emit('removeMachine', machineId);
}

useDialogFocusTrap({
  containerRef: drawerRef,
  isOpen: isDrawerOpen,
  onClose: () => emit('close'),
  closeDisabled: isEditingMemory,
  paused: isPreviewOpen,
});

const THEME_MODES: readonly { readonly id: ThemeMode; readonly label: string }[] = [
  { id: 'light', label: '亮色' },
  { id: 'dark', label: '暗色' },
  { id: 'system', label: '系统' },
];

const GLASS_VARIANTS: readonly { readonly id: GlassVariant; readonly label: string }[] = [
  { id: 'warm-jade', label: '暖玉' },
  { id: 'crystal', label: '冰晶' },
  { id: 'mercury', label: '水银' },
];

const userInitial = computed(() => {
  const source =
    props.user?.displayName?.trim() || props.user?.email?.trim() || 'U';
  return source.charAt(0).toUpperCase();
});

const wsStatusDotClass = computed(() => {
  switch (props.wsStatus) {
    case 'connected':
      return 'bg-ok shadow-[0_0_8px_var(--ok)]';
    case 'connecting':
    case 'reconnecting':
      return 'bg-warn animate-pulse';
    default:
      return 'bg-ink-muted';
  }
});
</script>

<template>
  <!-- Mobile / Tablet Backdrop -->
  <Transition name="bots-backdrop">
    <div
      v-if="props.open"
      data-testid="settings-drawer-backdrop"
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
      aria-label="账号与设备设置"
      tabindex="-1"
      data-testid="account-settings-drawer"
      class="fixed inset-y-2.5 right-2.5 z-50 w-[340px] max-w-[calc(100vw-1.25rem)] liquid-glass-strong rounded-sheet overflow-hidden flex flex-col text-ink lg:static lg:z-20 lg:my-3.5 lg:mr-3.5 lg:w-[340px] lg:shrink-0 lg:liquid-glass pt-[env(safe-area-inset-top)] lg:pt-0 focus:outline-none"
    >
    <!-- Header -->
    <div
      class="flex items-center justify-between px-4 h-14 border-b border-hairline shrink-0"
    >
      <span class="text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
        账号与设备
      </span>
      <button
        type="button"
        data-testid="close-settings-drawer-btn"
        aria-label="关闭账号与设备设置"
        class="w-11 h-11 md:w-8 md:h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
        @click="emit('close')"
      >
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>

    <!-- Scrollable Settings Content -->
    <div class="flex-1 overflow-y-auto px-4 py-5 space-y-6 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
      <!-- Account Summary -->
      <section v-if="props.user" class="space-y-3" data-testid="settings-drawer-account">
        <div class="flex items-center gap-3">
          <span
            class="w-11 h-11 rounded-pill bg-accent-soft text-accent text-sm font-semibold flex items-center justify-center shrink-0 ring-1 ring-inset ring-accent/20"
          >
            {{ userInitial }}
          </span>
          <div class="min-w-0 flex-1">
            <div class="text-sm font-semibold text-ink truncate">
              {{ props.user.displayName }}
            </div>
            <div class="text-xs text-ink-secondary truncate">
              {{ props.user.email }}
            </div>
          </div>
          <div
            role="status"
            aria-live="polite"
            class="inline-flex items-center gap-1.5 rounded-pill bg-ink/[0.045] px-2.5 py-1 text-[11px] text-ink-secondary shrink-0"
          >
            <span class="w-2 h-2 rounded-pill" :class="wsStatusDotClass" />
            <span>{{ formatWsStatusLabel(props.wsStatus) }}</span>
          </div>
        </div>

        <button
          type="button"
          data-testid="settings-drawer-logout-btn"
          class="w-full min-h-[44px] md:min-h-0 rounded-control border border-hairline bg-ink/[0.035] py-2 text-xs font-medium text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground transition-colors duration-200 ease-liquid"
          @click="emit('logout')"
        >
          退出登录
        </button>
      </section>

      <!-- Local Desktop Operating Mode (Desktop only) -->
      <section
        v-if="desktopHostMode"
        data-testid="settings-host-mode-card"
        class="space-y-2.5 pt-2 border-t border-hairline"
      >
        <div class="flex items-center justify-between gap-2">
          <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
            本机运行模式
          </div>
          <span
            data-testid="settings-host-mode-badge"
            class="inline-flex items-center gap-1.5 rounded-pill px-2 py-0.5 text-[11px] font-medium"
            :class="
              isRemoteOnly
                ? 'bg-accent-soft text-accent'
                : 'bg-ink/[0.06] text-ink-secondary'
            "
          >
            <span
              class="w-1.5 h-1.5 rounded-pill"
              :class="isRemoteOnly ? 'bg-accent' : 'bg-ok'"
            />
            {{ isRemoteOnly ? '仅远程模式' : '桌面宿主' }}
          </span>
        </div>
        <div
          v-if="desktopHostMode.error.value"
          data-testid="settings-host-mode-error"
          role="alert"
          aria-live="assertive"
          class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
        >
          {{ desktopHostMode.error.value }}
        </div>
        <div class="rounded-item border border-hairline bg-code p-3 space-y-2">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-medium text-ink">仅远程模式</span>
            <button
              type="button"
              role="switch"
              :aria-checked="isRemoteOnly"
              aria-label="仅远程模式"
              data-testid="settings-host-mode-toggle"
              :disabled="isHostModeBusy"
              class="relative inline-flex h-6 w-10 shrink-0 cursor-pointer rounded-pill border-2 border-transparent transition-colors duration-200 ease-liquid disabled:opacity-50 disabled:cursor-not-allowed"
              :class="isRemoteOnly ? 'bg-accent' : 'bg-ink/20'"
              @click="toggleHostMode"
            >
              <span
                class="pointer-events-none inline-block h-5 w-5 transform rounded-pill bg-white shadow-xs transition-transform duration-200 ease-out-expo"
                :class="isRemoteOnly ? 'translate-x-4' : 'translate-x-0'"
              />
            </button>
          </div>
          <p class="text-[11px] leading-relaxed text-ink-secondary">
            {{
              isRemoteOnly
                ? '已关闭本机机器桥，仅通过云端与其他在线桌面宿主协作。'
                : '本机可注册为桌面宿主，并在下方管理远程调用授权。'
            }}
          </p>
          <p
            v-if="desktopHostMode.busy.value"
            data-testid="settings-host-mode-busy"
            role="status"
            aria-live="polite"
            class="text-[11px] text-ink-muted"
          >
            正在切换本机运行模式…
          </p>
          <p
            v-if="isRemoteOnly"
            data-testid="settings-host-mode-offline-note"
            class="text-[11px] leading-relaxed text-ink-muted pt-1.5 border-t border-hairline"
          >
            若本机此前已注册为桌面宿主，其离线记录仍保留在下方列表中，可按需手动移除。
          </p>
        </div>
      </section>

      <!-- Desktop Machines -->
      <section class="space-y-2.5 pt-2 border-t border-hairline" data-testid="profile-drawer-machines">
        <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          桌面宿主设备
        </div>
        <div
          v-if="props.machineError"
          data-testid="profile-drawer-machines-error"
          role="alert"
          aria-live="assertive"
          class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
        >
          {{ props.machineError }}
        </div>
        <div
          v-if="props.machines.length === 0"
          data-testid="profile-drawer-machines-empty"
          class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-muted italic"
        >
          暂未绑定桌面宿主设备。
        </div>
        <div v-else class="space-y-2">
          <div
            v-for="machine in props.machines"
            :key="machine.machineId"
            :data-testid="`machine-card-${machine.machineId}`"
            class="rounded-item border border-hairline bg-code p-3 space-y-2.5"
          >
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <div class="flex items-center gap-1.5">
                  <span
                    class="w-2 h-2 rounded-pill shrink-0"
                    :class="machine.online ? 'bg-ok shadow-[0_0_6px_var(--ok)]' : 'bg-ink-muted'"
                  />
                  <span
                    :data-testid="`machine-label-${machine.machineId}`"
                    class="text-xs font-medium text-ink truncate"
                  >
                    {{ machine.label }}
                  </span>
                </div>
                <div class="text-[11px] text-ink-muted mt-0.5 font-mono">
                  {{ machine.platform }} · {{ machine.arch }} ·
                  {{ machine.online ? '在线' : '离线' }}
                </div>
              </div>
              <button
                type="button"
                :title="
                  machine.online
                    ? '断开并移除该在线桌面设备'
                    : '移除该桌面设备'
                "
                :data-testid="`machine-remove-${machine.machineId}`"
                class="min-h-[36px] md:min-h-0 rounded-pill px-2.5 py-1 text-[11px] text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground transition-colors"
                @click="handleRemoveMachineClick(machine)"
              >
                移除
              </button>
            </div>
            <div
              v-if="confirmingRemoveMachineId === machine.machineId && machine.online"
              :data-testid="`machine-remove-confirm-bar-${machine.machineId}`"
              role="alert"
              class="rounded-item bg-danger-soft/75 px-2.5 py-2 space-y-2 ring-1 ring-inset ring-danger/25"
            >
              <div class="text-[11px] text-danger-foreground">
                将断开该在线设备的远程连接并移除，进行中的任务会立即中止。
              </div>
              <div class="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  :data-testid="`machine-remove-cancel-${machine.machineId}`"
                  class="min-h-[32px] md:min-h-0 rounded-pill px-2.5 py-1 text-[11px] text-ink-secondary hover:bg-ink/[0.06] transition-colors"
                  @click="confirmingRemoveMachineId = null"
                >
                  取消
                </button>
                <button
                  type="button"
                  :data-testid="`machine-remove-confirm-${machine.machineId}`"
                  class="min-h-[32px] md:min-h-0 rounded-pill bg-danger px-2.5 py-1 text-[11px] font-medium text-white hover:opacity-90 transition-opacity"
                  @click="confirmRemoveMachine(machine.machineId)"
                >
                  确认移除
                </button>
              </div>
            </div>
            <div class="flex items-center justify-between gap-2 pt-2 border-t border-hairline">
              <span class="text-xs text-ink-secondary">允许远程调用</span>
              <button
                type="button"
                role="switch"
                :aria-checked="machine.remoteUseEnabled"
                :data-testid="`machine-remote-use-toggle-${machine.machineId}`"
                class="relative inline-flex h-6 w-10 shrink-0 cursor-pointer rounded-pill border-2 border-transparent transition-colors duration-200 ease-liquid"
                :class="machine.remoteUseEnabled ? 'bg-ok' : 'bg-ink/20'"
                @click="emit('toggleMachineRemoteUse', machine.machineId, !machine.remoteUseEnabled)"
              >
                <span
                  class="pointer-events-none inline-block h-5 w-5 transform rounded-pill bg-white shadow-xs transition-transform duration-200 ease-out-expo"
                  :class="machine.remoteUseEnabled ? 'translate-x-4' : 'translate-x-0'"
                />
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- Execution Secrets (Account-wide write-only + per-Bot mounting) -->
      <div class="pt-2 border-t border-hairline">
        <SecretsSection
          :secrets="props.secrets"
          :bots="props.bots"
          :secrets-ui="props.secretsUi"
        />
      </div>

      <!-- External IM Channels -->
      <div class="pt-2 border-t border-hairline">
        <ChannelsSection
          :channels="props.channels"
          :bots="props.bots"
          :groups="props.groups"
          :machines="props.machines"
          :error="props.channelError"
          :test-channel="props.testChannel"
          :create-channel="props.createChannel"
          :create-pairing-code="props.createPairingCode"
          @toggle-channel="(id, enabled) => emit('toggleChannel', id, enabled)"
          @delete-channel="(id) => emit('deleteChannel', id)"
          @update-binding="(input) => emit('updateBinding', input)"
          @unbind-channel="(id) => emit('unbindChannel', id)"
        />
      </div>

      <!-- User Memory (Shared across all Bots) -->
      <div class="pt-2 border-t border-hairline">
        <MemoryListSection
          ref="memorySectionRef"
          title="用户记忆（跨 Bot 共享）"
          empty-text="暂无用户记忆，在对话中告诉任意 Bot 你的偏好或背景即可自动沉淀。"
          :memories="props.userMemories"
          :deleting-ids="props.deletingMemoryIds"
          :update-memory="props.updateUserMemory"
          :error="props.memoryError"
          test-id-prefix="user-memory"
          @delete-memory="(id) => emit('deleteUserMemory', id)"
        />
      </div>

      <!-- Reusable Skills (Account-wide read-only + confirmed delete) -->
      <div class="pt-2 border-t border-hairline">
        <SkillListSection
          :skills="props.skills"
          :bots="props.bots"
          :deleting-ids="props.deletingSkillIds"
          :error="props.skillError"
          @preview-skill="(skill) => (previewSkillId = skill.id)"
          @delete-skill="(id) => emit('deleteSkill', id)"
        />
      </div>

      <!-- Workspace Bundle Export / Import -->
      <div class="pt-2 border-t border-hairline">
        <PortabilitySection
          @export-workspace="emit('exportWorkspace')"
          @import-bundle="emit('importBundle')"
        />
      </div>

      <!-- Appearance & Liquid Glass Variant -->
      <section class="space-y-2.5 pt-2 border-t border-hairline" data-testid="settings-drawer-appearance">
        <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          外观与材质
        </div>
        <div class="space-y-2">
          <div class="grid grid-cols-3 gap-1 rounded-control bg-ink/[0.045] p-1 ring-1 ring-inset ring-hairline">
            <button
              v-for="item in THEME_MODES"
              :key="item.id"
              type="button"
              :data-testid="`theme-mode-${item.id}`"
              class="min-h-[38px] md:min-h-0 rounded-lg py-1.5 text-[11px] font-medium transition-all duration-200 ease-liquid"
              :class="
                mode === item.id
                  ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm'
                  : 'text-ink-secondary hover:text-ink'
              "
              @click="setMode(item.id)"
            >
              {{ item.label }}
            </button>
          </div>
          <div class="grid grid-cols-3 gap-1 rounded-control bg-ink/[0.045] p-1 ring-1 ring-inset ring-hairline">
            <button
              v-for="item in GLASS_VARIANTS"
              :key="item.id"
              type="button"
              :data-testid="`glass-variant-${item.id}`"
              class="min-h-[38px] md:min-h-0 rounded-lg py-1.5 text-[11px] font-medium transition-all duration-200 ease-liquid"
              :class="
                variant === item.id
                  ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm'
                  : 'text-ink-secondary hover:text-ink'
              "
              @click="setVariant(item.id)"
            >
              {{ item.label }}
            </button>
          </div>
        </div>
      </section>
    </div>
    </aside>
  </Transition>

  <SkillPreviewModal
    :skill="activePreviewSkill"
    :mounted-bots="previewMountedBots"
    @close="previewSkillId = null"
  />
</template>
