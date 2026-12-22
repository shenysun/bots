<script setup lang="ts">
import { computed, ref } from 'vue';
import type {
  ClientState,
  FetchAttachmentBlobResult,
  UploadAttachmentOptions,
} from '@bots/client-core';
import type {
  ArtifactDetailDto,
  ArtifactSummaryDto,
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
import { useArtifactPreview } from '../composables/useArtifactPreview.js';
import { usePointerSheen } from '../composables/usePointerSheen.js';
import { useSessionDoneFeedback } from '../composables/useSessionDoneFeedback.js';
import {
  resolveRunVisualState,
  type BotVisualState,
} from '../utils/botVisualState.js';
import AppShellOverlays from './AppShellOverlays.vue';
import AppShellSidebar from './AppShellSidebar.vue';
import AppTopBar from './AppTopBar.vue';
import AppShellArtifactPanel from './AppShellArtifactPanel.vue';
import ArtifactDeleteDialog from './ArtifactDeleteDialog.vue';
import ChatStage, {
  type ChatActionError,
  type SendMessagePayload,
} from './ChatStage.vue';
import ConnectorSetupCard, {
  type InlineConnectorSavePayload,
} from './ConnectorSetupCard.vue';
import ProfileDrawer from './ProfileDrawer.vue';

const props = defineProps<{
  state: ClientState;
  machineError?: string | null;
  connectorError?: string | null;
  memoryError?: string | null;
  deletingMemoryIds?: Readonly<Record<string, boolean>>;
  testConnector?: (input: { connectorId: string } | { transport?: McpConnectorTransport; url: string; headers?: Record<string, string> }) => Promise<ConnectorsTestResult>;
  startConnectorOAuth?: (input: ConnectorsOAuthStartParams) => Promise<ConnectorsOAuthStartResult>;
  revokeConnectorOAuth?: (connectorId: string) => Promise<void>;
  saveInlineConnector?: (payload: InlineConnectorSavePayload) => Promise<boolean>;
  saveConnectorUpdate?: (payload: { connectorId: string; name?: string; transport?: McpConnectorTransport; url?: string; headers?: Record<string, string>; approvalMode?: McpConnectorApprovalMode; enabled?: boolean }) => Promise<boolean>;
  groupError?: string | null;
  isSavingGroup?: boolean;
  pendingApprovalIds?: Readonly<Record<string, boolean>>;
  approvalErrors?: Readonly<Record<string, string | undefined>>;
  actionErrorBySessionId?: Readonly<Record<string, ChatActionError | undefined>>;
  uploadAttachment?: (file: Blob, options?: UploadAttachmentOptions) => Promise<AttachmentDto>;
  fetchAttachmentBlob?: (urlOrId: string, options?: { signal?: AbortSignal }) => Promise<FetchAttachmentBlobResult>;
  getArtifact?: (artifactId: string, version?: number) => Promise<ArtifactDetailDto>;
  pinArtifact?: (artifactId: string, pinned: boolean) => Promise<ArtifactSummaryDto>;
  deleteArtifact?: (artifactId: string) => Promise<void>;
}>();

const emit = defineEmits<{
  selectSession: [sessionId: string];
  sendMessage: [sessionId: string, payload: SendMessagePayload];
  stopRun: [sessionId: string];
  interruptAndSend: [sessionId: string];
  resolveApproval: [
    payload: {
      sessionId: string;
      runId: string;
      approvalId: string;
      decision: ExecutionApprovalDecision;
    },
  ];
  retryActionError: [sessionId: string];
  dismissActionError: [sessionId: string];
  createGroup: [payload: { name: string; description: string; memberBotIds: string[]; onSuccess?: () => void }];
  updateGroup: [payload: { groupId: string; name: string; description: string; memberBotIds: string[]; onSuccess?: () => void }];
  deleteGroup: [payload: { groupId: string; onSuccess?: () => void }];
  clearGroupError: [];
  toggleMachineRemoteUse: [machineId: string, enabled: boolean];
  removeMachine: [machineId: string];
  createConnector: [payload: { name: string; slug?: string; transport?: McpConnectorTransport; url: string; headers?: Record<string, string>; approvalMode: McpConnectorApprovalMode; mountBotId?: string }];
  updateConnector: [payload: { connectorId: string; name?: string; transport?: McpConnectorTransport; url?: string; headers?: Record<string, string>; approvalMode?: McpConnectorApprovalMode; enabled?: boolean; onSuccess?: () => void }];
  deleteConnector: [connectorId: string];
  clearPendingConnectorSetup: [];
  refreshMemories: [payload: { scope: MemoryScope; botId?: string }];
  deleteMemory: [payload: { scope: MemoryScope; memoryId: string; botId?: string }];
  logout: [];
}>();

const shellRootRef = ref<HTMLElement | null>(null);
const isMobileDrawerOpen = ref(false);
const isDesktopSidebarCollapsed = ref(false);
const isProfileDrawerOpen = ref(false);
const isSettingsDrawerOpen = ref(false);
const isConnectorModalOpen = ref(false);
const isGroupModalOpen = ref(false);
const editingGroup = ref<GroupDto | null>(null);
const userSendCount = ref(0);

const enabledConnectorCount = computed(
  () => props.state.connectors.filter((c) => c.enabled).length,
);

const artifactPreview = useArtifactPreview({
  state: computed(() => props.state),
  getArtifact: (id, version) =>
    props.getArtifact
      ? props.getArtifact(id, version)
      : Promise.reject(new Error('Artifact not found')),
  pinArtifact: (id, pinned) =>
    props.pinArtifact
      ? props.pinArtifact(id, pinned)
      : Promise.reject(new Error('Pin not supported')),
  deleteArtifact: (id) =>
    props.deleteArtifact
      ? props.deleteArtifact(id)
      : Promise.reject(new Error('Delete not supported')),
  onWillOpen: () => {
    isProfileDrawerOpen.value = false;
  },
  onSelectSession: (sessionId) => emit('selectSession', sessionId),
});

usePointerSheen(shellRootRef);

const activeRunMapRef = computed(() => props.state.activeRunBySessionId);
const { doneBySessionId, markManualStop } = useSessionDoneFeedback({
  activeRunBySessionId: activeRunMapRef,
  getSessionError: (sessionId) =>
    props.actionErrorBySessionId?.[sessionId]?.message ??
    props.state.chatErrorBySessionId[sessionId],
});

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

const activePendingMessage = computed(() => {
  if (!props.state.selectedSessionId) return null;
  return (
    props.state.pendingMessageBySessionId[props.state.selectedSessionId] ?? null
  );
});

const activeChatError = computed(() => {
  if (!props.state.selectedSessionId) return null;
  return props.state.chatErrorBySessionId[props.state.selectedSessionId] ?? null;
});

const activeActionError = computed<ChatActionError | null>(() => {
  if (!props.state.selectedSessionId) return null;
  return props.actionErrorBySessionId?.[props.state.selectedSessionId] ?? null;
});

const activeSessionVisualState = computed<BotVisualState>(() => {
  const sessionId = props.state.selectedSessionId;
  return resolveRunVisualState(
    activeRun.value,
    activeActionError.value?.message ?? activeChatError.value,
    sessionId ? Boolean(doneBySessionId.value[sessionId]) : false,
  );
});

const sessionVisualStatesById = computed<
  Readonly<Record<string, BotVisualState>>
>(() => {
  const result: Record<string, BotVisualState> = {};
  for (const bot of props.state.bots) {
    result[bot.id] = resolveRunVisualState(
      props.state.activeRunBySessionId[bot.id],
      props.actionErrorBySessionId?.[bot.id]?.message ??
        props.state.chatErrorBySessionId[bot.id],
      Boolean(doneBySessionId.value[bot.id]),
    );
  }
  for (const group of props.state.groups) {
    result[group.id] = resolveRunVisualState(
      props.state.activeRunBySessionId[group.id],
      props.actionErrorBySessionId?.[group.id]?.message ??
        props.state.chatErrorBySessionId[group.id],
      Boolean(doneBySessionId.value[group.id]),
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
  if (artifactPreview.mode.value === 'full') {
    artifactPreview.closePreview();
  }
  emit('selectSession', sessionId);
  isMobileDrawerOpen.value = false;
}

function handleSelectSpace(artifactId: string): void {
  artifactPreview.openSpace(artifactId);
  isMobileDrawerOpen.value = false;
}

function handleOpenSidebarFromSpace(): void {
  if (isDesktopSidebarCollapsed.value) {
    isDesktopSidebarCollapsed.value = false;
  } else {
    toggleMobileDrawer();
  }
}

function handleSendMessage(payload: SendMessagePayload): void {
  if (!props.state.selectedSessionId) return;
  userSendCount.value += 1;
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
  if (props.state.selectedSessionId) emit('retryActionError', props.state.selectedSessionId);
}
function handleDismissActionError(): void {
  if (props.state.selectedSessionId) emit('dismissActionError', props.state.selectedSessionId);
}

function closeAllOverlays(): void {
  isMobileDrawerOpen.value = false;
  isProfileDrawerOpen.value = false;
  isSettingsDrawerOpen.value = false;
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
  if (nextOpen) {
    artifactPreview.closePreview();
  }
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

    <!-- Desktop & Mobile Sidebar -->
    <AppShellSidebar
      :state="props.state"
      :is-desktop-collapsed="isDesktopSidebarCollapsed"
      :is-mobile-open="isMobileDrawerOpen"
      :active-space-id="artifactPreview.activeSpaceId.value"
      :session-visual-states-by-id="sessionVisualStatesById"
      :active-bot-id-by-session-id="activeBotIdBySessionId"
      :connector-count="enabledConnectorCount"
      @select-session="handleSelectSession"
      @select-space="handleSelectSpace"
      @create-group="openCreateGroupModal"
      @edit-group="openEditGroupModal"
      @open-connectors="openConnectorsModal"
      @open-settings="toggleSettingsDrawer"
      @logout="emit('logout')"
      @close-mobile="isMobileDrawerOpen = false"
    />

    <!-- Main Stage -->
    <main
      class="relative z-10 flex-1 min-w-0 flex flex-col h-full stage-veil"
      :class="isDesktopSidebarCollapsed ? 'md:pl-0' : 'md:pl-[280px]'"
    >
      <AppShellArtifactPanel
        v-if="artifactPreview.activeSpaceId.value !== null"
        mode="full"
        :preview="artifactPreview"
        :show-sidebar-toggle="isDesktopSidebarCollapsed || isMobileDrawerOpen === false"
        @open-sidebar="handleOpenSidebarFromSpace"
      />

      <template v-else>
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
        :all-bots="props.state.bots"
        :all-groups="props.state.groups"
        :messages="activeMessages"
        :active-run="activeRun"
        :pending-message="activePendingMessage"
        :visual-state="activeSessionVisualState"
        :chat-error="activeChatError"
        :action-error="activeActionError"
        :ws-status="props.state.wsStatus"
        :pending-approval-ids="props.pendingApprovalIds"
        :approval-errors="props.approvalErrors"
        :upload-attachment="props.uploadAttachment"
        :fetch-attachment-blob="props.fetchAttachmentBlob"
        :active-artifact-id="artifactPreview.isOpen.value ? artifactPreview.activeArtifactId.value : null"
        :active-artifact-version="artifactPreview.isOpen.value ? artifactPreview.activeVersion.value : null"
        @send-message="handleSendMessage"
        @stop-run="handleStopRun"
        @interrupt-and-send="() => props.state.selectedSessionId && emit('interruptAndSend', props.state.selectedSessionId)"
        @select-session="handleSelectSession"
        @resolve-approval="handleResolveApproval"
        @retry-action-error="handleRetryActionError"
        @dismiss-action-error="handleDismissActionError"
        @open-artifact="artifactPreview.openArtifact"
      >
        <template #inline-card>
          <ConnectorSetupCard
            v-if="activeInlineConnectorSetup"
            :setup="activeInlineConnectorSetup"
            :error="props.connectorError"
            :oauth-result="props.state.lastConnectorOAuthResult"
            :dismiss-signal="userSendCount"
            :test-connector="props.testConnector"
            :startOAuth="props.startConnectorOAuth"
            :on-save="handleInlineConnectorSave"
            @dismiss="emit('clearPendingConnectorSetup')"
          />
        </template>
      </ChatStage>
      </template>
    </main>

    <!-- Sandboxed Artifact Split-Screen Preview (Desktop md+) / Full-Screen Sheet (Mobile < md) -->
    <AppShellArtifactPanel
      v-if="artifactPreview.isOpen.value && artifactPreview.mode.value === 'split'"
      mode="split"
      :preview="artifactPreview"
    />

    <ArtifactDeleteDialog
      :artifact="artifactPreview.deleteCandidate.value"
      :deleting="artifactPreview.deleting.value"
      :error="artifactPreview.deleteError.value"
      @cancel="artifactPreview.cancelDelete()"
      @confirm="artifactPreview.confirmDelete()"
    />

    <!-- Session Context Drawer (Single Bot Profile or Group Context) -->
    <ProfileDrawer
      :bot="activeBot"
      :group="activeGroup"
      :group-members="activeGroupMembers"
      :connectors="props.state.connectors"
      :bot-memories="activeBot ? (props.state.botMemoriesByBotId[activeBot.id] ?? []) : []"
      :memory-error="props.memoryError"
      :deleting-memory-ids="props.deletingMemoryIds"
      :open="isProfileDrawerOpen"
      :execution-target-status="props.state.executionTargetStatus"
      @close="isProfileDrawerOpen = false"
      @edit-group="openEditGroupModal"
      @select-session="handleSelectSession"
      @delete-bot-memory="(id) => activeBot && emit('deleteMemory', { scope: 'bot', botId: activeBot.id, memoryId: id })"
    />

    <!-- Global Overlays (Account Settings, Connectors, Group Modal) -->
    <AppShellOverlays
      :state="props.state"
      :is-settings-drawer-open="isSettingsDrawerOpen"
      :is-connector-modal-open="isConnectorModalOpen"
      :is-group-modal-open="isGroupModalOpen"
      :editing-group="editingGroup"
      :machine-error="props.machineError"
      :connector-error="props.connectorError"
      :memory-error="props.memoryError"
      :deleting-memory-ids="props.deletingMemoryIds"
      :group-error="props.groupError"
      :is-saving-group="props.isSavingGroup"
      :test-connector="props.testConnector"
      :save-connector-update="props.saveConnectorUpdate"
      :start-connector-o-auth="props.startConnectorOAuth"
      :revoke-connector-o-auth="props.revokeConnectorOAuth"
      @close-settings="isSettingsDrawerOpen = false"
      @close-connectors="isConnectorModalOpen = false"
      @close-group="closeGroupModal"
      @toggle-machine-remote-use="(id, enabled) => emit('toggleMachineRemoteUse', id, enabled)"
      @remove-machine="(id) => emit('removeMachine', id)"
      @create-connector="(p) => emit('createConnector', p)"
      @update-connector="(p) => emit('updateConnector', p)"
      @delete-connector="(id) => emit('deleteConnector', id)"
      @delete-memory="(p) => emit('deleteMemory', p)"
      @submit-group="handleGroupSubmit"
      @delete-group="handleGroupDelete"
      @logout="emit('logout')"
    />
  </div>
</template>
