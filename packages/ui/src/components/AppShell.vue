<script setup lang="ts">
import { computed, ref } from 'vue';
import type { ClientState } from '@bots/client-core';
import type { BotDto, ExecutionApprovalDecision, GroupDto } from '@bots/protocol';
import { useTheme } from '../composables/useTheme.js';
import {
  formatBotStateLabel,
  resolveRunVisualState,
  type BotVisualState,
} from '../utils/botVisualState.js';
import BotAvatar from './BotAvatar.vue';
import ChatStage, { type SendMessagePayload } from './ChatStage.vue';
import GroupAvatar from './GroupAvatar.vue';
import GroupModal from './GroupModal.vue';
import ProfileDrawer from './ProfileDrawer.vue';
import SidebarContent from './SidebarContent.vue';

const props = defineProps<{
  state: ClientState;
  machineError?: string | null;
  groupError?: string | null;
  isSavingGroup?: boolean;
  pendingApprovalIds?: Readonly<Record<string, boolean>>;
}>();

const emit = defineEmits<{
  selectSession: [sessionId: string];
  sendMessage: [sessionId: string, payload: SendMessagePayload];
  stopRun: [sessionId: string];
  resolveApproval: [
    payload: {
      sessionId: string;
      runId: string;
      approvalId: string;
      decision: ExecutionApprovalDecision;
    },
  ];
  createGroup: [
    payload: { name: string; description: string; memberBotIds: string[] },
  ];
  updateGroup: [
    payload: {
      groupId: string;
      name: string;
      description: string;
      memberBotIds: string[];
    },
  ];
  deleteGroup: [groupId: string];
  toggleMachineRemoteUse: [machineId: string, enabled: boolean];
  removeMachine: [machineId: string];
  logout: [];
}>();

const { resolvedTheme, toggleTheme } = useTheme();

const isMobileDrawerOpen = ref(false);
const isDesktopSidebarCollapsed = ref(false);
const isProfileDrawerOpen = ref(false);
const isGroupModalOpen = ref(false);
const editingGroup = ref<GroupDto | null>(null);

const botById = computed(() => {
  const map = new Map<string, BotDto>();
  for (const bot of props.state.bots) {
    map.set(bot.id, bot);
  }
  return map;
});

const activeBot = computed(
  () =>
    props.state.bots.find((b) => b.id === props.state.selectedSessionId) ??
    null,
);

const activeGroup = computed(
  () =>
    props.state.groups.find((g) => g.id === props.state.selectedSessionId) ??
    null,
);

const activeGroupMembers = computed<BotDto[]>(() => {
  if (!activeGroup.value) return [];
  const members: BotDto[] = [];
  for (const id of activeGroup.value.memberBotIds) {
    const bot = botById.value.get(id);
    if (bot) {
      members.push(bot);
    }
  }
  return members;
});

const activeMessages = computed(() => {
  if (!props.state.selectedSessionId) return [];
  return props.state.messagesBySessionId[props.state.selectedSessionId] ?? [];
});

const activeRun = computed(() => {
  if (!props.state.selectedSessionId) return undefined;
  return props.state.activeRunBySessionId[props.state.selectedSessionId];
});

const activeChatError = computed(() => {
  if (!props.state.selectedSessionId) return null;
  return props.state.chatErrorBySessionId[props.state.selectedSessionId] ?? null;
});

const activeSessionVisualState = computed<BotVisualState>(() =>
  resolveRunVisualState(activeRun.value, activeChatError.value),
);

const sessionVisualStatesById = computed<
  Readonly<Record<string, BotVisualState>>
>(() => {
  const result: Record<string, BotVisualState> = {};
  for (const bot of props.state.bots) {
    result[bot.id] = resolveRunVisualState(
      props.state.activeRunBySessionId[bot.id],
      props.state.chatErrorBySessionId[bot.id],
    );
  }
  for (const group of props.state.groups) {
    result[group.id] = resolveRunVisualState(
      props.state.activeRunBySessionId[group.id],
      props.state.chatErrorBySessionId[group.id],
    );
  }
  return result;
});

const activeBotIdBySessionId = computed<
  Readonly<Record<string, string | undefined>>
>(() => {
  const result: Record<string, string | undefined> = {};
  for (const [sessionId, run] of Object.entries(
    props.state.activeRunBySessionId,
  )) {
    if (run) {
      result[sessionId] = run.botId;
    }
  }
  return result;
});

function handleSelectSession(sessionId: string): void {
  emit('selectSession', sessionId);
  isMobileDrawerOpen.value = false;
}

function handleSendMessage(payload: SendMessagePayload): void {
  if (!props.state.selectedSessionId) return;
  emit('sendMessage', props.state.selectedSessionId, payload);
}

function handleStopRun(): void {
  if (!props.state.selectedSessionId) return;
  emit('stopRun', props.state.selectedSessionId);
}

function handleResolveApproval(payload: {
  runId: string;
  approvalId: string;
  decision: ExecutionApprovalDecision;
}): void {
  if (!props.state.selectedSessionId) return;
  emit('resolveApproval', {
    sessionId: props.state.selectedSessionId,
    ...payload,
  });
}

function openCreateGroupModal(): void {
  editingGroup.value = null;
  isGroupModalOpen.value = true;
  isMobileDrawerOpen.value = false;
}

function openEditGroupModal(group: GroupDto): void {
  editingGroup.value = group;
  isGroupModalOpen.value = true;
  isMobileDrawerOpen.value = false;
}

function closeGroupModal(): void {
  isGroupModalOpen.value = false;
  editingGroup.value = null;
}

function handleGroupSubmit(payload: {
  groupId?: string;
  name: string;
  description: string;
  memberBotIds: string[];
}): void {
  if (payload.groupId) {
    emit('updateGroup', {
      groupId: payload.groupId,
      name: payload.name,
      description: payload.description,
      memberBotIds: payload.memberBotIds,
    });
  } else {
    emit('createGroup', {
      name: payload.name,
      description: payload.description,
      memberBotIds: payload.memberBotIds,
    });
  }
  closeGroupModal();
}

function handleGroupDelete(groupId: string): void {
  emit('deleteGroup', groupId);
  closeGroupModal();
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
      <div
        class="liquid-glass rounded-sheet flex-1 min-h-0 flex flex-col overflow-hidden"
      >
        <SidebarContent
          v-if="props.state.user"
          :user="props.state.user"
          :bots="props.state.bots"
          :groups="props.state.groups"
          :selected-session-id="props.state.selectedSessionId"
          :ws-status="props.state.wsStatus"
          :bot-states="sessionVisualStatesById"
          :active-bot-id-by-session-id="activeBotIdBySessionId"
          @select-session="handleSelectSession"
          @create-group="openCreateGroupModal"
          @edit-group="openEditGroupModal"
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
      :class="
        isMobileDrawerOpen
          ? 'translate-x-0'
          : '-translate-x-[calc(100%+1.5rem)]'
      "
    >
      <SidebarContent
        v-if="props.state.user"
        :user="props.state.user"
        :bots="props.state.bots"
        :groups="props.state.groups"
        :selected-session-id="props.state.selectedSessionId"
        :ws-status="props.state.wsStatus"
        :bot-states="sessionVisualStatesById"
        :active-bot-id-by-session-id="activeBotIdBySessionId"
        :show-close-button="true"
        @select-session="handleSelectSession"
        @create-group="openCreateGroupModal"
        @edit-group="openEditGroupModal"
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
          <svg
            class="w-4 h-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
          >
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M4 6h16M4 12h16M4 18h16"
            />
          </svg>
        </button>

        <div class="flex justify-center min-w-0">
          <button
            type="button"
            data-testid="mobile-open-profile-drawer-btn"
            class="liquid-glass-strong liquid-interactive max-w-full inline-flex items-center gap-2 px-3 py-1.5 rounded-pill text-xs font-medium text-ink transition-transform active:scale-[0.98]"
            @click="
              activeGroup
                ? openEditGroupModal(activeGroup)
                : (isProfileDrawerOpen = !isProfileDrawerOpen)
            "
          >
            <GroupAvatar
              v-if="activeGroup"
              :name="activeGroup.name"
              :members="activeGroupMembers"
              :active-bot-id="activeRun?.botId ?? null"
              :state="activeSessionVisualState"
              size="xs"
            />
            <BotAvatar
              v-else-if="activeBot"
              :bot-id="activeBot.id"
              :name="activeBot.name"
              :state="activeSessionVisualState"
              size="xs"
            />
            <span class="truncate">
              {{ activeGroup?.name ?? activeBot?.name ?? 'Bots' }}
            </span>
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
            <path
              stroke-linecap="round"
              d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"
            />
          </svg>
          <svg
            v-else
            class="w-4 h-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.9"
          >
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z"
            />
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
            :aria-label="
              isDesktopSidebarCollapsed ? 'Show sidebar' : 'Hide sidebar'
            "
            :title="isDesktopSidebarCollapsed ? '展开侧边栏' : '收起侧边栏'"
            class="liquid-glass-pill w-9 h-9 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:text-ink transition-transform duration-200 ease-liquid active:scale-95"
            @click="isDesktopSidebarCollapsed = !isDesktopSidebarCollapsed"
          >
            <svg
              class="w-4 h-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
            >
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
            @click="
              activeGroup
                ? openEditGroupModal(activeGroup)
                : (isProfileDrawerOpen = !isProfileDrawerOpen)
            "
          >
            <GroupAvatar
              v-if="activeGroup"
              :name="activeGroup.name"
              :members="activeGroupMembers"
              :active-bot-id="activeRun?.botId ?? null"
              :state="activeSessionVisualState"
              size="sm"
            />
            <BotAvatar
              v-else-if="activeBot"
              :bot-id="activeBot.id"
              :name="activeBot.name"
              :state="activeSessionVisualState"
              size="sm"
            />
            <div class="flex items-center gap-2 min-w-0">
              <span class="text-sm font-semibold text-ink truncate">
                {{ activeGroup?.name ?? activeBot?.name ?? 'Bots' }}
              </span>
              <span
                v-if="activeGroup"
                class="rounded-pill bg-ink/[0.06] px-2 py-0.5 text-[10px] font-medium text-ink-secondary shrink-0"
              >
                {{ activeGroupMembers.length }} 位成员
              </span>
              <span
                v-else-if="activeBot?.isDefault"
                class="rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent shrink-0"
              >
                Main Bot
              </span>
              <span class="text-xs text-ink-muted truncate">
                {{ formatBotStateLabel(activeSessionVisualState) }}
              </span>
            </div>
          </button>
        </div>

        <!-- Right Quick Controls -->
        <div class="flex items-center justify-end gap-2">
          <button
            type="button"
            data-testid="theme-toggle-btn"
            :aria-label="
              resolvedTheme === 'dark'
                ? 'Switch to light mode'
                : 'Switch to dark mode'
            "
            :title="
              resolvedTheme === 'dark' ? '切换暖玉亮色' : '切换暖玉暗色'
            "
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
              <path
                stroke-linecap="round"
                d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"
              />
            </svg>
            <svg
              v-else
              class="w-4 h-4"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
            >
              <path
                stroke-linecap="round"
                stroke-linejoin="round"
                d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z"
              />
            </svg>
          </button>
        </div>
      </header>

      <!-- Streaming Chat Stage -->
      <ChatStage
        :bot="activeBot"
        :group="activeGroup"
        :group-members="activeGroupMembers"
        :messages="activeMessages"
        :active-run="activeRun"
        :chat-error="activeChatError"
        :ws-status="props.state.wsStatus"
        :pending-approval-ids="props.pendingApprovalIds"
        @send-message="handleSendMessage"
        @stop-run="handleStopRun"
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
      @toggle-machine-remote-use="
        (id, enabled) => emit('toggleMachineRemoteUse', id, enabled)
      "
      @remove-machine="(id) => emit('removeMachine', id)"
    />

    <!-- Create / Edit Group Modal -->
    <GroupModal
      :open="isGroupModalOpen"
      :bots="props.state.bots"
      :editing-group="editingGroup"
      :error="props.groupError"
      :submitting="props.isSavingGroup"
      @close="closeGroupModal"
      @submit="handleGroupSubmit"
      @delete="handleGroupDelete"
    />
  </div>
</template>
