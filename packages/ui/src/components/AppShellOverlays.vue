<script setup lang="ts">
import { computed } from 'vue';
import type {
  ClientState,
  CreateChannelInput,
  CreateChannelPairingInput,
  InstallListingResult,
  ListingsPreviewResult,
  TestChannelInput,
  TestChannelResult,
  UpdateChannelBindingInput,
} from '@bots/client-core';
import type {
  BotListingDetailDto,
  BotListingSummaryDto,
  ChannelPairingCodeDto,
  ConnectorsOAuthStartParams,
  ConnectorsOAuthStartResult,
  ConnectorsTestResult,
  DigestSettingsUpdateParams,
  ExecutionApprovalDecision,
  GroupDto,
  McpConnectorApprovalMode,
  McpConnectorTransport,
  MemoriesUpdateParams,
  MemoryScope,
  SkillDto,
  SkillsCreateParams,
  SkillsDraftFromSessionParams,
  SkillsDraftFromSessionResult,
} from '@bots/protocol';
import AccountSettingsDrawer from './AccountSettingsDrawer.vue';
import type { ExportOverlayTarget } from '../composables/useAppShellOverlays.js';
import type { PortabilityActions } from '../composables/usePortability.js';
import type { SecretsUiControl } from '../composables/useSecretActions.js';
import type { DigestUiState } from './ActivityDigestView.vue';
import ActivityDrawer from './ActivityDrawer.vue';
import ConnectorModal from './ConnectorModal.vue';
import DigestSettingsPanel from './DigestSettingsPanel.vue';
import ExportBundleDialog from './ExportBundleDialog.vue';
import GroupModal from './GroupModal.vue';
import ImportBundleDialog from './ImportBundleDialog.vue';
import MarketplaceModal from './MarketplaceModal.vue';
import PublishListingDialog from './PublishListingDialog.vue';
import RoutinesDrawer, { type RoutineUiFeedback } from './RoutinesDrawer.vue';
import SkillWorkshopModal from './SkillWorkshopModal.vue';

const props = defineProps<{
  state: ClientState;
  isSettingsDrawerOpen: boolean;
  isRoutinesDrawerOpen: boolean;
  isActivityDrawerOpen: boolean;
  isConnectorModalOpen: boolean;
  isMarketplaceModalOpen: boolean;
  publishingBotId: string | null;
  exportTarget?: ExportOverlayTarget | null;
  isImportDialogOpen?: boolean;
  portabilityUi?: PortabilityActions;
  skillWorkshopSessionId?: string | null;
  isGroupModalOpen: boolean;
  editingGroup: GroupDto | null;
  machineError?: string | null;
  channelError?: string | null;
  testChannel?: (input: TestChannelInput) => Promise<TestChannelResult>;
  createChannel?: (input: CreateChannelInput) => Promise<boolean>;
  createPairingCode?: (
    input: CreateChannelPairingInput,
  ) => Promise<ChannelPairingCodeDto | null>;
  connectorError?: string | null;
  busyConnectorBotIds?: Readonly<Record<string, boolean>>;
  setBotConnectors?: (botId: string, connectorIds: string[]) => Promise<boolean>;
  memoryError?: string | null;
  deletingMemoryIds?: Readonly<Record<string, boolean>>;
  updateMemory?: (payload: MemoriesUpdateParams) => Promise<boolean>;
  skillError?: string | null;
  deletingSkillIds?: Readonly<Record<string, boolean>>;
  draftSkillFromSession?: (
    params: SkillsDraftFromSessionParams,
  ) => Promise<SkillsDraftFromSessionResult>;
  createSkill?: (params: SkillsCreateParams) => Promise<SkillDto>;
  routineUi?: RoutineUiFeedback;
  digestUi?: DigestUiState;
  secretsUi?: SecretsUiControl;
  pendingApprovalIds?: Readonly<Record<string, boolean>>;
  approvalErrors?: Readonly<Record<string, string | undefined>>;
  pushBusy?: boolean;
  pushError?: string | null;
  groupError?: string | null;
  isSavingGroup?: boolean;
  testConnector?: (
    input:
      | { connectorId: string }
      | {
          transport?: McpConnectorTransport;
          url: string;
          headers?: Record<string, string>;
        },
  ) => Promise<ConnectorsTestResult>;
  startConnectorOAuth?: (
    input: ConnectorsOAuthStartParams,
  ) => Promise<ConnectorsOAuthStartResult>;
  revokeConnectorOAuth?: (connectorId: string) => Promise<void>;
  oauthCallbackOrigin?: string;
  saveConnectorUpdate?: (payload: {
    connectorId: string;
    name?: string;
    transport?: McpConnectorTransport;
    url?: string;
    headers?: Record<string, string>;
    approvalMode?: McpConnectorApprovalMode;
    enabled?: boolean;
  }) => Promise<boolean>;
  listListings?: () => Promise<BotListingSummaryDto[]>;
  getListing?: (listingId: string) => Promise<BotListingDetailDto>;
  previewListing?: (botId: string) => Promise<ListingsPreviewResult>;
  publishListing?: (botId: string) => Promise<BotListingDetailDto>;
  unpublishListing?: (listingId: string) => Promise<void>;
  installListing?: (listingId: string) => Promise<InstallListingResult>;
}>();

const emit = defineEmits<{
  closeSettings: [];
  closeRoutines: [];
  closeActivity: [];
  closeConnectors: [];
  closeMarketplace: [];
  openConnectorsFromMarketplace: [];
  closePublishListing: [];
  openWorkspaceExport: [];
  openImportBundle: [];
  closeExportBundle: [];
  closeImportBundle: [];
  closeSkillWorkshop: [];
  closeGroup: [];
  toggleMachineRemoteUse: [machineId: string, enabled: boolean];
  removeMachine: [machineId: string];
  toggleChannel: [channelId: string, enabled: boolean];
  deleteChannel: [channelId: string];
  updateBinding: [input: UpdateChannelBindingInput];
  unbindChannel: [bindingId: string];
  createConnector: [
    payload: {
      name: string;
      slug?: string;
      transport?: McpConnectorTransport;
      url: string;
      headers?: Record<string, string>;
      approvalMode: McpConnectorApprovalMode;
      mountBotId?: string;
    },
  ];
  updateConnector: [
    payload: {
      connectorId: string;
      name?: string;
      transport?: McpConnectorTransport;
      url?: string;
      headers?: Record<string, string>;
      approvalMode?: McpConnectorApprovalMode;
      enabled?: boolean;
      onSuccess?: () => void;
    },
  ];
  deleteConnector: [connectorId: string];
  deleteMemory: [payload: { scope: MemoryScope; memoryId: string; botId?: string }];
  deleteSkill: [skillId: string];
  toggleRoutineWriteGuard: [enabled: boolean];
  toggleRoutine: [routineId: string, enabled: boolean];
  runRoutineNow: [routineId: string];
  refreshDigest: [windowHours: number];
  updateDigestSettings: [params: DigestSettingsUpdateParams];
  sendDigestNow: [windowHours: number];
  rotateRoutineWebhook: [routineId: string];
  dismissRotatedWebhook: [];
  deleteRoutine: [routineId: string];
  jumpToRoutineTarget: [sessionId: string];
  jumpToActivitySession: [sessionId: string];
  resolveApproval: [payload: { sessionId: string; runId: string; approvalId: string; decision: ExecutionApprovalDecision }];
  togglePush: [enabled: boolean];
  submitGroup: [
    payload: {
      groupId?: string;
      name: string;
      description: string;
      memberBotIds: string[];
    },
  ];
  deleteGroup: [groupId: string];
  logout: [];
}>();

const workshopDefaultMountBotIds = computed<readonly string[]>(() => {
  const sessionId = props.skillWorkshopSessionId;
  if (!sessionId) return [];
  const group = props.state.groups.find((g) => g.id === sessionId);
  if (group) return group.memberBotIds;
  const bot = props.state.bots.find((b) => b.id === sessionId);
  return bot ? [bot.id] : [];
});

const exportBotName = computed(() => {
  const botId = props.exportTarget?.botId;
  if (!botId) return null;
  return props.state.bots.find((b) => b.id === botId)?.name ?? null;
});
</script>

<template>
  <ActivityDrawer
    :open="props.isActivityDrawerOpen"
    :attention-items="props.state.attentionItems"
    :activity-items="props.state.activityItems"
    :routine-digest="props.state.routineDigest"
    :digest-window-hours="props.digestUi?.windowHours ?? 24"
    :digest-loading="props.digestUi?.loading ?? false"
    :digest-error="props.digestUi?.error ?? null"
    :pending-connector-setup="props.state.pendingConnectorSetup"
    :push-capability="props.state.pushCapability"
    :push-busy="props.pushBusy"
    :push-error="props.pushError"
    :bots="props.state.bots"
    :groups="props.state.groups"
    :pending-approval-ids="props.pendingApprovalIds"
    :approval-errors="props.approvalErrors"
    :routine-busy-ids="props.routineUi?.busyIds"
    :routine-run-feedback-by-id="props.routineUi?.runFeedbackById"
    :routine-error="props.routineUi?.error ?? null"
    @close="emit('closeActivity')"
    @resolve-approval="(payload) => emit('resolveApproval', payload)"
    @jump-to-session="(sessionId) => emit('jumpToActivitySession', sessionId)"
    @run-routine-now="(id) => emit('runRoutineNow', id)"
    @refresh-digest="(hours) => emit('refreshDigest', hours)"
    @toggle-push="(enabled) => emit('togglePush', enabled)"
  >
    <template #digest-settings>
      <DigestSettingsPanel
        :settings="props.state.digestSettings"
        :channels="props.state.channels"
        :window-hours="props.digestUi?.windowHours ?? 24"
        :default-timezone="props.digestUi?.defaultTimezone"
        :saving="props.digestUi?.savingSettings ?? false"
        :save-error="props.digestUi?.settingsError ?? null"
        :save-feedback="props.digestUi?.settingsFeedback ?? null"
        :sending-now="props.digestUi?.isSendingDigest ?? false"
        :send-error="props.digestUi?.sendError ?? null"
        :send-feedback="props.digestUi?.sendFeedback ?? null"
        @save="(params) => emit('updateDigestSettings', params)"
        @send-now="(hours) => emit('sendDigestNow', hours)"
      />
    </template>
  </ActivityDrawer>

  <RoutinesDrawer
    :open="props.isRoutinesDrawerOpen"
    :routines="props.state.routines"
    :bots="props.state.bots"
    :groups="props.state.groups"
    :routine-write-guard-enabled="props.state.routineWriteGuardEnabled"
    :write-guard-busy="props.routineUi?.writeGuardBusy"
    :write-guard-error="props.routineUi?.writeGuardError ?? null"
    :error="props.routineUi?.error ?? null"
    :busy-ids="props.routineUi?.busyIds"
    :run-feedback-by-id="props.routineUi?.runFeedbackById"
    :rotated-webhook="props.state.rotatedRoutineWebhook"
    :model-tier-statuses="props.state.modelTierStatuses"
    @close="emit('closeRoutines')"
    @toggle-routine-write-guard="(enabled) => emit('toggleRoutineWriteGuard', enabled)"
    @toggle-routine="(id, enabled) => emit('toggleRoutine', id, enabled)"
    @run-routine-now="(id) => emit('runRoutineNow', id)"
    @rotate-routine-webhook="(id) => emit('rotateRoutineWebhook', id)"
    @dismiss-rotated-webhook="emit('dismissRotatedWebhook')"
    @delete-routine="(id) => emit('deleteRoutine', id)"
    @jump-to-target="(sessionId) => emit('jumpToRoutineTarget', sessionId)"
  />

  <AccountSettingsDrawer
    :open="props.isSettingsDrawerOpen"
    :user="props.state.user"
    :ws-status="props.state.wsStatus"
    :machines="props.state.machines"
    :machine-error="props.machineError"
    :user-memories="props.state.userMemories"
    :memory-error="props.memoryError"
    :deleting-memory-ids="props.deletingMemoryIds"
    :update-user-memory="props.updateMemory ? (memoryId, content) => props.updateMemory!({ scope: 'user', memoryId, content }) : undefined"
    :skills="props.state.skills"
    :secrets="props.state.secrets"
    :secrets-ui="props.secretsUi"
    :bots="props.state.bots"
    :groups="props.state.groups"
    :channels="props.state.channels"
    :channel-error="props.channelError"
    :test-channel="props.testChannel"
    :create-channel="props.createChannel"
    :create-pairing-code="props.createPairingCode"
    :skill-error="props.skillError"
    :deleting-skill-ids="props.deletingSkillIds"
    @close="emit('closeSettings')"
    @toggle-machine-remote-use="(id, enabled) => emit('toggleMachineRemoteUse', id, enabled)"
    @remove-machine="(id) => emit('removeMachine', id)"
    @toggle-channel="(id, enabled) => emit('toggleChannel', id, enabled)"
    @delete-channel="(id) => emit('deleteChannel', id)"
    @update-binding="(input) => emit('updateBinding', input)"
    @unbind-channel="(id) => emit('unbindChannel', id)"
    @delete-user-memory="(id) => emit('deleteMemory', { scope: 'user', memoryId: id })"
    @delete-skill="(id) => emit('deleteSkill', id)"
    @export-workspace="emit('openWorkspaceExport')"
    @import-bundle="emit('openImportBundle')"
    @logout="emit('logout')"
  />

  <ConnectorModal
    :open="props.isConnectorModalOpen"
    :connectors="props.state.connectors"
    :oauth-providers-configured="props.state.oauthProvidersConfigured"
    :oauth-callback-origin="props.oauthCallbackOrigin"
    :bots="props.state.bots"
    :busy-bot-ids="props.busyConnectorBotIds"
    :set-bot-connectors="props.setBotConnectors"
    :error="props.connectorError"
    :test-connector="props.testConnector"
    :save-connector-update="props.saveConnectorUpdate"
    :startOAuth="props.startConnectorOAuth"
    :revokeOAuth="props.revokeConnectorOAuth"
    @close="emit('closeConnectors')"
    @create-connector="(p) => emit('createConnector', p)"
    @update-connector="(p) => emit('updateConnector', p)"
    @delete-connector="(id) => emit('deleteConnector', id)"
  />

  <GroupModal
    :open="props.isGroupModalOpen"
    :bots="props.state.bots"
    :editing-group="props.editingGroup"
    :error="props.groupError"
    :submitting="props.isSavingGroup"
    @close="emit('closeGroup')"
    @submit="(p) => emit('submitGroup', p)"
    @delete="(id) => emit('deleteGroup', id)"
  />

  <MarketplaceModal
    :open="props.isMarketplaceModalOpen"
    :current-user-id="props.state.user?.id ?? ''"
    :list-listings="props.listListings"
    :get-listing="props.getListing"
    :install-listing="props.installListing"
    :unpublish-listing="props.unpublishListing"
    @close="emit('closeMarketplace')"
    @open-connectors="emit('openConnectorsFromMarketplace')"
  />

  <PublishListingDialog
    :open="props.publishingBotId !== null"
    :bot-id="props.publishingBotId"
    :preview-listing="props.previewListing"
    :publish-listing="props.publishListing"
    @close="emit('closePublishListing')"
  />

  <ExportBundleDialog
    :open="Boolean(props.exportTarget)"
    :scope="props.exportTarget?.scope ?? null"
    :bot-id="props.exportTarget?.botId ?? null"
    :bot-name="exportBotName"
    :portability="props.portabilityUi"
    @close="emit('closeExportBundle')"
  />

  <ImportBundleDialog
    :open="Boolean(props.isImportDialogOpen)"
    :portability="props.portabilityUi"
    @close="emit('closeImportBundle')"
  />

  <SkillWorkshopModal
    v-if="props.draftSkillFromSession && props.createSkill"
    :open="Boolean(props.skillWorkshopSessionId)"
    :session-id="props.skillWorkshopSessionId ?? ''"
    :bots="props.state.bots"
    :default-mount-bot-ids="workshopDefaultMountBotIds"
    :draft="props.draftSkillFromSession"
    :create="props.createSkill"
    @close="emit('closeSkillWorkshop')"
  />
</template>
