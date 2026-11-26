<script setup lang="ts">
import { computed } from 'vue';
import type {
  BotDto,
  DesktopHostDto,
  ExecutionTargetStatus,
  TargetPreference,
} from '@bots/protocol';
import {
  useTheme,
  type GlassVariant,
  type ThemeMode,
} from '../composables/useTheme.js';
import BotAvatar from './BotAvatar.vue';

const props = withDefaults(
  defineProps<{
    bot: BotDto | null;
    open: boolean;
    executionTargetStatus: ExecutionTargetStatus;
    machines?: readonly DesktopHostDto[];
    machineError?: string | null;
  }>(),
  {
    machines: () => [],
    machineError: null,
  },
);

const emit = defineEmits<{
  close: [];
  toggleMachineRemoteUse: [machineId: string, enabled: boolean];
  removeMachine: [machineId: string];
}>();

const { mode, variant, setMode, setVariant } = useTheme();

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

function formatTargetPreference(pref: TargetPreference): string {
  switch (pref) {
    case 'auto':
      return 'Auto';
    case 'cloud_only':
      return 'Cloud Only';
    case 'prefer_desktop':
      return 'Prefer Desktop';
  }
}

const targetStatusDotClass = computed(() => {
  switch (props.executionTargetStatus.status) {
    case 'ready':
    case 'connected':
      return 'bg-ok shadow-[0_0_8px_var(--ok)]';
    case 'sleeping':
      return 'bg-accent';
    case 'waking':
      return 'bg-warn animate-pulse';
    case 'recreating':
      return 'bg-accent animate-pulse';
    case 'offline':
    case 'unavailable':
      return 'bg-danger';
    default:
      return 'bg-ink-muted';
  }
});

const targetStatusLabel = computed(() => {
  switch (props.executionTargetStatus.status) {
    case 'ready':
      return 'Ready';
    case 'connected':
      return 'Connected';
    case 'sleeping':
      return 'Sleeping';
    case 'waking':
      return 'Waking…';
    case 'recreating':
      return 'Recreating…';
    case 'offline':
      return 'Offline';
    case 'unavailable':
      return 'Unavailable';
    default:
      return 'Uninitialized';
  }
});
</script>

<template>
  <!-- Mobile Backdrop -->
  <div
    v-if="props.open"
    data-testid="profile-drawer-backdrop"
    class="fixed inset-0 z-40 bg-black/35 backdrop-blur-xs lg:hidden"
    @click="emit('close')"
  />

  <aside
    v-if="props.open && props.bot"
    data-testid="profile-drawer"
    class="fixed inset-y-2.5 right-2.5 z-50 w-[340px] max-w-[calc(100vw-1.25rem)] liquid-glass-strong rounded-sheet overflow-hidden flex flex-col text-ink lg:static lg:z-20 lg:my-3.5 lg:mr-3.5 lg:w-[340px] lg:shrink-0 lg:liquid-glass pt-[env(safe-area-inset-top)] lg:pt-0"
  >
    <!-- Header -->
    <div
      class="flex items-center justify-between px-4 h-14 border-b border-hairline shrink-0"
    >
      <span class="text-[11px] font-semibold uppercase tracking-wider text-ink-muted">
        Bot Profile
      </span>
      <button
        type="button"
        data-testid="close-profile-drawer-btn"
        aria-label="Close profile drawer"
        class="w-8 h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
        @click="emit('close')"
      >
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>

    <!-- Read-only Profile & Bridge Content -->
    <div class="flex-1 overflow-y-auto px-4 py-5 space-y-6 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
      <!-- Identity -->
      <section class="flex items-start gap-3">
        <div
          data-testid="profile-drawer-avatar"
          class="shrink-0"
        >
          <BotAvatar
            :bot-id="props.bot.id"
            :name="props.bot.name"
            size="lg"
          />
        </div>
        <div class="min-w-0 flex-1 space-y-1">
          <div class="flex items-center gap-2 flex-wrap">
            <h3
              data-testid="profile-drawer-name"
              class="text-sm font-semibold text-ink truncate"
            >
              {{ props.bot.name }}
            </h3>
            <span
              data-testid="profile-drawer-role"
              class="rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent"
            >
              {{ props.bot.isDefault ? 'Main Bot' : 'Specialist' }}
            </span>
          </div>
          <p
            data-testid="profile-drawer-description"
            class="text-xs text-ink-secondary leading-relaxed"
          >
            {{ props.bot.description || 'No description set.' }}
          </p>
        </div>
      </section>

      <!-- Capabilities -->
      <section class="space-y-2" data-testid="profile-drawer-capabilities">
        <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          Capabilities
        </div>
        <div class="flex flex-wrap gap-1.5">
          <span
            data-testid="capability-execution"
            class="inline-flex items-center gap-1.5 rounded-pill px-2.5 py-1 text-[11px] font-medium"
            :class="
              props.bot.executionEnabled
                ? 'bg-ok-soft text-ok-foreground'
                : 'bg-ink/[0.05] text-ink-secondary'
            "
          >
            Remote Execution: {{ props.bot.executionEnabled ? 'On' : 'Off' }}
          </span>
          <span
            data-testid="capability-web-search"
            class="inline-flex items-center gap-1.5 rounded-pill px-2.5 py-1 text-[11px] font-medium"
            :class="
              props.bot.webSearchEnabled
                ? 'bg-accent-soft text-accent'
                : 'bg-ink/[0.05] text-ink-secondary'
            "
          >
            Web Search: {{ props.bot.webSearchEnabled ? 'On' : 'Off' }}
          </span>
          <span
            data-testid="capability-target-preference"
            class="inline-flex items-center gap-1.5 rounded-pill border border-hairline bg-ink/[0.03] px-2.5 py-1 text-[11px] font-medium text-ink-secondary"
          >
            Target: {{ formatTargetPreference(props.bot.targetPreference) }}
          </span>
        </div>
      </section>

      <!-- Persona / System Prompt -->
      <section class="space-y-2">
        <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          Persona Instructions
        </div>
        <div
          data-testid="profile-drawer-system-prompt"
          class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-secondary leading-relaxed whitespace-pre-wrap"
        >
          {{ props.bot.systemPrompt }}
        </div>
      </section>

      <!-- Cross-Thread Memory Notes -->
      <section class="space-y-2">
        <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          Memory Notes
        </div>
        <div
          data-testid="profile-drawer-memory-notes"
          class="rounded-item border border-hairline bg-code p-3 text-xs leading-relaxed whitespace-pre-wrap"
          :class="props.bot.memoryNotes.trim() ? 'text-ink-secondary' : 'text-ink-muted italic'"
        >
          {{
            props.bot.memoryNotes.trim()
              ? props.bot.memoryNotes
              : 'No memory notes yet. Ask in chat to remember preferences across threads.'
          }}
        </div>
      </section>

      <!-- Execution Target Status Slot -->
      <section class="space-y-2">
        <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          Execution Target
        </div>
        <div
          data-testid="profile-drawer-execution-target"
          class="rounded-item border border-hairline bg-code p-3 flex items-center justify-between gap-2"
        >
          <span class="text-xs font-medium text-ink truncate">
            {{ props.executionTargetStatus.label }}
          </span>
          <span class="inline-flex items-center gap-1.5 shrink-0 text-[11px] text-ink-secondary">
            <span
              data-testid="profile-drawer-target-dot"
              class="w-2 h-2 rounded-pill"
              :class="targetStatusDotClass"
            />
            <span data-testid="profile-drawer-target-status">{{ targetStatusLabel }}</span>
          </span>
        </div>
      </section>

      <!-- Desktop Machines -->
      <section class="space-y-2" data-testid="profile-drawer-machines">
        <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          Desktop Machines
        </div>
        <div
          v-if="props.machineError"
          data-testid="profile-drawer-machines-error"
          class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
        >
          {{ props.machineError }}
        </div>
        <div
          v-if="props.machines.length === 0"
          data-testid="profile-drawer-machines-empty"
          class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-muted italic"
        >
          No desktop machines registered.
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
                  {{ machine.online ? 'Online' : 'Offline' }}
                </div>
              </div>
              <button
                type="button"
                :disabled="machine.online"
                :title="
                  machine.online
                    ? 'Quit or sign out on this desktop host before removing it'
                    : 'Remove desktop machine'
                "
                :data-testid="`machine-remove-${machine.machineId}`"
                class="rounded-pill px-2.5 py-0.5 text-[11px] transition-colors"
                :class="
                  machine.online
                    ? 'text-ink-muted cursor-not-allowed opacity-45'
                    : 'text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground'
                "
                @click="emit('removeMachine', machine.machineId)"
              >
                Remove
              </button>
            </div>
            <div class="flex items-center justify-between gap-2 pt-2 border-t border-hairline">
              <span class="text-xs text-ink-secondary">Allow Remote Use</span>
              <button
                type="button"
                role="switch"
                :aria-checked="machine.remoteUseEnabled"
                :data-testid="`machine-remote-use-toggle-${machine.machineId}`"
                class="relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-pill border-2 border-transparent transition-colors duration-200 ease-liquid"
                :class="machine.remoteUseEnabled ? 'bg-ok' : 'bg-ink/20'"
                @click="emit('toggleMachineRemoteUse', machine.machineId, !machine.remoteUseEnabled)"
              >
                <span
                  class="pointer-events-none inline-block h-4 w-4 transform rounded-pill bg-white shadow-xs transition duration-200 ease-spring"
                  :class="machine.remoteUseEnabled ? 'translate-x-4' : 'translate-x-0'"
                />
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- Appearance & Liquid Glass Variant -->
      <section class="space-y-2.5 pt-2 border-t border-hairline">
        <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          Appearance
        </div>
        <div class="space-y-2">
          <div class="grid grid-cols-3 gap-1 rounded-control bg-ink/[0.045] p-1 ring-1 ring-inset ring-hairline">
            <button
              v-for="item in THEME_MODES"
              :key="item.id"
              type="button"
              class="rounded-lg py-1 text-[11px] font-medium transition-all duration-200 ease-liquid"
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
              class="rounded-lg py-1 text-[11px] font-medium transition-all duration-200 ease-liquid"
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
</template>
