<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { hasSettledMessages } from '@bots/client-core';
import type { BotDto } from '@bots/protocol';
import { useAppShellArtifactStage } from '../composables/useAppShellArtifactStage.js';
import { useAppShellOverlays } from '../composables/useAppShellOverlays.js';
import { useBrowserLiveView } from '../composables/useBrowserLiveView.js';
import { useGroupModalActions } from '../composables/useGroupModalActions.js';
import { usePointerSheen } from '../composables/usePointerSheen.js';
import { useSessionDoneFeedback } from '../composables/useSessionDoneFeedback.js';
import {
  buildActiveBotIdBySessionId, buildSessionVisualStates,
  resolveRunVisualState, type BotVisualState,
} from '../utils/botVisualState.js';
import { buildComposerSlashContext } from '../utils/slashCommands.js';
import type { AppShellEmits, AppShellProps } from './app-shell-types.js';
import AppShellArtifactPanel from './AppShellArtifactPanel.vue';
import AppShellOverlays from './AppShellOverlays.vue';
import AppShellSidebar from './AppShellSidebar.vue';
import AppTopBar from './AppTopBar.vue';
import ArtifactDeleteDialog from './ArtifactDeleteDialog.vue';
import ArtifactGalleryView from './ArtifactGalleryView.vue';
import ArtifactShareDialog from './ArtifactShareDialog.vue';
import BrowserLiveViewPanel from './BrowserLiveViewPanel.vue';
import ChatStage, { type ChatActionError, type SendMessagePayload } from './ChatStage.vue';
import ConnectorSetupCard, { type InlineConnectorSavePayload } from './ConnectorSetupCard.vue';
import ProfileDrawer from './ProfileDrawer.vue';

const props = defineProps<AppShellProps>();
const emit = defineEmits<AppShellEmits>();

const shellRootRef = ref<HTMLElement | null>(null);
const isDesktopSidebarCollapsed = ref(false);
const userSendCount = ref(0);
const pendingHighlight = ref<{ sessionId: string; messageId: string } | null>(null);
const activeHighlightMessageId = computed(() =>
  pendingHighlight.value?.sessionId === props.state.selectedSessionId
    ? pendingHighlight.value.messageId
    : null,
);

const enabledConnectorCount = computed(() => props.state.connectors.filter((c) => c.enabled).length);
const enabledRoutineCount = computed(() => props.state.routines.filter((r) => r.enabled).length);
const attentionCount = computed(() => props.state.attentionItems.length);

usePointerSheen(shellRootRef);

const activeRunMapRef = computed(() => props.state.activeRunBySessionId);
const { doneBySessionId, markManualStop } = useSessionDoneFeedback({
  activeRunBySessionId: activeRunMapRef,
  getSessionError: (sessionId) =>
    props.actionErrorBySessionId?.[sessionId]?.message ??
    props.state.chatErrorBySessionId[sessionId],
});

const botById = computed(() => new Map(props.state.bots.map((b) => [b.id, b])));
const activeBot = computed(() => props.state.bots.find((b) => b.id === props.state.selectedSessionId) ?? null);
const activeGroup = computed(() => props.state.groups.find((g) => g.id === props.state.selectedSessionId) ?? null);
const activeGroupMembers = computed<BotDto[]>(() =>
  (activeGroup.value?.memberBotIds ?? [])
    .map((id) => botById.value.get(id))
    .filter((b): b is BotDto => b !== undefined),
);
const slashContext = computed(() => buildComposerSlashContext(props.state, activeBot.value, activeGroupMembers.value));
const activeMessages = computed(() =>
  props.state.selectedSessionId ? (props.state.messagesBySessionId[props.state.selectedSessionId] ?? []) : [],
);
const canSaveAsSkill = computed(() => hasSettledMessages(props.state, props.state.selectedSessionId));
const activeRun = computed(() =>
  props.state.selectedSessionId ? props.state.activeRunBySessionId[props.state.selectedSessionId] : undefined,
);
const activePendingMessage = computed(() =>
  props.state.selectedSessionId ? (props.state.pendingMessageBySessionId[props.state.selectedSessionId] ?? null) : null,
);
const activeChatError = computed(() =>
  props.state.selectedSessionId ? (props.state.chatErrorBySessionId[props.state.selectedSessionId] ?? null) : null,
);
const activeActionError = computed<ChatActionError | null>(() =>
  props.state.selectedSessionId ? (props.actionErrorBySessionId?.[props.state.selectedSessionId] ?? null) : null,
);

const overlays = useAppShellOverlays({
  activeBot,
  isSavingGroup: () => Boolean(props.isSavingGroup),
  onClearGroupError: () => emit('clearGroupError'),
  onRefreshBotMemories: (botId) => emit('refreshMemories', { scope: 'bot', botId }),
  onRefreshUserMemories: () => emit('refreshMemories', { scope: 'user' }),
  onRefreshRoutines: () => emit('refreshRoutines'),
  onRefreshActivity: () => emit('refreshActivity'),
  onRefreshSkills: () => emit('refreshSkills'),
  onRefreshSecrets: () => void props.secretsUi?.refreshSecrets?.(),
  onProfileWillOpen: () => artifactPreview.closePreview(),
});

watch(() => activeBot.value?.id, (botId, prevBotId) => {
  if (overlays.isProfileDrawerOpen.value && botId && botId !== prevBotId) {
    emit('refreshMemories', { scope: 'bot', botId });
  }
});

const updateBotMemoryHandler = computed(() => {
  const botId = activeBot.value?.id;
  const update = props.updateMemory;
  return botId && update
    ? (memoryId: string, content: string) => update({ scope: 'bot', botId, memoryId, content })
    : undefined;
});

const artifactStage = useAppShellArtifactStage({
  props,
  onCloseProfileDrawer: () => {
    overlays.isProfileDrawerOpen.value = false;
  },
  onCloseMobileDrawer: () => {
    overlays.isMobileDrawerOpen.value = false;
  },
  onSelectSession: (sessionId, preserveHighlight = false) => {
    if (!preserveHighlight) pendingHighlight.value = null;
    emit('selectSession', sessionId);
  },
});
const artifactPreview = artifactStage.preview;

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

function handleSelectSearchHit(payload: { sessionId: string; messageId: string }): void {
  pendingHighlight.value = payload;
  artifactStage.selectSession(payload.sessionId, true);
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

const { handleGroupSubmit, handleGroupDelete } = useGroupModalActions({
  isSavingGroup: () => Boolean(props.isSavingGroup),
  onCreateGroup: (p) => emit('createGroup', p),
  onUpdateGroup: (p) => emit('updateGroup', p),
  onDeleteGroup: (p) => emit('deleteGroup', p),
  onSuccess: overlays.forceCloseGroupModal,
});

const liveView = useBrowserLiveView({
  getSelectedSessionId: () => props.state.selectedSessionId,
  openBrowserLive: props.openBrowserLive,
  resolveBrowserLiveWsUrl: props.resolveBrowserLiveWsUrl,
});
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
      :is-mobile-open="overlays.isMobileDrawerOpen.value"
      :active-space-id="artifactPreview.activeSpaceId.value"
      :is-gallery-open="artifactStage.isGalleryOpen.value"
      :session-visual-states-by-id="sessionVisualStatesById"
      :active-bot-id-by-session-id="activeBotIdBySessionId"
      :connector-count="enabledConnectorCount"
      :routine-count="enabledRoutineCount"
      :attention-count="attentionCount"
      :search-sessions="props.searchSessions"
      @select-session="artifactStage.selectSession"
      @select-search-hit="handleSelectSearchHit"
      @select-space="artifactStage.selectSpace"
      @open-artifact-gallery="artifactStage.openGallery"
      @create-group="overlays.openCreateGroupModal"
      @edit-group="overlays.openEditGroupModal"
      @archive-session="(id, archived) => emit('archiveSession', id, archived)"
      @open-marketplace="overlays.openMarketplaceModal"
      @open-connectors="overlays.openConnectorsModal"
      @open-routines="overlays.toggleRoutinesDrawer"
      @open-activity="overlays.toggleActivityDrawer"
      @open-settings="overlays.toggleSettingsDrawer"
      @logout="emit('logout')"
      @close-mobile="overlays.isMobileDrawerOpen.value = false"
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
        :show-sidebar-toggle="isDesktopSidebarCollapsed"
        :annotation-disabled="artifactStage.isAnnotationAttachDisabled.value"
        :annotation-notice="artifactStage.annotationNotice.value"
        @open-sidebar="isDesktopSidebarCollapsed = false"
        @toggle-mobile-drawer="overlays.toggleMobileDrawer"
        @attach-annotation="artifactStage.attachAnnotation"
      />

      <ArtifactGalleryView
        v-else-if="artifactStage.isGalleryOpen.value"
        :artifacts="props.state.artifacts"
        :artifact-revisions-by-key="props.state.artifactRevisionsByKey"
        :bots="props.state.bots"
        :groups="props.state.groups"
        :get-artifact="props.getArtifact"
        :show-sidebar-toggle="isDesktopSidebarCollapsed"
        :pinning-artifact-ids="artifactPreview.pinningArtifactIds.value"
        :action-error="artifactStage.galleryActionError.value"
        @open-sidebar="isDesktopSidebarCollapsed = false"
        @toggle-mobile-drawer="overlays.toggleMobileDrawer"
        @dismiss-action-error="artifactStage.dismissGalleryActionError()"
        @open-viewer="artifactStage.openGalleryViewer"
        @open-as-space="artifactStage.openGalleryAsSpace"
        @share="artifactStage.shareGalleryArtifact"
        @jump-to-source="artifactStage.jumpToGallerySource"
        @delete="artifactStage.deleteGalleryArtifact"
      />

      <template v-else>
      <AppTopBar
        :active-bot="activeBot"
        :active-group="activeGroup"
        :active-group-members="activeGroupMembers"
        :active-run-bot-id="activeRun?.botId ?? null"
        :active-session-visual-state="activeSessionVisualState"
        :is-desktop-sidebar-collapsed="isDesktopSidebarCollapsed"
        :is-context-drawer-open="overlays.isProfileDrawerOpen.value"
        :attention-count="attentionCount"
        :can-save-as-skill="canSaveAsSkill"
        @toggle-mobile-drawer="overlays.toggleMobileDrawer"
        @toggle-desktop-sidebar="isDesktopSidebarCollapsed = !isDesktopSidebarCollapsed"
        @open-presence="overlays.toggleProfileDrawer"
        @open-activity="overlays.toggleActivityDrawer"
        @open-skill-workshop="props.state.selectedSessionId && overlays.openSkillWorkshop(props.state.selectedSessionId)"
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
        :voice-stt-enabled="props.state.voiceSttEnabled"
        :transcribe-audio="props.transcribeAudio"
        :slash-context="slashContext"
        :annotations="artifactStage.activeSessionAnnotations.value"
        :focus-signal="artifactStage.composerFocusSignal.value"
        :active-artifact-id="artifactPreview.isOpen.value ? artifactPreview.activeArtifactId.value : null"
        :active-artifact-version="artifactPreview.isOpen.value ? artifactPreview.activeVersion.value : null"
        :highlight-message-id="activeHighlightMessageId"
        @send-message="handleSendMessage"
        @stop-run="handleStopRun"
        @interrupt-and-send="() => props.state.selectedSessionId && emit('interruptAndSend', props.state.selectedSessionId)"
        @remove-annotation="artifactStage.removeActiveSessionAnnotation"
        @clear-annotations="artifactStage.clearActiveSessionAnnotations"
        @select-session="artifactStage.selectSession"
        @archive-session="(id, archived) => emit('archiveSession', id, archived)"
        @resolve-approval="(p) => props.state.selectedSessionId && emit('resolveApproval', { sessionId: props.state.selectedSessionId, ...p })"
        @open-live-view="liveView.open"
        @retry-action-error="() => props.state.selectedSessionId && emit('retryActionError', props.state.selectedSessionId)"
        @dismiss-action-error="() => props.state.selectedSessionId && emit('dismissActionError', props.state.selectedSessionId)"
        @clear-highlight="pendingHighlight = null"
        @open-artifact="artifactStage.openArtifactFromChat"
      >
        <template #inline-card>
          <ConnectorSetupCard
            v-if="activeInlineConnectorSetup"
            :setup="activeInlineConnectorSetup"
            :error="props.connectorError"
            :oauth-result="props.state.lastConnectorOAuthResult"
            :oauth-providers-configured="props.state.oauthProvidersConfigured"
            :oauth-callback-origin="props.oauthCallbackOrigin"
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

    <!-- Sandboxed Artifact Split-Screen Preview / Centered Modal Viewer -->
    <AppShellArtifactPanel
      v-if="artifactPreview.isOpen.value && artifactPreview.mode.value !== 'full'"
      :mode="artifactPreview.mode.value"
      :preview="artifactPreview"
      :annotation-disabled="artifactStage.isAnnotationAttachDisabled.value"
      :annotation-notice="artifactStage.annotationNotice.value"
      @attach-annotation="artifactStage.attachAnnotation"
    />

    <BrowserLiveViewPanel
      v-if="liveView.isOpen.value"
      :status="liveView.status.value"
      :mode="liveView.mode.value"
      :frame-url="liveView.frameUrl.value"
      :frame-meta="liveView.frameMeta.value"
      :page-url="liveView.pageUrl.value"
      :page-title="liveView.pageTitle.value"
      :reason="liveView.reason.value"
      @close="liveView.close"
      @set-mode="liveView.setMode"
      @input="liveView.sendInput"
    />

    <ArtifactDeleteDialog
      :artifact="artifactPreview.deleteCandidate.value"
      :deleting="artifactPreview.deleting.value"
      :error="artifactPreview.deleteError.value"
      @cancel="artifactPreview.cancelDelete()"
      @confirm="artifactPreview.confirmDelete()"
    />

    <ArtifactShareDialog
      :artifact="artifactPreview.shareCandidate.value"
      :share="artifactPreview.shareInfo.value"
      :share-url="artifactPreview.shareUrl.value"
      :loading="artifactPreview.shareLoading.value"
      :busy="artifactPreview.shareBusy.value"
      :error="artifactPreview.shareError.value"
      @close="artifactPreview.closeShare()"
      @create="artifactPreview.createOrRotateShare()"
      @rotate="artifactPreview.createOrRotateShare()"
      @revoke="artifactPreview.revokeShare()"
    />

    <!-- Session Context Drawer (Single Bot Profile or Group Context) -->
    <ProfileDrawer
      :bot="activeBot"
      :group="activeGroup"
      :group-members="activeGroupMembers"
      :connectors="props.state.connectors"
      :secrets="props.state.secrets"
      :skills="props.state.skills"
      :routines="props.state.routines"
      :bot-memories="activeBot ? (props.state.botMemoriesByBotId[activeBot.id] ?? []) : []"
      :memory-error="props.memoryError"
      :deleting-memory-ids="props.deletingMemoryIds"
      :update-bot-memory="updateBotMemoryHandler"
      :open="overlays.isProfileDrawerOpen.value"
      :can-save-as-skill="canSaveAsSkill"
      :execution-target-status="props.state.executionTargetStatus"
      :model-tier-statuses="props.state.modelTierStatuses"
      @close="overlays.isProfileDrawerOpen.value = false"
      @edit-group="overlays.openEditGroupModal"
      @select-session="artifactStage.selectSession"
      @open-connectors="overlays.openConnectorsModal"
      @open-secrets="overlays.openSettingsDrawer"
      @archive-session="(id, archived) => emit('archiveSession', id, archived)"
      @open-routines="overlays.openRoutinesDrawer"
      @publish-bot="overlays.openPublishListingDialog"
      @export-bot="overlays.openBotExportDialog"
      @open-skill-workshop="props.state.selectedSessionId && overlays.openSkillWorkshop(props.state.selectedSessionId)"
      @delete-bot-memory="(id) => activeBot && emit('deleteMemory', { scope: 'bot', botId: activeBot.id, memoryId: id })"
    />

    <!-- Global Overlays (Routines, Account Settings, Connectors, Group Modal) -->
    <AppShellOverlays
      :state="props.state"
      :is-settings-drawer-open="overlays.isSettingsDrawerOpen.value"
      :is-routines-drawer-open="overlays.isRoutinesDrawerOpen.value"
      :is-activity-drawer-open="overlays.isActivityDrawerOpen.value"
      :is-connector-modal-open="overlays.isConnectorModalOpen.value"
      :is-marketplace-modal-open="overlays.isMarketplaceModalOpen.value"
      :publishing-bot-id="overlays.publishingBotId.value"
      :export-target="overlays.exportTarget.value"
      :is-import-dialog-open="overlays.isImportDialogOpen.value"
      :portability-ui="props.portabilityUi"
      :skill-workshop-session-id="overlays.skillWorkshopSessionId.value"
      :is-group-modal-open="overlays.isGroupModalOpen.value"
      :editing-group="overlays.editingGroup.value"
      :machine-error="props.machineError"
      :channel-error="props.channelError"
      :test-channel="props.testChannel"
      :create-channel="props.createChannel"
      :create-pairing-code="props.createPairingCode"
      :connector-error="props.connectorError"
      :busy-connector-bot-ids="props.busyConnectorBotIds"
      :set-bot-connectors="props.setBotConnectors"
      :memory-error="props.memoryError"
      :deleting-memory-ids="props.deletingMemoryIds"
      :update-memory="props.updateMemory"
      :skill-error="props.skillError"
      :deleting-skill-ids="props.deletingSkillIds"
      :draft-skill-from-session="props.draftSkillFromSession"
      :create-skill="props.createSkill"
      :routine-ui="props.routineUi"
      :digest-ui="props.digestUi"
      :secrets-ui="props.secretsUi"
      :pending-approval-ids="props.pendingApprovalIds"
      :approval-errors="props.approvalErrors"
      :push-busy="props.pushBusy"
      :push-error="props.pushError"
      :group-error="props.groupError"
      :is-saving-group="props.isSavingGroup"
      :test-connector="props.testConnector"
      :save-connector-update="props.saveConnectorUpdate"
      :start-connector-o-auth="props.startConnectorOAuth"
      :revoke-connector-o-auth="props.revokeConnectorOAuth"
      :oauth-callback-origin="props.oauthCallbackOrigin"
      :list-listings="props.listListings"
      :get-listing="props.getListing"
      :preview-listing="props.previewListing"
      :publish-listing="props.publishListing"
      :unpublish-listing="props.unpublishListing"
      :install-listing="props.installListing"
      @close-settings="overlays.isSettingsDrawerOpen.value = false"
      @close-routines="overlays.isRoutinesDrawerOpen.value = false"
      @close-activity="overlays.isActivityDrawerOpen.value = false"
      @close-connectors="overlays.isConnectorModalOpen.value = false"
      @close-marketplace="overlays.isMarketplaceModalOpen.value = false"
      @open-connectors-from-marketplace="overlays.openConnectorsModal"
      @close-publish-listing="overlays.closePublishListingDialog"
      @open-workspace-export="overlays.openWorkspaceExportDialog"
      @open-import-bundle="overlays.openImportDialog"
      @close-export-bundle="overlays.closeExportDialog"
      @close-import-bundle="overlays.closeImportDialog"
      @close-skill-workshop="overlays.closeSkillWorkshop"
      @close-group="overlays.closeGroupModal"
      @toggle-machine-remote-use="(id, enabled) => emit('toggleMachineRemoteUse', id, enabled)"
      @remove-machine="(id) => emit('removeMachine', id)"
      @toggle-channel="(id, enabled) => emit('toggleChannel', id, enabled)"
      @delete-channel="(id) => emit('deleteChannel', id)"
      @update-binding="(input) => emit('updateBinding', input)"
      @unbind-channel="(id) => emit('unbindChannel', id)"
      @create-connector="(p) => emit('createConnector', p)"
      @update-connector="(p) => emit('updateConnector', p)"
      @delete-connector="(id) => emit('deleteConnector', id)"
      @delete-memory="(p) => emit('deleteMemory', p)"
      @delete-skill="(id) => emit('deleteSkill', id)"
      @toggle-routine-write-guard="(enabled) => emit('toggleRoutineWriteGuard', enabled)"
      @toggle-routine="(id, enabled) => emit('toggleRoutine', id, enabled)"
      @run-routine-now="(id) => emit('runRoutineNow', id)"
      @refresh-digest="(hours) => emit('refreshDigest', hours)"
      @update-digest-settings="(params) => emit('updateDigestSettings', params)"
      @send-digest-now="(hours) => emit('sendDigestNow', hours)"
      @rotate-routine-webhook="(id) => emit('rotateRoutineWebhook', id)"
      @dismiss-rotated-webhook="emit('dismissRotatedWebhook')"
      @delete-routine="(id) => emit('deleteRoutine', id)"
      @jump-to-routine-target="(id) => { overlays.isRoutinesDrawerOpen.value = false; artifactStage.selectSession(id); }"
      @jump-to-activity-session="(id) => { overlays.isActivityDrawerOpen.value = false; artifactStage.selectSession(id); }"
      @resolve-approval="(p) => emit('resolveApproval', p)"
      @toggle-push="(enabled) => emit('togglePush', enabled)"
      @submit-group="handleGroupSubmit"
      @delete-group="handleGroupDelete"
      @logout="emit('logout')"
    />
  </div>
</template>
