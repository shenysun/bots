<script setup lang="ts">
import { computed, ref } from 'vue';
import type { BotDto, ThreadDto, UserDto } from '@bots/protocol';
import type { WsConnectionStatus } from '@bots/client-core';
import BotAvatar from './BotAvatar.vue';
import {
  formatBotStateLabel,
  type BotVisualState,
} from '../utils/botVisualState.js';

const props = defineProps<{
  user: UserDto;
  bots: BotDto[];
  selectedBotId: string | null;
  threads: ThreadDto[];
  selectedThreadId: string | null;
  wsStatus: WsConnectionStatus;
  botStates?: Readonly<Record<string, BotVisualState>>;
  showCloseButton?: boolean;
}>();

const emit = defineEmits<{
  selectBot: [botId: string];
  selectThread: [threadId: string];
  createThread: [];
  deleteThread: [threadId: string];
  logout: [];
  closeDrawer: [];
}>();

const searchQuery = ref('');

const normalizedQuery = computed(() => searchQuery.value.trim().toLowerCase());

const filteredBots = computed(() => {
  const q = normalizedQuery.value;
  if (!q) return props.bots;
  return props.bots.filter((bot) => bot.name.toLowerCase().includes(q));
});

const filteredThreads = computed(() => {
  const q = normalizedQuery.value;
  if (!q) return props.threads;
  return props.threads.filter((thread) => thread.title.toLowerCase().includes(q));
});

const userInitial = computed(() => {
  const source = props.user.displayName?.trim() || props.user.email?.trim() || 'U';
  return source.charAt(0).toUpperCase();
});

function botStateOf(botId: string): BotVisualState {
  return props.botStates?.[botId] ?? 'idle';
}

function statusDotClass(status: WsConnectionStatus): string {
  switch (status) {
    case 'connected':
      return 'bg-ok shadow-[0_0_8px_var(--ok)]';
    case 'connecting':
    case 'reconnecting':
      return 'bg-warn animate-pulse';
    default:
      return 'bg-ink-muted';
  }
}

function botStateBadgeClass(state: BotVisualState): string {
  switch (state) {
    case 'awaiting_approval':
      return 'bg-warn-soft text-warn-foreground';
    case 'working':
    case 'thinking':
      return 'bg-accent-soft text-accent';
    case 'error':
      return 'bg-danger-soft text-danger-foreground';
    default:
      return '';
  }
}
</script>

<template>
  <div class="flex h-full flex-col text-ink select-none">
    <!-- Top Brand Bar -->
    <div class="flex items-center justify-between px-4 pt-4 pb-3 shrink-0">
      <div class="flex items-center gap-2.5 min-w-0">
        <div
          class="w-7 h-7 rounded-control bg-accent-soft text-accent flex items-center justify-center text-xs font-semibold shrink-0"
        >
          B
        </div>
        <span class="text-sm font-semibold tracking-tight text-ink truncate">Bots</span>
      </div>
      <button
        v-if="props.showCloseButton"
        type="button"
        data-testid="mobile-drawer-close"
        aria-label="Close navigation"
        class="w-8 h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
        @click="emit('closeDrawer')"
      >
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>

    <!-- Search Input -->
    <div class="px-3 pb-3 shrink-0">
      <label
        class="flex items-center gap-2 px-2.5 py-1.5 rounded-control bg-ink/[0.045] ring-1 ring-inset ring-hairline focus-within:bg-[image:var(--glass-item-active)] focus-within:shadow-glass-sm transition-all duration-200 ease-liquid"
      >
        <svg
          class="w-3.5 h-3.5 text-ink-muted shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="7" />
          <path stroke-linecap="round" d="m20 20-3.5-3.5" />
        </svg>
        <input
          v-model="searchQuery"
          type="search"
          placeholder="搜索 Bot 或对话…"
          aria-label="Search bots and threads"
          class="w-full min-w-0 bg-transparent text-xs text-ink placeholder:text-ink-muted focus:outline-none"
        />
      </label>
    </div>

    <!-- Scrollable Bots & Threads -->
    <div class="flex-1 overflow-y-auto px-3 pb-4 space-y-5">
      <!-- Bots Section -->
      <section class="space-y-1.5">
        <div class="px-2 text-[11px] font-medium uppercase tracking-wider text-ink-muted">
          Bots
        </div>
        <div class="space-y-1">
          <button
            v-for="bot in filteredBots"
            :key="bot.id"
            type="button"
            data-testid="bot-item"
            class="w-full flex items-center justify-between gap-2 rounded-item px-2.5 py-2 text-left text-sm transition-all duration-200 ease-liquid"
            :class="
              bot.id === props.selectedBotId
                ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm ring-1 ring-inset ring-white/40 dark:ring-white/10'
                : 'text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'
            "
            @click="emit('selectBot', bot.id)"
          >
            <div class="flex items-center gap-2.5 min-w-0">
              <BotAvatar
                :bot-id="bot.id"
                :name="bot.name"
                :state="botStateOf(bot.id)"
                size="sm"
              />
              <span class="truncate font-medium text-[13px]">{{ bot.name }}</span>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <span
                v-if="botStateOf(bot.id) !== 'idle'"
                class="rounded-pill px-1.5 py-0.5 text-[10px] font-medium"
                :class="botStateBadgeClass(botStateOf(bot.id))"
              >
                {{ formatBotStateLabel(botStateOf(bot.id)) }}
              </span>
              <span
                v-if="bot.isDefault"
                class="rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent"
              >
                Main
              </span>
            </div>
          </button>
        </div>
      </section>

      <!-- Threads Section -->
      <section class="space-y-1.5">
        <div class="flex items-center justify-between px-2">
          <span class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
            Threads
          </span>
          <button
            v-if="props.selectedBotId"
            type="button"
            data-testid="new-thread-btn"
            aria-label="New thread"
            title="New thread"
            class="w-6 h-6 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
            @click="emit('createThread')"
          >
            <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path stroke-linecap="round" stroke-linejoin="round" d="M12 5v14M5 12h14" />
            </svg>
          </button>
        </div>
        <div v-if="filteredThreads.length === 0" class="px-2 py-2 text-xs text-ink-muted">
          No threads yet
        </div>
        <div v-else class="space-y-1">
          <div
            v-for="thread in filteredThreads"
            :key="thread.id"
            class="group flex items-center gap-1 rounded-item transition-all duration-200 ease-liquid"
            :class="
              thread.id === props.selectedThreadId
                ? 'bg-[image:var(--glass-item-active)] text-ink font-medium shadow-glass-sm ring-1 ring-inset ring-white/40 dark:ring-white/10'
                : 'text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'
            "
          >
            <button
              type="button"
              data-testid="thread-item"
              class="flex-1 min-w-0 flex items-center gap-2 px-2.5 py-2 text-left text-xs"
              @click="emit('selectThread', thread.id)"
            >
              <span class="truncate">{{ thread.title }}</span>
            </button>
            <button
              type="button"
              data-testid="delete-thread-btn"
              aria-label="Delete thread"
              title="Delete thread"
              class="mr-1.5 rounded-pill p-1 text-ink-muted opacity-70 md:opacity-0 md:group-hover:opacity-100 hover:bg-danger-soft hover:text-danger-foreground transition-all"
              @click.stop="emit('deleteThread', thread.id)"
            >
              <svg class="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>
      </section>
    </div>

    <!-- Bottom User & Connection Footer -->
    <div
      class="border-t border-hairline px-3 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] space-y-2.5 shrink-0"
    >
      <div class="flex items-center justify-between gap-2 px-1">
        <div class="flex items-center gap-2.5 min-w-0">
          <span
            class="w-7 h-7 rounded-pill bg-accent-soft text-accent text-xs font-semibold flex items-center justify-center shrink-0"
          >
            {{ userInitial }}
          </span>
          <div class="min-w-0">
            <div class="text-xs font-medium text-ink truncate">
              {{ props.user.displayName }}
            </div>
            <div class="text-[11px] text-ink-muted truncate">
              {{ props.user.email }}
            </div>
          </div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0" :title="`WS: ${props.wsStatus}`">
          <span class="w-2 h-2 rounded-pill" :class="statusDotClass(props.wsStatus)" />
          <span class="text-[10px] text-ink-secondary capitalize">{{ props.wsStatus }}</span>
        </div>
      </div>

      <button
        type="button"
        data-testid="logout-btn"
        class="w-full rounded-control border border-hairline bg-ink/[0.035] py-1.5 text-xs font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
        @click="emit('logout')"
      >
        Sign Out
      </button>
    </div>
  </div>
</template>
