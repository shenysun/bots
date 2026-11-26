<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ClientState } from '@bots/client-core';
import type { ExecutionApprovalDecision } from '@bots/protocol';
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

const isMobileDrawerOpen = ref(false);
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
  <div class="h-dvh w-full overflow-hidden flex bg-zinc-950 text-zinc-100">
    <!-- Desktop Persistent Sidebar -->
    <aside class="hidden md:flex md:w-72 md:shrink-0 border-r border-white/10 flex-col">
      <SidebarContent
        v-if="props.state.user"
        :user="props.state.user"
        :bots="props.state.bots"
        :selected-bot-id="props.state.selectedBotId"
        :threads="activeThreads"
        :selected-thread-id="props.state.selectedThreadId"
        :ws-status="props.state.wsStatus"
        @select-bot="handleSelectBot"
        @select-thread="handleSelectThread"
        @create-thread="handleCreateThread"
        @delete-thread="(id) => emit('deleteThread', id)"
        @logout="emit('logout')"
      />
    </aside>

    <!-- Mobile Slide-Over Drawer -->
    <div
      v-if="isMobileDrawerOpen"
      data-testid="mobile-drawer-backdrop"
      class="fixed inset-0 z-40 bg-black/60 backdrop-blur-xs md:hidden"
      @click="isMobileDrawerOpen = false"
    />
    <aside
      data-testid="mobile-drawer"
      :data-open="isMobileDrawerOpen ? 'true' : 'false'"
      class="fixed inset-y-0 left-0 z-50 w-72 border-r border-white/10 bg-zinc-900 transform transition-transform duration-200 ease-out md:hidden pt-[env(safe-area-inset-top)]"
      :class="isMobileDrawerOpen ? 'translate-x-0' : '-translate-x-full'"
    >
      <SidebarContent
        v-if="props.state.user"
        :user="props.state.user"
        :bots="props.state.bots"
        :selected-bot-id="props.state.selectedBotId"
        :threads="activeThreads"
        :selected-thread-id="props.state.selectedThreadId"
        :ws-status="props.state.wsStatus"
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
    <main class="flex-1 min-w-0 flex flex-col h-full">
      <!-- Mobile Top Bar -->
      <header
        class="md:hidden flex items-center justify-between px-4 min-h-14 pt-[env(safe-area-inset-top)] border-b border-white/10 bg-zinc-950/90 shrink-0"
      >
        <button
          type="button"
          data-testid="mobile-drawer-toggle"
          aria-label="Open navigation"
          class="rounded-lg p-2 -ml-2 text-zinc-300 hover:bg-zinc-900 hover:text-white transition-colors"
          @click="isMobileDrawerOpen = !isMobileDrawerOpen"
        >
          <svg class="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>
        <button
          type="button"
          data-testid="mobile-open-profile-drawer-btn"
          class="text-sm font-medium text-white truncate px-2 py-1 rounded-lg hover:bg-zinc-900 transition-colors"
          @click="isProfileDrawerOpen = !isProfileDrawerOpen"
        >
          {{ activeBot?.name ?? 'Bots' }}
        </button>
        <div class="w-8" />
      </header>

      <!-- Desktop Context Header -->
      <header
        class="hidden md:flex items-center justify-between px-6 h-14 border-b border-white/10 shrink-0"
      >
        <div class="flex items-center gap-3 min-w-0">
          <button
            type="button"
            data-testid="open-profile-drawer-btn"
            class="flex items-center gap-2 rounded-lg px-2 py-1 -ml-2 text-sm font-semibold text-white hover:bg-zinc-900 transition-colors truncate"
            @click="isProfileDrawerOpen = !isProfileDrawerOpen"
          >
            <span class="truncate">{{ activeBot?.name ?? 'Bots' }}</span>
          </button>
          <span
            v-if="activeBot?.isDefault"
            class="rounded-md bg-white/10 px-2 py-0.5 text-[11px] font-medium text-zinc-300"
          >
            Main Bot
          </span>
          <span v-if="activeThread" class="text-zinc-600">/</span>
          <span
            v-if="activeThread"
            data-testid="stage-thread-title"
            class="text-xs text-zinc-400 truncate"
          >
            {{ activeThread.title }}
          </span>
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
