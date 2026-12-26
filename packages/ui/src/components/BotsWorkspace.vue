<script setup lang="ts">
import { provide, ref } from 'vue';
import type { BotsClient, FetchAttachmentBlobResult, UploadAttachmentOptions } from '@bots/client-core';
import type {
  AttachmentDto, ConnectorsOAuthStartParams, ConnectorsOAuthStartResult,
  ConnectorsTestResult, ExecutionApprovalDecision, McpConnectorApprovalMode,
  McpConnectorTransport, MemoriesUpdateParams, MemoryScope,
} from '@bots/protocol';
import { useBotsClient } from '../composables/useBotsClient.js';
import { DESKTOP_HOST_MODE_KEY, type DesktopHostModeControl } from '../composables/useDesktopHostMode.js';
import { useChannelActions } from '../composables/useChannelActions.js';
import { useDigestActions } from '../composables/useDigestActions.js';
import { useRoutineActions } from '../composables/useRoutineActions.js';
import { useTheme } from '../composables/useTheme.js';
import { useWorkspaceSkills } from '../composables/useWorkspaceSkills.js';
import AppShell from './AppShell.vue';
import AuthView from './AuthView.vue';
import type { ChatActionError, SendMessagePayload } from './ChatStage.vue';

interface StoredChatActionError extends ChatActionError { readonly retry: () => Promise<void>; }

const props = defineProps<{ client: BotsClient; desktopHostMode?: DesktopHostModeControl }>();
if (props.desktopHostMode) {
  provide(DESKTOP_HOST_MODE_KEY, props.desktopHostMode);
}

useTheme();
const state = useBotsClient(props.client);
const machineError = ref<string | null>(null);
const connectorError = ref<string | null>(null);
const memoryError = ref<string | null>(null);
const deletingMemoryIds = ref<Readonly<Record<string, boolean>>>({});
const {
  skillError, deletingSkillIds, handleRefreshSkills, handleDeleteSkill,
} = useWorkspaceSkills(() => props.client);
const {
  channelError, handleCreateChannel, handleTestChannel, handleToggleChannel,
  handleDeleteChannel, handleCreatePairingCode, handleToggleBindingNotify, handleUnbindChannel,
} = useChannelActions(() => props.client);
const {
  routineUi, handleRefreshRoutines, handleToggleRoutineWriteGuard,
  handleToggleRoutine, handleRunRoutineNow, handleRotateRoutineWebhook, handleDeleteRoutine,
} = useRoutineActions(() => props.client);
const {
  digestUi, handleRefreshDigest, handleUpdateDigestSettings, handleSendDigestNow,
} = useDigestActions(() => props.client);
const groupError = ref<string | null>(null);
const isSavingGroup = ref(false);
const pendingApprovalIds = ref<Readonly<Record<string, boolean>>>({});
const approvalErrorById = ref<Readonly<Record<string, string | undefined>>>({});
const pushBusy = ref(false);
const pushError = ref<string | null>(null);
const actionErrorBySessionId = ref<Readonly<Record<string, StoredChatActionError | undefined>>>({});

function clearSessionActionError(sessionId: string): void {
  if (!actionErrorBySessionId.value[sessionId]) return;
  const { [sessionId]: _removed, ...rest } = actionErrorBySessionId.value;
  actionErrorBySessionId.value = rest;
}

function setSessionActionError(sessionId: string, error: StoredChatActionError): void {
  actionErrorBySessionId.value = { ...actionErrorBySessionId.value, [sessionId]: error };
}

function clearApprovalError(approvalId: string): void {
  if (!approvalErrorById.value[approvalId]) return;
  const { [approvalId]: _removed, ...rest } = approvalErrorById.value;
  approvalErrorById.value = rest;
}

async function handleLogin(payload: { email: string; password: string }): Promise<void> {
  await props.client.login(payload).catch(() => undefined);
}

async function handleRegister(payload: { email: string; password: string; displayName?: string }): Promise<void> {
  await props.client.register(payload).catch(() => undefined);
}

async function handleDevLogin(): Promise<void> {
  await props.client.devQuickLogin().catch(() => undefined);
}

async function handleLogout(): Promise<void> {
  await props.client.logout();
}

async function handleArchiveSession(sessionId: string, archived: boolean): Promise<void> {
  clearSessionActionError(sessionId);
  try {
    await props.client.archiveSession(sessionId, archived);
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : '更新归档状态失败，请重试';
    setSessionActionError(sessionId, {
      message,
      retryLabel: '重试',
      retry: () => handleArchiveSession(sessionId, archived),
    });
  }
}

async function handleSendMessage(
  sessionId: string,
  payload: SendMessagePayload,
): Promise<void> {
  clearSessionActionError(sessionId);
  try {
    await props.client.sendMessage(sessionId, payload.content, {
      attachmentIds: payload.attachmentIds,
      mentionBotIds: payload.mentionBotIds,
      mentionAll: payload.mentionAll,
      ...(payload.turnOverrides ? { turnOverrides: payload.turnOverrides } : {}),
    });
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? err.message
        : '发送消息失败，请重试';
    setSessionActionError(sessionId, {
      message,
      retryLabel: '重试发送',
      retry: () => handleSendMessage(sessionId, payload),
    });
  }
}

function handleUploadAttachment(
  file: Blob,
  options?: UploadAttachmentOptions,
): Promise<AttachmentDto> {
  return props.client.uploadAttachment(file, options);
}

function handleFetchAttachmentBlob(
  urlOrId: string,
  options?: { signal?: AbortSignal },
): Promise<FetchAttachmentBlobResult> {
  return props.client.fetchAttachmentBlob(urlOrId, options);
}

async function handleStopRun(sessionId: string): Promise<void> {
  clearSessionActionError(sessionId);
  try {
    await props.client.stopRun(sessionId);
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? err.message
        : '停止生成失败，请重试';
    setSessionActionError(sessionId, {
      message,
      retryLabel: '重试停止',
      retry: () => handleStopRun(sessionId),
    });
  }
}

async function handleInterruptAndSend(sessionId: string): Promise<void> {
  clearSessionActionError(sessionId);
  try {
    await props.client.interruptAndSendPending(sessionId);
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? err.message
        : '打断并发送失败，请重试';
    setSessionActionError(sessionId, {
      message,
      retryLabel: '重试发送',
      retry: () => handleInterruptAndSend(sessionId),
    });
  }
}

async function handleRetryActionError(sessionId: string): Promise<void> {
  const current = actionErrorBySessionId.value[sessionId];
  if (!current) return;
  await current.retry();
}

function handleClearGroupError(): void {
  groupError.value = null;
}

async function handleCreateGroup(payload: {
  name: string;
  description: string;
  memberBotIds: string[];
  onSuccess?: () => void;
}): Promise<void> {
  if (isSavingGroup.value) return;
  groupError.value = null;
  isSavingGroup.value = true;
  try {
    const group = await props.client.createGroup({
      name: payload.name,
      description: payload.description,
      memberBotIds: payload.memberBotIds,
    });
    await props.client.selectSession(group.id);
    payload.onSuccess?.();
  } catch (err) {
    groupError.value =
      err instanceof Error && err.message ? err.message : '创建群组失败';
  } finally {
    isSavingGroup.value = false;
  }
}

async function handleUpdateGroup(payload: {
  groupId: string;
  name: string;
  description: string;
  memberBotIds: string[];
  onSuccess?: () => void;
}): Promise<void> {
  if (isSavingGroup.value) return;
  groupError.value = null;
  isSavingGroup.value = true;
  try {
    await props.client.updateGroup({
      groupId: payload.groupId,
      name: payload.name,
      description: payload.description,
      memberBotIds: payload.memberBotIds,
    });
    payload.onSuccess?.();
  } catch (err) {
    groupError.value =
      err instanceof Error && err.message ? err.message : '更新群组失败';
  } finally {
    isSavingGroup.value = false;
  }
}

async function handleDeleteGroup(payload: {
  groupId: string;
  onSuccess?: () => void;
}): Promise<void> {
  if (isSavingGroup.value) return;
  groupError.value = null;
  isSavingGroup.value = true;
  try {
    await props.client.deleteGroup(payload.groupId);
    payload.onSuccess?.();
  } catch (err) {
    groupError.value =
      err instanceof Error && err.message ? err.message : '删除群组失败';
  } finally {
    isSavingGroup.value = false;
  }
}

async function handleResolveApproval(payload: {
  sessionId: string;
  runId: string;
  approvalId: string;
  decision: ExecutionApprovalDecision;
}): Promise<void> {
  if (pendingApprovalIds.value[payload.approvalId]) {
    return;
  }
  clearApprovalError(payload.approvalId);
  pendingApprovalIds.value = {
    ...pendingApprovalIds.value,
    [payload.approvalId]: true,
  };
  try {
    await props.client.resolveExecutionApproval(payload);
  } catch (err) {
    const message =
      err instanceof Error && err.message
        ? err.message
        : '审批提交失败，请重试';
    approvalErrorById.value = {
      ...approvalErrorById.value,
      [payload.approvalId]: message,
    };
  } finally {
    const { [payload.approvalId]: _removed, ...rest } =
      pendingApprovalIds.value;
    pendingApprovalIds.value = rest;
  }
}

async function handleToggleMachineRemoteUse(
  machineId: string,
  enabled: boolean,
): Promise<void> {
  machineError.value = null;
  try {
    await props.client.toggleMachineRemoteUse(machineId, enabled);
  } catch (err) {
    machineError.value =
      err instanceof Error
        ? err.message
        : '更新远程使用设置失败，请重试';
  }
}

async function handleRemoveMachine(machineId: string): Promise<void> {
  machineError.value = null;
  try {
    await props.client.removeMachine(machineId);
  } catch (err) {
    machineError.value =
      err instanceof Error ? err.message : '移除桌面宿主失败，请重试';
  }
}

async function handleCreateConnector(payload: {
  name: string;
  slug?: string;
  transport?: McpConnectorTransport;
  url: string;
  headers?: Record<string, string>;
  approvalMode: McpConnectorApprovalMode;
  mountBotId?: string;
  sessionId?: string;
}): Promise<boolean> {
  connectorError.value = null;
  try {
    const created = await props.client.createConnector(payload);
    if (created.authType === 'oauth2' && created.oauthStatus !== 'connected') {
      const clientOrigin =
        typeof window !== 'undefined' && window.location?.origin
          ? window.location.origin
          : undefined;
      const started = await props.client.startConnectorOAuth({
        connectorId: created.id,
        ...(payload.mountBotId ? { mountBotId: payload.mountBotId } : {}),
        ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
        ...(clientOrigin ? { clientOrigin } : {}),
      });
      if (typeof window !== 'undefined') {
        window.open(started.authorizationUrl, '_blank', 'noopener,noreferrer');
      }
    }
    return true;
  } catch (err) {
    connectorError.value =
      err instanceof Error ? err.message : '添加连接器失败，请重试';
    return false;
  }
}

async function handleUpdateConnector(payload: {
  connectorId: string;
  name?: string;
  transport?: McpConnectorTransport;
  url?: string;
  headers?: Record<string, string>;
  approvalMode?: McpConnectorApprovalMode;
  enabled?: boolean;
  onSuccess?: () => void;
}): Promise<boolean> {
  connectorError.value = null;
  try {
    const { onSuccess, ...rpcParams } = payload;
    await props.client.updateConnector(rpcParams);
    onSuccess?.();
    return true;
  } catch (err) {
    connectorError.value =
      err instanceof Error ? err.message : '更新连接器失败，请重试';
    return false;
  }
}

async function handleDeleteConnector(connectorId: string): Promise<void> {
  connectorError.value = null;
  try {
    await props.client.deleteConnector(connectorId);
  } catch (err) {
    connectorError.value =
      err instanceof Error ? err.message : '删除连接器失败，请重试';
  }
}

function handleTestConnector(
  input:
    | { connectorId: string }
    | {
        transport?: McpConnectorTransport;
        url: string;
        headers?: Record<string, string>;
      },
): Promise<ConnectorsTestResult> {
  return props.client.testConnector(input);
}

function handleStartConnectorOAuth(
  input: ConnectorsOAuthStartParams,
): Promise<ConnectorsOAuthStartResult> {
  connectorError.value = null;
  return props.client.startConnectorOAuth(input);
}

async function handleRevokeConnectorOAuth(connectorId: string): Promise<void> {
  connectorError.value = null;
  try {
    await props.client.revokeConnectorOAuth(connectorId);
  } catch (err) {
    connectorError.value =
      err instanceof Error ? err.message : '取消授权失败，请重试';
  }
}

async function handleRefreshActivity(): Promise<void> {
  await Promise.allSettled([props.client.refreshAttention(), props.client.refreshActivity(), props.client.refreshPushStatus(), handleRefreshDigest()]);
}

async function handleTogglePush(enabled: boolean): Promise<void> {
  if (pushBusy.value) return;
  pushError.value = null;
  pushBusy.value = true;
  try {
    if (enabled) {
      await props.client.subscribePush();
    } else {
      await props.client.unsubscribePush();
    }
  } catch (err) {
    pushError.value =
      err instanceof Error && err.message ? err.message : '更新推送设置失败，请重试';
  } finally {
    pushBusy.value = false;
  }
}

async function handleRefreshMemories(payload: {
  scope: MemoryScope;
  botId?: string;
}): Promise<void> {
  memoryError.value = null;
  try {
    await props.client.refreshMemories(payload);
  } catch (err) {
    memoryError.value =
      err instanceof Error ? err.message : '加载记忆失败，请稍后重试';
  }
}

async function handleUpdateMemory(payload: MemoriesUpdateParams): Promise<boolean> {
  memoryError.value = null;
  try {
    await props.client.updateMemory(payload);
    return true;
  } catch (err) {
    memoryError.value = err instanceof Error ? err.message : '更新记忆失败，请重试';
    return false;
  }
}

async function handleDeleteMemory(payload: {
  scope: MemoryScope;
  memoryId: string;
  botId?: string;
}): Promise<void> {
  memoryError.value = null;
  deletingMemoryIds.value = {
    ...deletingMemoryIds.value,
    [payload.memoryId]: true,
  };
  try {
    await props.client.deleteMemory(payload);
  } catch (err) {
    memoryError.value =
      err instanceof Error ? err.message : '删除记忆失败，请重试';
  } finally {
    const { [payload.memoryId]: _removed, ...rest } = deletingMemoryIds.value;
    deletingMemoryIds.value = rest;
  }
}
</script>

<template>
  <div
    v-if="state.authStatus === 'unknown'"
    class="min-h-dvh w-full bg-canvas text-ink-secondary flex items-center justify-center text-sm"
  >
    正在加载工作台…
  </div>

  <AuthView
    v-else-if="state.authStatus === 'unauthenticated'"
    :is-loading="state.isLoadingAuth"
    :error="state.authError"
    :dev-login-enabled="state.devLoginEnabled"
    @login="handleLogin"
    @register="handleRegister"
    @dev-login="handleDevLogin"
    @clear-error="props.client.clearAuthError()"
  />

  <AppShell
    v-else
    :state="state"
    :machine-error="machineError"
    :channel-error="channelError"
    :test-channel="handleTestChannel"
    :create-channel="handleCreateChannel"
    :create-pairing-code="handleCreatePairingCode"
    :connector-error="connectorError"
    :memory-error="memoryError"
    :deleting-memory-ids="deletingMemoryIds"
    :update-memory="handleUpdateMemory"
    :skill-error="skillError"
    :deleting-skill-ids="deletingSkillIds"
    :routine-ui="routineUi"
    :digest-ui="digestUi"
    :test-connector="handleTestConnector"
    :startConnectorOAuth="handleStartConnectorOAuth"
    :revokeConnectorOAuth="handleRevokeConnectorOAuth"
    :save-inline-connector="handleCreateConnector"
    :save-connector-update="handleUpdateConnector"
    :group-error="groupError"
    :is-saving-group="isSavingGroup"
    :pending-approval-ids="pendingApprovalIds"
    :approval-errors="approvalErrorById"
    :push-busy="pushBusy"
    :push-error="pushError"
    :action-error-by-session-id="actionErrorBySessionId"
    :upload-attachment="handleUploadAttachment"
    :fetch-attachment-blob="handleFetchAttachmentBlob"
    :transcribe-audio="(audio, options) => props.client.transcribeAudio(audio, options)"
    :get-artifact="(id, version) => props.client.getArtifact(id, version)"
    :pin-artifact="(id, pinned) => props.client.pinArtifact(id, pinned)"
    :delete-artifact="(id) => props.client.deleteArtifact(id)"
    :get-artifact-state="(id) => props.client.getArtifactState(id)"
    :patch-artifact-state="(input) => props.client.patchArtifactState(input)"
    :get-artifact-share="(id) => props.client.getArtifactShare(id)"
    :create-artifact-share="(id) => props.client.createArtifactShare(id)"
    :revoke-artifact-share="(id) => props.client.revokeArtifactShare(id)"
    :list-listings="() => props.client.listListings()"
    :get-listing="(id) => props.client.getListing(id)"
    :preview-listing="(botId) => props.client.previewListing(botId)"
    :publish-listing="(botId) => props.client.publishListing(botId)"
    :unpublish-listing="(id) => props.client.unpublishListing(id)"
    :install-listing="(id) => props.client.installListing(id)"
    :open-browser-live="(params) => props.client.openBrowserLive(params)"
    :resolve-browser-live-ws-url="(wsPath, ticket) => props.client.resolveBrowserLiveWsUrl(wsPath, ticket)"
    :search-sessions="(query) => props.client.searchSessions(query)"
    @select-session="(id) => void props.client.selectSession(id)"
    @archive-session="handleArchiveSession"
    @send-message="handleSendMessage"
    @stop-run="handleStopRun"
    @interrupt-and-send="handleInterruptAndSend"
    @resolve-approval="handleResolveApproval"
    @retry-action-error="handleRetryActionError"
    @dismiss-action-error="clearSessionActionError"
    @create-group="handleCreateGroup"
    @update-group="handleUpdateGroup"
    @delete-group="handleDeleteGroup"
    @clear-group-error="handleClearGroupError"
    @toggle-machine-remote-use="handleToggleMachineRemoteUse"
    @remove-machine="handleRemoveMachine"
    @toggle-channel="handleToggleChannel"
    @delete-channel="handleDeleteChannel"
    @toggle-binding-notify="handleToggleBindingNotify"
    @unbind-channel="handleUnbindChannel"
    @create-connector="handleCreateConnector"
    @update-connector="handleUpdateConnector"
    @delete-connector="handleDeleteConnector"
    @clear-pending-connector-setup="props.client.clearPendingConnectorSetup()"
    @refresh-routines="handleRefreshRoutines"
    @refresh-activity="handleRefreshActivity"
    @refresh-digest="handleRefreshDigest"
    @update-digest-settings="handleUpdateDigestSettings"
    @send-digest-now="handleSendDigestNow"
    @toggle-push="handleTogglePush"
    @toggle-routine-write-guard="handleToggleRoutineWriteGuard"
    @toggle-routine="handleToggleRoutine"
    @run-routine-now="handleRunRoutineNow"
    @rotate-routine-webhook="handleRotateRoutineWebhook"
    @dismiss-rotated-webhook="props.client.clearRotatedRoutineWebhook()"
    @delete-routine="handleDeleteRoutine"
    @refresh-memories="handleRefreshMemories"
    @delete-memory="handleDeleteMemory"
    @refresh-skills="handleRefreshSkills"
    @delete-skill="handleDeleteSkill"
    @logout="handleLogout"
  />
</template>
