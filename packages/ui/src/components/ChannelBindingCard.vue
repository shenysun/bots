<script setup lang="ts">
import { computed } from 'vue';
import type { BotDto, ChannelBindingDto, DesktopHostDto, GroupDto } from '@bots/protocol';
import type { UpdateChannelBindingInput } from '@bots/client-core';

const props = withDefaults(
  defineProps<{
    binding: ChannelBindingDto;
    bots?: readonly BotDto[];
    groups?: readonly GroupDto[];
    machines?: readonly DesktopHostDto[];
  }>(),
  { bots: () => [], groups: () => [], machines: () => [] },
);

const emit = defineEmits<{
  updateBinding: [input: UpdateChannelBindingInput];
  unbind: [bindingId: string];
}>();

const targetName = computed(() => {
  const b = props.binding;
  const list = b.targetType === 'group' ? props.groups : props.bots;
  return list.find((item) => item.id === b.targetId)?.name ?? b.targetId;
});

const showHostSelect = computed(
  () => props.machines.length > 0 || props.binding.preferredMachineId !== null,
);
const isMissingHost = computed(() => {
  const id = props.binding.preferredMachineId;
  return id !== null && !props.machines.some((m) => m.machineId === id);
});

function hostStatus(m: DesktopHostDto): string {
  return !m.online ? '离线' : m.remoteUseEnabled ? '在线' : '已禁远程';
}

// Only Bot targets have a single targetPreference/executionEnabled to explain.
const hostNote = computed(() => {
  if (props.binding.preferredMachineId === null || props.binding.targetType !== 'bot') return null;
  const bot = props.bots.find((b) => b.id === props.binding.targetId);
  if (!bot) return null;
  const notes: string[] = [];
  if (bot.targetPreference === 'cloud_only') {
    notes.push('该 Bot 为 cloud_only，来自此绑定的对话会优先使用所选桌面宿主。');
  }
  if (!bot.executionEnabled) {
    notes.push('该 Bot 已关闭工具执行，仍会阻止工具执行。');
  }
  return notes.length > 0 ? notes.join(' ') : null;
});

function onHostChange(e: Event): void {
  const v = (e.target as HTMLSelectElement).value;
  emit('updateBinding', { bindingId: props.binding.id, preferredMachineId: v === '' ? null : v });
}
</script>

<template>
  <div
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
          <span
            v-if="binding.inboundOnly"
            :data-testid="`channel-binding-inbound-badge-${binding.id}`"
            class="ml-1 rounded-pill bg-warn/15 px-1.5 py-0.5 text-[10px] font-normal text-ink-secondary"
          >
            只读入站
          </span>
        </div>
        <div class="text-[10px] text-ink-secondary truncate">
          → {{ binding.targetType === 'group' ? '群组' : 'Bot' }}：{{ targetName }}
        </div>
      </div>
      <button
        type="button"
        :data-testid="`channel-binding-unbind-${binding.id}`"
        class="shrink-0 rounded-pill px-2 py-0.5 text-[10px] text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground transition-colors"
        @click="emit('unbind', binding.id)"
      >
        解绑
      </button>
    </div>

    <div class="flex items-center justify-between gap-2">
      <span class="text-[10px] text-ink-muted">只读入站模式</span>
      <button
        type="button"
        role="switch"
        :aria-checked="binding.inboundOnly"
        :data-testid="`channel-binding-inbound-only-${binding.id}`"
        class="relative inline-flex h-4 w-7 shrink-0 cursor-pointer rounded-pill border border-transparent transition-colors duration-200 ease-liquid"
        :class="binding.inboundOnly ? 'bg-ok' : 'bg-ink/20'"
        @click="emit('updateBinding', { bindingId: binding.id, inboundOnly: !binding.inboundOnly })"
      >
        <span
          class="pointer-events-none inline-block h-3.5 w-3.5 transform rounded-pill bg-white shadow-xs transition-transform duration-200 ease-out-expo"
          :class="binding.inboundOnly ? 'translate-x-3' : 'translate-x-0'"
        />
      </button>
    </div>

    <div class="flex items-center justify-between gap-2">
      <span class="text-[10px] text-ink-muted">同步 Web 主动消息</span>
      <button
        type="button"
        role="switch"
        :disabled="binding.inboundOnly"
        :aria-checked="binding.notifyProactive"
        :data-testid="`channel-binding-notify-${binding.id}`"
        class="relative inline-flex h-4 w-7 shrink-0 cursor-pointer rounded-pill border border-transparent transition-colors duration-200 ease-liquid disabled:cursor-not-allowed disabled:opacity-40"
        :class="binding.notifyProactive ? 'bg-ok' : 'bg-ink/20'"
        @click="emit('updateBinding', { bindingId: binding.id, notifyProactive: !binding.notifyProactive })"
      >
        <span
          class="pointer-events-none inline-block h-3.5 w-3.5 transform rounded-pill bg-white shadow-xs transition-transform duration-200 ease-out-expo"
          :class="binding.notifyProactive ? 'translate-x-3' : 'translate-x-0'"
        />
      </button>
    </div>
    <div v-if="binding.inboundOnly" class="text-[10px] text-ink-muted">
      只读入站模式下不会同步 Web 主动消息。
    </div>

    <div v-if="showHostSelect" class="flex items-center justify-between gap-2">
      <span class="shrink-0 text-[10px] text-ink-muted">执行桌面宿主</span>
      <select
        :value="binding.preferredMachineId ?? ''"
        :data-testid="`channel-binding-machine-${binding.id}`"
        class="min-w-0 rounded-control border border-hairline bg-canvas px-1.5 py-0.5 text-[10px] text-ink focus:outline-none focus:ring-1 focus:ring-accent"
        @change="onHostChange"
      >
        <option value="">跟随 Bot 默认</option>
        <option v-if="isMissingHost" :value="binding.preferredMachineId ?? ''" disabled>
          已移除的宿主（{{ binding.preferredMachineId }}）
        </option>
        <option v-for="m in machines" :key="m.machineId" :value="m.machineId">
          {{ m.label }} · {{ hostStatus(m) }}
        </option>
      </select>
    </div>
    <div
      v-if="hostNote"
      :data-testid="`channel-binding-host-note-${binding.id}`"
      class="text-[10px] text-ink-muted leading-relaxed"
    >
      {{ hostNote }}
    </div>
  </div>
</template>
