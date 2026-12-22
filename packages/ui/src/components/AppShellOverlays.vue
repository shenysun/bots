<script setup lang="ts">
import type { ClientState } from '@bots/client-core';
import type {
  ConnectorsOAuthStartParams,
  ConnectorsOAuthStartResult,
  ConnectorsTestResult,
  GroupDto,
  McpConnectorApprovalMode,
  McpConnectorTransport,
  MemoryScope,
} from '@bots/protocol';
import AccountSettingsDrawer from './AccountSettingsDrawer.vue';
import ConnectorModal from './ConnectorModal.vue';
import GroupModal from './GroupModal.vue';

const props = defineProps<{
  state: ClientState;
  isSettingsDrawerOpen: boolean;
  isConnectorModalOpen: boolean;
  isGroupModalOpen: boolean;
  editingGroup: GroupDto | null;
  machineError?: string | null;
  connectorError?: string | null;
  memoryError?: string | null;
  deletingMemoryIds?: Readonly<Record<string, boolean>>;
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
  saveConnectorUpdate?: (payload: {
    connectorId: string;
    name?: string;
    transport?: McpConnectorTransport;
    url?: string;
    headers?: Record<string, string>;
    approvalMode?: McpConnectorApprovalMode;
    enabled?: boolean;
  }) => Promise<boolean>;
}>();

const emit = defineEmits<{
  closeSettings: [];
  closeConnectors: [];
  closeGroup: [];
  toggleMachineRemoteUse: [machineId: string, enabled: boolean];
  removeMachine: [machineId: string];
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
</script>

<template>
  <AccountSettingsDrawer
    :open="props.isSettingsDrawerOpen"
    :user="props.state.user"
    :ws-status="props.state.wsStatus"
    :machines="props.state.machines"
    :machine-error="props.machineError"
    :user-memories="props.state.userMemories"
    :memory-error="props.memoryError"
    :deleting-memory-ids="props.deletingMemoryIds"
    @close="emit('closeSettings')"
    @toggle-machine-remote-use="(id, enabled) => emit('toggleMachineRemoteUse', id, enabled)"
    @remove-machine="(id) => emit('removeMachine', id)"
    @delete-user-memory="(id) => emit('deleteMemory', { scope: 'user', memoryId: id })"
    @logout="emit('logout')"
  />

  <ConnectorModal
    :open="props.isConnectorModalOpen"
    :connectors="props.state.connectors"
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
</template>
