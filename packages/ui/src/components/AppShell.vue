<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ClientState } from '@bots/client-core';
import type { ExecutionApprovalDecision } from '@bots/protocol';
import { useTheme } from '../composables/useTheme.js';
import {
  formatBotStateLabel,
  resolveBotAggregateState,
  resolveRunVisualState,
  type BotVisualState,
} from '../utils/botVisualState.js';
import BotAvatar from './BotAvatar.vue';
import ChatStage from './ChatStage.vue';
import ProfileDrawer from './ProfileDrawer.vue';
import SidebarContent from './SidebarContent.vue';

const props = defineProps<{
  state: ClientState;
  machineError?: string | null;
  pendingApprovalIds?: Readonly<Record<string, boolean>>;
}>();

const emit = defineEmits<{
  selectBot: [botId: string];
  selectThread: [threadId: string];
  createThread: [];
  deleteThread: [threadId: string];
  sendMessage: [threadId: string, content: string];
  stopRun: [threadId: string];
  resolveApproval: [
    payload: {
      threadId: string;
      runId: string;
      approvalId: string;
      decision: ExecutionApprovalDecision;
    },
  ];
  toggleMachineRemoteUse: [machineId: string, enabled: boolean];
  removeMachine: [machineId: string];
  logout: [];
}>();

const { resolvedTheme, toggleTheme } = useTheme();

const isMobileDrawerOpen = ref(false);
const isDesktopSidebarCollapsed = ref(false);
const isProfileDrawerOpen = ref(false);

const activeBot = computed(
  () => props.state.bots.find((b) => b.id === props.state.selectedBotId) ?? null,
);

const activeThreads = computed(() => {
  if (!props.state.selectedBotId) return [];
  return props.state.threadsByBotId[props.state.selectedBotId] ?? [];
});

const activeThread = computed(
  () => activeThreads.value.find((t) => t.id === props.state.selectedThreadId) ?? null,
);

const activeMessages = computed(() => {
  if (!props.state.selectedThreadId) return [];
  return props.state.messagesByThreadId[props.state.selectedThreadId] ?? [];
});

const activeRun = computed(() => {
  if (!props.state.selectedThreadId) return undefined;
  return props.state.activeRunByThreadId[props.state.selectedThreadId];
});

const activeChatError = computed(() => {
  if (!props.state.selectedThreadId) return null;
  return props.state.chatErrorByThreadId[props.state.selectedThreadId] ?? null;
});

const activeBotVisualState = computed<BotVisualState>(() =>
  resolveRunVisualState(activeRun.value, activeChatError.value),
);

const botVisualStatesById = computed<Readonly<Record<string, BotVisualState>>>(() => {
  const result: Record<string, BotVisualState> = {};
  for (const bot of props.state.bots) {
    const botThreads = props.state.threadsByBotId[bot.id] ?? [];
    result[bot.id] = resolveBotAggregateState(
      botThreads,
      props.state.activeRunByThreadId,
      props.state.chatErrorByThreadId,
    );
  }
  return result;
});

function handleSelectBot(botId: string): void {
  emit('selectBot', botId);
  isMobileDrawerOpen.value = false;
}

function handleSelectThread(threadId: string): void {
  emit('selectThread', threadId);
  isMobileDrawerOpen.value = false;
}

function handleCreateThread(): void {
  emit('createThread');
  isMobileDrawerOpen.value = false;
}

function handleSendMessage(content: string): void {
  if (!props.state.selectedThreadId) return;
  emit('sendMessage', props.state.selectedThreadId, content);
}

function handleStopRun(): void {
  if (!props.state.selectedThreadId) return;
  emit('stopRun', props.state.selectedThreadId);
}

function handleResolveApproval(payload: {
  runId: string;
  approvalId: string;
  decision: ExecutionApprovalDecision;
}): void {
  if (!props.state.selectedThreadId) return;
  emit('resolveApproval', {
    threadId: props.state.selectedThreadId,
    ...payload,
  });
}
</script>

<template>
  <div class="relative h-dvh w-full overflow-hidden flex bg-canvas text-ink">
    <!-- Atmospheric Ambient Orbs (Refracted through Liquid Glass) -->
    <div class="ambient-backdrop" aria-hidden="true">
      <div class="ambient-orb ambient-orb-1" />
      <div class="ambient-orb ambient-orb-2" />
      <div class="ambient-orb ambient-orb-3" />
    </div>

    <!-- Desktop Floating Liquid Glass Sidebar -->
    <aside
      class="relative z-20 hidden md:flex md:shrink-0 flex-col transition-all duration-300 ease-liquid"
      :class="
        isDesktopSidebarCollapsed
          ? 'w-0 p-0 opacity-0 pointer-events-none -translate-x-4 overflow-hidden'
          : 'w-[280px] p-3.5 pr-0 opacity-100 translate-x-0'
      "
    >
      <div class="liquid-glass rounded-sheet flex-1 min-h-0 flex flex-col overflow-hidden">
        <SidebarContent
          v-if="props.state.user"
          :user="props.state.user"
          :bots="props.state.bots"
          :selected-bot-id="props.state.selectedBotId"
          :threads="activeThreads"
          :selected-thread-id="props.state.selectedThreadId"
          :ws-status="props.state.wsStatus"
          :bot-states="botVisualStatesById"
          @select-bot="handleSelectBot"
          @select-thread="handleSelectThread"
          @create-thread="handleCreateThread"
          @delete-thread="(id) => emit('deleteThread', id)"
          @logout="emit('logout')"
        />
      </div>
    </aside>

    <!-- Mobile Slide-Over Liquid Glass Drawer -->
    <div
      v-if="isMobileDrawerOpen"
      data-testid="mobile-drawer-backdrop"
      class="fixed inset-0 z-40 bg-black/35 backdrop-blur-xs md:hidden"
      @click="isMobileDrawerOpen = false"
    />
    <aside
      data-testid="mobile-drawer"
      :data-open="isMobileDrawerOpen ? 'true' : 'false'"
      class="fixed inset-y-2.5 left-2.5 z-50 w-[280px] max-w-[calc(100vw-1.25rem)] liquid-glass-strong rounded-sheet overflow-hidden transform transition-transform duration-300 ease-liquid md:hidden pt-[env(safe-area-inset-top)]"
      :class="isMobileDrawerOpen ? 'translate-x-0' : '-translate-x-[calc(100%+1.5rem)]'"
    >
      <SidebarContent
        v-if="props.state.user"
        :user="props.state.user"
        :bots="props.state.bots"
        :selected-bot-id="props.state.selectedBotId"
        :threads="activeThreads"
        :selected-thread-id="props.state.selectedThreadId"
        :ws-status="props.state.wsStatus"
        :bot-states="botVisualStatesById"
        :show-close-button="true"
        @select-bot="handleSelectBot"
        @select-thread="handleSelectThread"
        @create-thread="handleCreateThread"
        @delete-thread="(id) => emit('deleteThread', id)"
        @logout="emit('logout')"
        @close-drawer="isMobileDrawerOpen = false"
      />
    </aside>

    <!-- Main Stage -->
    <main class="relative z-10 flex-1 min-w-0 flex flex-col h-full stage-veil">
      <!-- Mobile Floating Top Bar -->
      <header
        class="md:hidden grid grid-cols-[auto_1fr_auto] items-center gap-2 px-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2.5 shrink-0"
      >
        <button
          type="button"
          data-testid="mobile-drawer-toggle"
          aria-label="Open navigation"
          class="liquid-glass-pill w-9 h-9 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:text-ink transition-transform active:scale-95"
          @click="isMobileDrawerOpen = !isMobileDrawerOpen"
        >
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>

        <div class="flex justify-center min-w-0">
          <button
            type="button"
            data-testid="mobile-open-profile-drawer-btn"
            class="liquid-glass-strong liquid-interactive max-w-full inline-flex items-center gap-2 px-3 py-1.5 rounded-pill text-xs font-medium text-ink transition-transform active:scale-[0.98]"
            @click="isProfileDrawerOpen = !isProfileDrawerOpen"
          >
            <BotAvatar
              v-if="activeBot"
              :bot-id="activeBot.id"
              :name="activeBot.name"
              :state="activeBotVisualState"
              size="xs"
            />
            <span class="truncate">{{ activeBot?.name ?? 'Bots' }}</span>
          </button>
        </div>

        <button
          type="button"
          aria-label="Toggle theme"
          class="liquid-glass-pill w-9 h-9 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:text-ink transition-transform active:scale-95"
          @click="toggleTheme"
        >
          <svg
            v-if="resolvedTheme === 'dark'"
            class="w-4 h-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.9"
          >
            <circle cx="12" cy="12" r="4" />
            <path stroke-linecap="round" d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41" />
          </svg>
          <svg
            v-else
            class="w-4 h-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.9"
          >
            <path stroke-linecap="round" stroke-linejoin="round" d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z" />
          </svg>
        </button>
      </header>

      <!-- Desktop Symmetric 3-Column Floating Header (Presence Island) -->
      <header
        class="hidden md:grid grid-cols-[1fr_auto_1fr] items-center gap-3 px-5 pt-3.5 pb-2 shrink-0"
      >
        <div class="flex items-center justify-start">
          <button
            type="button"
            :aria-label="isDesktopSidebarCollapsed ? 'Show sidebar' : 'Hide sidebar'"
            :title="isDesktopSidebarCollapsed ? '展开侧边栏' : '收起侧边栏'"
            class="liquid-glass-pill w-9 h-9 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:text-ink transition-transform duration-200 ease-liquid active:scale-95"
            @click="isDesktopSidebarCollapsed = !isDesktopSidebarCollapsed"
          >
            <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
              <rect x="3" y="4" width="18" height="16" rx="3" />
              <path stroke-linecap="round" d="M9 4v16" />
            </svg>
          </button>
        </div>

        <!-- Center Presence Island -->
        <div class="flex items-center justify-center min-w-0">
          <button
            type="button"
            data-testid="open-profile-drawer-btn"
            class="liquid-glass-strong liquid-interactive inline-flex items-center gap-2.5 max-w-[460px] pl-2 pr-4 py-1.5 rounded-pill text-left transition-transform duration-200 ease-liquid active:scale-[0.985]"
            @click="isProfileDrawerOpen = !isProfileDrawerOpen"
          >
            <BotAvatar
              v-if="activeBot"
              :bot-id="activeBot.id"
              :name="activeBot.name"
              :state="activeBotVisualState"
              size="sm"
            />
            <div class="flex items-center gap-2 min-w-0">
              <span class="text-sm font-semibold text-ink truncate">
                {{ activeBot?.name ?? 'Bots' }}
              </span>
              <span
                v-if="activeBot?.isDefault"
                class="rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent shrink-0"
              >
                Main Bot
              </span>
              <span v-if="activeThread" class="text-ink-muted text-xs shrink-0">/</span>
              <span
                v-if="activeThread"
                data-testid="stage-thread-title"
                class="text-xs text-ink-secondary truncate max-w-[180px]"
              >
                {{ activeThread.title }}
              </span>
              <span
                v-else
                class="text-xs text-ink-muted truncate"
              >
                {{ formatBotStateLabel(activeBotVisualState) }}
              </span>
            </div>
          </button>
        </div>

        <!-- Right Quick Controls -->
        <div class="flex items-center justify-end gap-2">
          <button
            type="button"
            data-testid="theme-toggle-btn"
            :aria-label="resolvedTheme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'"
            :title="resolvedTheme === 'dark' ? '切换暖玉亮色' : '切换暖玉暗色'"
            class="liquid-glass-pill w-9 h-9 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:text-ink transition-transform duration-200 ease-liquid active:scale-95"
            @click="toggleTheme"
          >
            <svg
              v-if="resolvedTheme === 'dark'"
              class="w-4 h-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
            >
              <circle cx="12" cy="12" r="4" />
              <path stroke-linecap="round" d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41" />
            </svg>
            <svg
              v-else
              class="w-4 h-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
            >
              <path stroke-linecap="round" stroke-linejoin="round" d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z" />
            </svg>
          </button>
        </div>
      </header>

      <!-- Streaming Chat Stage -->
      <ChatStage
        :bot="activeBot"
        :thread="activeThread"
        :messages="activeMessages"
        :active-run="activeRun"
        :chat-error="activeChatError"
        :ws-status="props.state.wsStatus"
        :pending-approval-ids="props.pendingApprovalIds"
        @send-message="handleSendMessage"
        @stop-run="handleStopRun"
        @create-thread="handleCreateThread"
        @resolve-approval="handleResolveApproval"
      />
    </main>

    <!-- Read-Only Bot Profile Drawer -->
    <ProfileDrawer
      :bot="activeBot"
      :open="isProfileDrawerOpen"
      :execution-target-status="props.state.executionTargetStatus"
      :machines="props.state.machines"
      :machine-error="props.machineError"
      @close="isProfileDrawerOpen = false"
      @toggle-machine-remote-use="(id, enabled) => emit('toggleMachineRemoteUse', id, enabled)"
      @remove-machine="(id) => emit('removeMachine', id)"
    />
  </div>
</template>
