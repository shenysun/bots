<script setup lang="ts">
import type { BotDto, ThreadDto, UserDto } from '@bots/protocol';
import type { WsConnectionStatus } from '@bots/client-core';

const props = defineProps<{
  user: UserDto;
  bots: BotDto[];
  selectedBotId: string | null;
  threads: ThreadDto[];
  selectedThreadId: string | null;
  wsStatus: WsConnectionStatus;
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

function statusDotClass(status: WsConnectionStatus): string {
  switch (status) {
    case 'connected':
      return 'bg-emerald-400';
    case 'connecting':
    case 'reconnecting':
      return 'bg-amber-400 animate-pulse';
    default:
      return 'bg-zinc-500';
  }
}
</script>

<template>
  <div class="flex h-full flex-col bg-zinc-900/70 text-zinc-100 select-none">
    <!-- Top Brand -->
    <div
      class="flex items-center justify-between px-4 h-14 border-b border-white/10 shrink-0"
    >
      <div class="flex items-center gap-2.5">
        <div
          class="w-7 h-7 rounded-lg bg-zinc-800 border border-white/10 flex items-center justify-center text-xs font-semibold text-white"
        >
          B
        </div>
        <span class="text-sm font-semibold tracking-tight text-white">Bots</span>
      </div>
      <button
        v-if="props.showCloseButton"
        type="button"
        data-testid="mobile-drawer-close"
        aria-label="Close navigation"
        class="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-white transition-colors"
        @click="emit('closeDrawer')"
      >
        <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </div>

    <!-- Scrollable Bots & Threads -->
    <div class="flex-1 overflow-y-auto px-3 py-4 space-y-6">
      <!-- Bots Section -->
      <section class="space-y-1.5">
        <div class="px-2 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
          Bots
        </div>
        <div class="space-y-1">
          <button
            v-for="bot in props.bots"
            :key="bot.id"
            type="button"
            data-testid="bot-item"
            class="w-full flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left text-sm transition-colors"
            :class="
              bot.id === props.selectedBotId
                ? 'bg-zinc-800/90 text-white'
                : 'text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-200'
            "
            @click="emit('selectBot', bot.id)"
          >
            <div class="flex items-center gap-2.5 min-w-0">
              <span
                class="w-6 h-6 rounded-lg bg-zinc-950 border border-white/10 flex items-center justify-center text-xs shrink-0"
              >
                ✦
              </span>
              <span class="truncate font-medium">{{ bot.name }}</span>
            </div>
            <span
              v-if="bot.isDefault"
              class="shrink-0 rounded-md bg-white/10 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300"
            >
              Main
            </span>
          </button>
        </div>
      </section>

      <!-- Threads Section -->
      <section class="space-y-1.5">
        <div class="flex items-center justify-between px-2">
          <span class="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
            Threads
          </span>
          <button
            v-if="props.selectedBotId"
            type="button"
            data-testid="new-thread-btn"
            aria-label="New thread"
            title="New thread"
            class="rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white transition-colors"
            @click="emit('createThread')"
          >
            <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path stroke-linecap="round" stroke-linejoin="round" d="M12 5v14M5 12h14" />
            </svg>
          </button>
        </div>
        <div v-if="props.threads.length === 0" class="px-2 py-2 text-xs text-zinc-500">
          No threads yet
        </div>
        <div v-else class="space-y-1">
          <div
            v-for="thread in props.threads"
            :key="thread.id"
            class="group flex items-center gap-1 rounded-xl transition-colors"
            :class="
              thread.id === props.selectedThreadId
                ? 'bg-zinc-800/70 text-white font-medium'
                : 'text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-200'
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
              class="mr-1.5 rounded-md p-1 text-zinc-500 opacity-70 md:opacity-0 md:group-hover:opacity-100 hover:bg-zinc-700/70 hover:text-rose-300 transition-opacity"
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
      class="border-t border-white/10 px-3 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] space-y-2.5 shrink-0"
    >
      <div class="flex items-center justify-between px-1">
        <div class="min-w-0">
          <div class="text-xs font-medium text-zinc-200 truncate">
            {{ props.user.displayName }}
          </div>
          <div class="text-[11px] text-zinc-500 truncate">
            {{ props.user.email }}
          </div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0" :title="`WS: ${props.wsStatus}`">
          <span class="w-2 h-2 rounded-full" :class="statusDotClass(props.wsStatus)" />
          <span class="text-[10px] text-zinc-400 capitalize">{{ props.wsStatus }}</span>
        </div>
      </div>

      <button
        type="button"
        data-testid="logout-btn"
        class="w-full rounded-xl border border-white/10 bg-zinc-950/60 py-1.5 text-xs font-medium text-zinc-300 hover:bg-zinc-800 hover:text-white transition-colors"
        @click="emit('logout')"
      >
        Sign Out
      </button>
    </div>
  </div>
</template>
