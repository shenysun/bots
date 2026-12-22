<script setup lang="ts">
import { computed, ref } from 'vue';
import type {
  ClientState,
  FetchAttachmentBlobResult,
  UploadAttachmentOptions,
} from '@bots/client-core';
import type {
  AttachmentDto,
  BotDto,
  ConnectorsOAuthStartParams,
  ConnectorsOAuthStartResult,
  ConnectorsTestResult,
  ExecutionApprovalDecision,
  GroupDto,
  McpConnectorApprovalMode,
  McpConnectorTransport,
  MemoryScope,
} from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import { usePointerSheen } from '../composables/usePointerSheen.js';
import { useSessionDoneFeedback } from '../composables/useSessionDoneFeedback.js';
import {
  buildActiveBotIdBySessionId,
  buildSessionVisualStates,
  resolveRunVisualState,
  type BotVisualState,
} from '../utils/botVisualState.js';
import AccountSettingsDrawer from './AccountSettingsDrawer.vue';
import AppTopBar from './AppTopBar.vue';
import ChatStage, {
  type ChatActionError,
  type SendMessagePayload,
} from './ChatStage.vue';
import ConnectorModal from './ConnectorModal.vue';
import ConnectorSetupCard, {
  type InlineConnectorSavePayload,
} from './ConnectorSetupCard.vue';
import GroupModal from './GroupModal.vue';
import ProfileDrawer from './ProfileDrawer.vue';
import RoutinesDrawer, { type RoutineUiFeedback } from './RoutinesDrawer.vue';
import SidebarContent from './SidebarContent.vue';

const props = defineProps<{
  state: ClientState;
  machineError?: string | null;
  connectorError?: string | null;
  memoryError?: string | null;
  deletingMemoryIds?: Readonly<Record<string, boolean>>;
  routineUi?: RoutineUiFeedback;
  testConnector?: (input: { connectorId: string } | { transport: McpConnectorTransport; url: string; headers?: Record<string, string> }) => Promise<ConnectorsTestResult>;
  startConnectorOAuth?: (input: ConnectorsOAuthStartParams) => Promise<ConnectorsOAuthStartResult>;
  revokeConnectorOAuth?: (connectorId: string) => Promise<void>;
  saveInlineConnector?: (payload: InlineConnectorSavePayload) => Promise<boolean>;
  groupError?: string | null;
  isSavingGroup?: boolean;
  pendingApprovalIds?: Readonly<Record<string, boolean>>;
  approvalErrors?: Readonly<Record<string, string | undefined>>;
  actionErrorBySessionId?: Readonly<Record<string, ChatActionError | undefined>>;
  uploadAttachment?: (file: Blob, options?: UploadAttachmentOptions) => Promise<AttachmentDto>;
  fetchAttachmentBlob?: (urlOrId: string, options?: { signal?: AbortSignal }) => Promise<FetchAttachmentBlobResult>;
}>();

const emit = defineEmits<{
  selectSession: [sessionId: string];
  sendMessage: [sessionId: string, payload: SendMessagePayload];
  stopRun: [sessionId: string];
  resolveApproval: [payload: { sessionId: string; runId: string; approvalId: string; decision: ExecutionApprovalDecision }];
  retryActionError: [sessionId: string];
  dismissActionError: [sessionId: string];
  createGroup: [payload: { name: string; description: string; memberBotIds: string[]; onSuccess?: () => void }];
  updateGroup: [payload: { groupId: string; name: string; description: string; memberBotIds: string[]; onSuccess?: () => void }];
  deleteGroup: [payload: { groupId: string; onSuccess?: () => void }];
  clearGroupError: [];
  toggleMachineRemoteUse: [machineId: string, enabled: boolean];
  removeMachine: [machineId: string];
  createConnector: [payload: { name: string; slug?: string; transport: McpConnectorTransport; url: string; headers?: Record<string, string>; approvalMode: McpConnectorApprovalMode; mountBotId?: string }];
  updateConnector: [payload: { connectorId: string; name?: string; transport?: McpConnectorTransport; url?: string; headers?: Record<string, string>; approvalMode?: McpConnectorApprovalMode; enabled?: boolean }];
  deleteConnector: [connectorId: string];
  clearPendingConnectorSetup: [];
  refreshRoutines: [];
  toggleRoutine: [routineId: string, enabled: boolean];
  runRoutineNow: [routineId: string];
  rotateRoutineWebhook: [routineId: string];
  dismissRotatedWebhook: [];
  deleteRoutine: [routineId: string];
  refreshMemories: [payload: { scope: MemoryScope; botId?: string }];
  deleteMemory: [payload: { scope: MemoryScope; memoryId: string; botId?: string }];
  logout: [];
}>();

const shellRootRef = ref<HTMLElement | null>(null);
const mobileDrawerRef = ref<HTMLElement | null>(null);
const isMobileDrawerOpen = ref(false);
const isDesktopSidebarCollapsed = ref(false);
const isProfileDrawerOpen = ref(false);
const isSettingsDrawerOpen = ref(false);
const isRoutinesDrawerOpen = ref(false);
const isConnectorModalOpen = ref(false);
const isGroupModalOpen = ref(false);
const editingGroup = ref<GroupDto | null>(null);

const enabledConnectorCount = computed(
  () => props.state.connectors.filter((c) => c.enabled).length,
);
const enabledRoutineCount = computed(
  () => props.state.routines.filter((r) => r.enabled).length,
);

usePointerSheen(shellRootRef);

const activeRunMapRef = computed(() => props.state.activeRunBySessionId);
const { doneBySessionId, markManualStop } = useSessionDoneFeedback({
  activeRunBySessionId: activeRunMapRef,
  getSessionError: (sessionId) =>
    props.actionErrorBySessionId?.[sessionId]?.message ??
    props.state.chatErrorBySessionId[sessionId],
});

useDialogFocusTrap({
  containerRef: mobileDrawerRef,
  isOpen: isMobileDrawerOpen,
  onClose: () => {
    isMobileDrawerOpen.value = false;
  },
});

const botById = computed(() => new Map(props.state.bots.map((b) => [b.id, b])));
const activeBot = computed(
  () => props.state.bots.find((b) => b.id === props.state.selectedSessionId) ?? null,
);
const activeGroup = computed(
  () => props.state.groups.find((g) => g.id === props.state.selectedSessionId) ?? null,
);
const activeGroupMembers = computed<BotDto[]>(() =>
  (activeGroup.value?.memberBotIds ?? [])
    .map((id) => botById.value.get(id))
    .filter((b): b is BotDto => b !== undefined),
);
const activeMessages = computed(() =>
  props.state.selectedSessionId
    ? (props.state.messagesBySessionId[props.state.selectedSessionId] ?? [])
    : [],
);
const activeRun = computed(() =>
  props.state.selectedSessionId
    ? props.state.activeRunBySessionId[props.state.selectedSessionId]
    : undefined,
);
const activeChatError = computed(() =>
  props.state.selectedSessionId
    ? (props.state.chatErrorBySessionId[props.state.selectedSessionId] ?? null)
    : null,
);
const activeActionError = computed<ChatActionError | null>(() =>
  props.state.selectedSessionId
    ? (props.actionErrorBySessionId?.[props.state.selectedSessionId] ?? null)
    : null,
);

const activeSessionVisualState = computed<BotVisualState>(() => {
  const sessionId = props.state.selectedSessionId;
  return resolveRunVisualState(
    activeRun.value,
    activeActionError.value?.message ?? activeChatError.value,
    sessionId ? Boolean(doneBySessionId.value[sessionId]) : false,
  );
});

const sessionVisualStatesById = computed(() =>
  buildSessionVisualStates({
    sessionIds: [
      ...props.state.bots.map((b) => b.id),
      ...props.state.groups.map((g) => g.id),
    ],
    activeRunBySessionId: props.state.activeRunBySessionId,
    chatErrorBySessionId: props.state.chatErrorBySessionId,
    actionErrorBySessionId: props.actionErrorBySessionId,
    doneBySessionId: doneBySessionId.value,
  }),
);

const activeBotIdBySessionId = computed(() =>
  buildActiveBotIdBySessionId(props.state.activeRunBySessionId),
);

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
  markManualStop(props.state.selectedSessionId);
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

function handleRetryActionError(): void {
  if (!props.state.selectedSessionId) return;
  emit('retryActionError', props.state.selectedSessionId);
}

function handleDismissActionError(): void {
  if (!props.state.selectedSessionId) return;
  emit('dismissActionError', props.state.selectedSessionId);
}

function closeAllOverlays(): void {
  isMobileDrawerOpen.value = false;
  isProfileDrawerOpen.value = false;
  isSettingsDrawerOpen.value = false;
  isRoutinesDrawerOpen.value = false;
  isConnectorModalOpen.value = false;
  if (!props.isSavingGroup) {
    isGroupModalOpen.value = false;
    editingGroup.value = null;
  }
}

function toggleMobileDrawer(): void {
  const nextOpen = !isMobileDrawerOpen.value;
  closeAllOverlays();
  isMobileDrawerOpen.value = nextOpen;
}

function toggleProfileDrawer(): void {
  const nextOpen = !isProfileDrawerOpen.value;
  closeAllOverlays();
  isProfileDrawerOpen.value = nextOpen;
  if (nextOpen && activeBot.value) {
    emit('refreshMemories', { scope: 'bot', botId: activeBot.value.id });
  }
}

function toggleSettingsDrawer(): void {
  const nextOpen = !isSettingsDrawerOpen.value;
  closeAllOverlays();
  isSettingsDrawerOpen.value = nextOpen;
  if (nextOpen) {
    emit('refreshMemories', { scope: 'user' });
  }
}

function openConnectorsModal(): void {
  closeAllOverlays();
  isConnectorModalOpen.value = true;
}

function openRoutinesDrawer(): void {
  closeAllOverlays();
  isRoutinesDrawerOpen.value = true;
  emit('refreshRoutines');
}

function toggleRoutinesDrawer(): void {
  if (isRoutinesDrawerOpen.value) {
    isRoutinesDrawerOpen.value = false;
    return;
  }
  openRoutinesDrawer();
}

function handleJumpToRoutineTarget(sessionId: string): void {
  isRoutinesDrawerOpen.value = false;
  handleSelectSession(sessionId);
}

const activeInlineConnectorSetup = computed(() => {
  const setup = props.state.pendingConnectorSetup;
  if (!setup) return null;
  if (activeGroup.value) return setup;
  return activeBot.value?.id === setup.botId ? setup : null;
});

async function handleInlineConnectorSave(
  payload: InlineConnectorSavePayload,
): Promise<boolean> {
  if (props.saveInlineConnector) {
    return props.saveInlineConnector(payload);
  }
  emit('createConnector', payload);
  return true;
}

function openCreateGroupModal(): void {
  emit('clearGroupError');
  closeAllOverlays();
  editingGroup.value = null;
  isGroupModalOpen.value = true;
}

function openEditGroupModal(group: GroupDto): void {
  emit('clearGroupError');
  closeAllOverlays();
  editingGroup.value = group;
  isGroupModalOpen.value = true;
}

function forceCloseGroupModal(): void {
  emit('clearGroupError');
  isGroupModalOpen.value = false;
  editingGroup.value = null;
}

function closeGroupModal(): void {
  if (props.isSavingGroup) return;
  forceCloseGroupModal();
}

function handleGroupSubmit(payload: {
  groupId?: string;
  name: string;
  description: string;
  memberBotIds: string[];
}): void {
  if (props.isSavingGroup) return;
  if (payload.groupId) {
    emit('updateGroup', {
      groupId: payload.groupId,
      name: payload.name,
      description: payload.description,
      memberBotIds: payload.memberBotIds,
      onSuccess: forceCloseGroupModal,
    });
  } else {
    emit('createGroup', {
      name: payload.name,
      description: payload.description,
      memberBotIds: payload.memberBotIds,
      onSuccess: forceCloseGroupModal,
    });
  }
}

function handleGroupDelete(groupId: string): void {
  if (props.isSavingGroup) return;
  emit('deleteGroup', {
    groupId,
    onSuccess: forceCloseGroupModal,
  });
}
</script>

<template>
  <div
    ref="shellRootRef"
    class="relative h-dvh w-full overflow-hidden flex bg-canvas text-ink"
  >
    <!-- Atmospheric Ambient Orbs (Refracted through Liquid Glass) -->
    <div class="ambient-backdrop" aria-hidden="true">
      <div class="ambient-orb ambient-orb-1" />
      <div class="ambient-orb ambient-orb-2" />
      <div class="ambient-orb ambient-orb-3" />
    </div>

    <!-- Desktop Floating Liquid Glass Sidebar (GPU transform-only collapse, zero reflow) -->
    <aside
      data-testid="desktop-sidebar"
      :data-collapsed="isDesktopSidebarCollapsed ? 'true' : 'false'"
      :inert="isDesktopSidebarCollapsed ? true : undefined"
      :aria-hidden="isDesktopSidebarCollapsed ? 'true' : undefined"
      class="hidden md:flex md:fixed md:inset-y-0 md:left-0 md:z-20 md:w-[280px] md:p-3.5 md:pr-0 flex-col will-change-transform transition-[transform,opacity] duration-300 ease-liquid"
      :class="
        isDesktopSidebarCollapsed
          ? '-translate-x-full opacity-0 pointer-events-none'
          : 'translate-x-0 opacity-100'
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
          :connector-count="enabledConnectorCount"
          :routine-count="enabledRoutineCount"
          @select-session="handleSelectSession"
          @create-group="openCreateGroupModal"
          @edit-group="openEditGroupModal"
          @open-connectors="openConnectorsModal"
          @open-routines="toggleRoutinesDrawer"
          @open-settings="toggleSettingsDrawer"
          @logout="emit('logout')"
        />
      </div>
    </aside>

    <!-- Mobile Slide-Over Liquid Glass Drawer -->
    <Transition name="bots-backdrop">
      <div
        v-if="isMobileDrawerOpen"
        data-testid="mobile-drawer-backdrop"
        class="fixed inset-0 z-40 bg-black/35 backdrop-blur-xs md:hidden"
        @click="isMobileDrawerOpen = false"
      />
    </Transition>
    <aside
      ref="mobileDrawerRef"
      role="dialog"
      aria-modal="true"
      aria-label="导航栏"
      tabindex="-1"
      data-testid="mobile-drawer"
      :data-open="isMobileDrawerOpen ? 'true' : 'false'"
      :inert="!isMobileDrawerOpen ? true : undefined"
      :aria-hidden="!isMobileDrawerOpen ? 'true' : undefined"
      class="fixed inset-y-2.5 left-2.5 z-50 w-[280px] max-w-[calc(100vw-1.25rem)] liquid-glass-strong rounded-sheet overflow-hidden transform transition-[transform,visibility] duration-300 ease-liquid md:hidden pt-[env(safe-area-inset-top)] focus:outline-none"
      :class="
        isMobileDrawerOpen
          ? 'translate-x-0 visible'
          : '-translate-x-[calc(100%+1.5rem)] invisible pointer-events-none'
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
        :connector-count="enabledConnectorCount"
        :routine-count="enabledRoutineCount"
        :show-close-button="true"
        @select-session="handleSelectSession"
        @create-group="openCreateGroupModal"
        @edit-group="openEditGroupModal"
        @open-connectors="openConnectorsModal"
        @open-routines="toggleRoutinesDrawer"
        @open-settings="toggleSettingsDrawer"
        @logout="emit('logout')"
        @close-drawer="isMobileDrawerOpen = false"
      />
    </aside>

    <!-- Main Stage -->
    <main
      class="relative z-10 flex-1 min-w-0 flex flex-col h-full stage-veil"
      :class="isDesktopSidebarCollapsed ? 'md:pl-0' : 'md:pl-[280px]'"
    >
      <AppTopBar
        :active-bot="activeBot"
        :active-group="activeGroup"
        :active-group-members="activeGroupMembers"
        :active-run-bot-id="activeRun?.botId ?? null"
        :active-session-visual-state="activeSessionVisualState"
        :is-desktop-sidebar-collapsed="isDesktopSidebarCollapsed"
        :is-context-drawer-open="isProfileDrawerOpen"
        @toggle-mobile-drawer="toggleMobileDrawer"
        @toggle-desktop-sidebar="
          isDesktopSidebarCollapsed = !isDesktopSidebarCollapsed
        "
        @open-presence="toggleProfileDrawer"
      />

      <!-- Streaming Chat Stage -->
      <ChatStage
        :bot="activeBot"
        :group="activeGroup"
        :group-members="activeGroupMembers"
        :messages="activeMessages"
        :active-run="activeRun"
        :visual-state="activeSessionVisualState"
        :chat-error="activeChatError"
        :action-error="activeActionError"
        :ws-status="props.state.wsStatus"
        :pending-approval-ids="props.pendingApprovalIds"
        :approval-errors="props.approvalErrors"
        :upload-attachment="props.uploadAttachment"
        :fetch-attachment-blob="props.fetchAttachmentBlob"
        @send-message="handleSendMessage"
        @stop-run="handleStopRun"
        @resolve-approval="handleResolveApproval"
        @retry-action-error="handleRetryActionError"
        @dismiss-action-error="handleDismissActionError"
      >
        <template #inline-card>
          <ConnectorSetupCard
            v-if="activeInlineConnectorSetup"
            :setup="activeInlineConnectorSetup"
            :error="props.connectorError"
            :oauth-result="props.state.lastConnectorOAuthResult"
            :test-connector="props.testConnector"
            :startOAuth="props.startConnectorOAuth"
            :on-save="handleInlineConnectorSave"
            @dismiss="emit('clearPendingConnectorSetup')"
          />
        </template>
      </ChatStage>
    </main>

    <!-- Session Context Drawer (Single Bot Profile or Group Context) -->
    <ProfileDrawer
      :bot="activeBot"
      :group="activeGroup"
      :group-members="activeGroupMembers"
      :connectors="props.state.connectors"
      :routines="props.state.routines"
      :bot-memories="activeBot ? (props.state.botMemoriesByBotId[activeBot.id] ?? []) : []"
      :memory-error="props.memoryError"
      :deleting-memory-ids="props.deletingMemoryIds"
      :open="isProfileDrawerOpen"
      :execution-target-status="props.state.executionTargetStatus"
      @close="isProfileDrawerOpen = false"
      @edit-group="openEditGroupModal"
      @select-session="handleSelectSession"
      @open-routines="openRoutinesDrawer"
      @delete-bot-memory="(id) => activeBot && emit('deleteMemory', { scope: 'bot', botId: activeBot.id, memoryId: id })"
    />

    <!-- Global Routines Drawer -->
    <RoutinesDrawer
      :open="isRoutinesDrawerOpen"
      :routines="props.state.routines"
      :bots="props.state.bots"
      :groups="props.state.groups"
      :error="props.routineUi?.error ?? null"
      :busy-ids="props.routineUi?.busyIds"
      :run-feedback-by-id="props.routineUi?.runFeedbackById"
      :rotated-webhook="props.state.rotatedRoutineWebhook"
      @close="isRoutinesDrawerOpen = false"
      @toggle-routine="(id, enabled) => emit('toggleRoutine', id, enabled)"
      @run-routine-now="(id) => emit('runRoutineNow', id)"
      @rotate-routine-webhook="(id) => emit('rotateRoutineWebhook', id)"
      @dismiss-rotated-webhook="emit('dismissRotatedWebhook')"
      @delete-routine="(id) => emit('deleteRoutine', id)"
      @jump-to-target="handleJumpToRoutineTarget"
    />

    <!-- Global Account, Desktop Machines & Appearance Drawer -->
    <AccountSettingsDrawer
      :open="isSettingsDrawerOpen"
      :user="props.state.user"
      :ws-status="props.state.wsStatus"
      :machines="props.state.machines"
      :machine-error="props.machineError"
      :user-memories="props.state.userMemories"
      :memory-error="props.memoryError"
      :deleting-memory-ids="props.deletingMemoryIds"
      @close="isSettingsDrawerOpen = false"
      @toggle-machine-remote-use="(id, enabled) => emit('toggleMachineRemoteUse', id, enabled)"
      @remove-machine="(id) => emit('removeMachine', id)"
      @delete-user-memory="(id) => emit('deleteMemory', { scope: 'user', memoryId: id })"
      @logout="emit('logout')"
    />

    <!-- External MCP Connectors Modal -->
    <ConnectorModal
      :open="isConnectorModalOpen"
      :connectors="props.state.connectors"
      :error="props.connectorError"
      :test-connector="props.testConnector"
      :startOAuth="props.startConnectorOAuth"
      :revokeOAuth="props.revokeConnectorOAuth"
      @close="isConnectorModalOpen = false"
      @create-connector="(p) => emit('createConnector', p)"
      @update-connector="(p) => emit('updateConnector', p)"
      @delete-connector="(id) => emit('deleteConnector', id)"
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
