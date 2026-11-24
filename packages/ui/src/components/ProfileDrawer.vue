<script setup lang="ts">
import { computed } from 'vue';
import type {
  BotDto,
  ExecutionTargetStatus,
  TargetPreference,
} from '@bots/protocol';

const props = defineProps<{
  bot: BotDto | null;
  open: boolean;
  executionTargetStatus: ExecutionTargetStatus;
}>();

const emit = defineEmits<{
  close: [];
}>();

const avatarGlyph = computed(() => {
  const raw = props.bot?.avatar ?? 'sparkles';
  switch (raw) {
    case 'sparkles':
      return '✦';
    case 'bot':
      return '◈';
    case 'terminal':
      return '⌘';
    case 'search':
      return '◎';
    default:
      return raw.length <= 2 ? raw : raw.slice(0, 1).toUpperCase();
  }
});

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
      return 'bg-emerald-400';
    case 'sleeping':
      return 'bg-indigo-400';
    case 'waking':
      return 'bg-amber-400 animate-pulse';
    case 'recreating':
      return 'bg-sky-400 animate-pulse';
    case 'offline':
    case 'unavailable':
      return 'bg-rose-400';
    default:
      return 'bg-zinc-500';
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
    class="fixed inset-0 z-40 bg-black/60 backdrop-blur-xs lg:hidden"
    @click="emit('close')"
  />

  <aside
    v-if="props.open && props.bot"
    data-testid="profile-drawer"
    class="fixed inset-y-0 right-0 z-50 w-80 max-w-[90vw] border-l border-white/10 bg-zinc-900/95 backdrop-blur-md flex flex-col lg:static lg:z-auto lg:w-80 lg:shrink-0 lg:bg-zinc-900/60 pt-[env(safe-area-inset-top)] lg:pt-0"
  >
    <!-- Header -->
    <div
      class="flex items-center justify-between px-4 h-14 border-b border-white/10 shrink-0"
    >
      <span class="text-xs font-medium uppercase tracking-wider text-zinc-400">
        Bot Profile
      </span>
      <button
        type="button"
        data-testid="close-profile-drawer-btn"
        aria-label="Close profile drawer"
        class="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-white transition-colors"
        @click="emit('close')"
      >
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>

    <!-- Read-only Profile Content -->
    <div class="flex-1 overflow-y-auto px-4 py-5 space-y-6 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
      <!-- Identity -->
      <section class="flex items-start gap-3">
        <div
          data-testid="profile-drawer-avatar"
          class="w-11 h-11 rounded-2xl bg-zinc-950 border border-white/10 flex items-center justify-center text-base text-zinc-200 shrink-0"
        >
          {{ avatarGlyph }}
        </div>
        <div class="min-w-0 flex-1 space-y-1">
          <div class="flex items-center gap-2 flex-wrap">
            <h3
              data-testid="profile-drawer-name"
              class="text-sm font-semibold text-white truncate"
            >
              {{ props.bot.name }}
            </h3>
            <span
              data-testid="profile-drawer-role"
              class="rounded-md bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300"
            >
              {{ props.bot.isDefault ? 'Main Bot' : 'Specialist' }}
            </span>
          </div>
          <p
            data-testid="profile-drawer-description"
            class="text-xs text-zinc-400 leading-relaxed"
          >
            {{ props.bot.description || 'No description set.' }}
          </p>
        </div>
      </section>

      <!-- Capabilities -->
      <section class="space-y-2" data-testid="profile-drawer-capabilities">
        <div class="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
          Capabilities
        </div>
        <div class="flex flex-wrap gap-1.5">
          <span
            data-testid="capability-execution"
            class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium"
            :class="
              props.bot.executionEnabled
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border-white/10 bg-zinc-950/60 text-zinc-400'
            "
          >
            Remote Execution: {{ props.bot.executionEnabled ? 'On' : 'Off' }}
          </span>
          <span
            data-testid="capability-web-search"
            class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium"
            :class="
              props.bot.webSearchEnabled
                ? 'border-sky-500/30 bg-sky-500/10 text-sky-300'
                : 'border-white/10 bg-zinc-950/60 text-zinc-400'
            "
          >
            Web Search: {{ props.bot.webSearchEnabled ? 'On' : 'Off' }}
          </span>
          <span
            data-testid="capability-target-preference"
            class="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-zinc-950/60 px-2.5 py-1 text-[11px] font-medium text-zinc-300"
          >
            Target: {{ formatTargetPreference(props.bot.targetPreference) }}
          </span>
        </div>
      </section>

      <!-- Persona / System Prompt -->
      <section class="space-y-2">
        <div class="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
          Persona Instructions
        </div>
        <div
          data-testid="profile-drawer-system-prompt"
          class="rounded-xl border border-white/10 bg-zinc-950/60 p-3 text-xs text-zinc-300 leading-relaxed whitespace-pre-wrap"
        >
          {{ props.bot.systemPrompt }}
        </div>
      </section>

      <!-- Cross-Thread Memory Notes -->
      <section class="space-y-2">
        <div class="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
          Memory Notes
        </div>
        <div
          data-testid="profile-drawer-memory-notes"
          class="rounded-xl border border-white/10 bg-zinc-950/60 p-3 text-xs leading-relaxed whitespace-pre-wrap"
          :class="props.bot.memoryNotes.trim() ? 'text-zinc-300' : 'text-zinc-500 italic'"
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
        <div class="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
          Execution Target
        </div>
        <div
          data-testid="profile-drawer-execution-target"
          class="rounded-xl border border-white/10 bg-zinc-950/60 p-3 flex items-center justify-between gap-2"
        >
          <span class="text-xs text-zinc-300 truncate">
            {{ props.executionTargetStatus.label }}
          </span>
          <span class="inline-flex items-center gap-1.5 shrink-0 text-[11px] text-zinc-400">
            <span
              data-testid="profile-drawer-target-dot"
              class="w-2 h-2 rounded-full"
              :class="targetStatusDotClass"
            />
            <span data-testid="profile-drawer-target-status">{{ targetStatusLabel }}</span>
          </span>
        </div>
      </section>
    </div>
  </aside>
</template>
