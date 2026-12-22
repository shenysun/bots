<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import type {
  BotsClient,
  FetchAttachmentBlobResult,
  UploadAttachmentOptions,
} from '@bots/client-core';
import type {
  AttachmentDto,
  ConnectorsOAuthStartParams,
  ConnectorsOAuthStartResult,
  ConnectorsTestResult,
  ExecutionApprovalDecision,
  McpConnectorApprovalMode,
  McpConnectorTransport,
  MemoryScope,
} from '@bots/protocol';
import { useBotsClient } from '../composables/useBotsClient.js';
import { useTheme } from '../composables/useTheme.js';
import AppShell from './AppShell.vue';
import AuthView from './AuthView.vue';
import type { ChatActionError, SendMessagePayload } from './ChatStage.vue';

interface StoredChatActionError extends ChatActionError {
  readonly retry: () => Promise<void>;
}

const props = defineProps<{
  client: BotsClient;
}>();

useTheme();
const state = useBotsClient(props.client);
const machineError = ref<string | null>(null);
const connectorError = ref<string | null>(null);
const memoryError = ref<string | null>(null);
const deletingMemoryIds = ref<Readonly<Record<string, boolean>>>({});
const routineError = ref<string | null>(null);
const busyRoutineIds = ref<Readonly<Record<string, boolean>>>({});
const routineRunFeedbackById = ref<Readonly<Record<string, string | undefined>>>({});
const routineFeedbackTimers = new Map<string, ReturnType<typeof setTimeout>>();
const routineUi = computed(() => ({
  error: routineError.value,
  busyIds: busyRoutineIds.value,
  runFeedbackById: routineRunFeedbackById.value,
}));
const groupError = ref<string | null>(null);
const isSavingGroup = ref(false);
const pendingApprovalIds = ref<Readonly<Record<string, boolean>>>({});
const approvalErrorById = ref<Readonly<Record<string, string | undefined>>>({});
const actionErrorBySessionId = ref<
  Readonly<Record<string, StoredChatActionError | undefined>>
>({});

function clearSessionActionError(sessionId: string): void {
  if (!actionErrorBySessionId.value[sessionId]) return;
  const { [sessionId]: _removed, ...rest } = actionErrorBySessionId.value;
  actionErrorBySessionId.value = rest;
}

function setSessionActionError(
  sessionId: string,
  error: StoredChatActionError,
): void {
  actionErrorBySessionId.value = {
    ...actionErrorBySessionId.value,
    [sessionId]: error,
  };
}

function clearApprovalError(approvalId: string): void {
  if (!approvalErrorById.value[approvalId]) return;
  const { [approvalId]: _removed, ...rest } = approvalErrorById.value;
  approvalErrorById.value = rest;
}

async function handleLogin(payload: {
  email: string;
  password: string;
}): Promise<void> {
  await props.client.login(payload).catch(() => undefined);
}

async function handleRegister(payload: {
  email: string;
  password: string;
  displayName?: string;
}): Promise<void> {
  await props.client.register(payload).catch(() => undefined);
}

async function handleDevLogin(): Promise<void> {
  await props.client.devQuickLogin().catch(() => undefined);
}

async function handleLogout(): Promise<void> {
  await props.client.logout();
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

async function runRoutineAction(
  routineId: string,
  fallbackError: string,
  action: () => Promise<void>,
): Promise<void> {
  if (busyRoutineIds.value[routineId]) return;
  routineError.value = null;
  busyRoutineIds.value = { ...busyRoutineIds.value, [routineId]: true };
  try {
    await action();
  } catch (err) {
    routineError.value = err instanceof Error ? err.message : fallbackError;
  } finally {
    const { [routineId]: _removed, ...rest } = busyRoutineIds.value;
    busyRoutineIds.value = rest;
  }
}

async function handleRefreshRoutines(): Promise<void> {
  routineError.value = null;
  try {
    await props.client.refreshRoutines();
  } catch (err) {
    routineError.value =
      err instanceof Error ? err.message : '加载例程失败，请稍后重试';
  }
}

function handleToggleRoutine(routineId: string, enabled: boolean): Promise<void> {
  return runRoutineAction(routineId, '更新例程状态失败，请重试', async () => {
    await props.client.toggleRoutine(routineId, enabled);
  });
}

function handleRunRoutineNow(routineId: string): Promise<void> {
  return runRoutineAction(routineId, '触发例程失败，请重试', async () => {
    await props.client.runRoutineNow(routineId);
    routineRunFeedbackById.value = {
      ...routineRunFeedbackById.value,
      [routineId]: '已触发',
    };
    const prevTimer = routineFeedbackTimers.get(routineId);
    if (prevTimer) clearTimeout(prevTimer);
    routineFeedbackTimers.set(
      routineId,
      setTimeout(() => {
        routineFeedbackTimers.delete(routineId);
        const { [routineId]: _removed, ...rest } = routineRunFeedbackById.value;
        routineRunFeedbackById.value = rest;
      }, 2500),
    );
  });
}

function handleRotateRoutineWebhook(routineId: string): Promise<void> {
  return runRoutineAction(routineId, '轮换 Webhook 密钥失败，请重试', async () => {
    await props.client.rotateRoutineWebhookToken(routineId);
  });
}

function handleDeleteRoutine(routineId: string): Promise<void> {
  return runRoutineAction(routineId, '删除例程失败，请重试', async () => {
    await props.client.deleteRoutine(routineId);
  });
}

onBeforeUnmount(() => {
  for (const timer of routineFeedbackTimers.values()) {
    clearTimeout(timer);
  }
  routineFeedbackTimers.clear();
});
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
    :connector-error="connectorError"
    :memory-error="memoryError"
    :deleting-memory-ids="deletingMemoryIds"
    :routine-ui="routineUi"
    :test-connector="handleTestConnector"
    :startConnectorOAuth="handleStartConnectorOAuth"
    :revokeConnectorOAuth="handleRevokeConnectorOAuth"
    :save-inline-connector="handleCreateConnector"
    :save-connector-update="handleUpdateConnector"
    :group-error="groupError"
    :is-saving-group="isSavingGroup"
    :pending-approval-ids="pendingApprovalIds"
    :approval-errors="approvalErrorById"
    :action-error-by-session-id="actionErrorBySessionId"
    :upload-attachment="handleUploadAttachment"
    :fetch-attachment-blob="handleFetchAttachmentBlob"
    @select-session="(id) => void props.client.selectSession(id)"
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
    @create-connector="handleCreateConnector"
    @update-connector="handleUpdateConnector"
    @delete-connector="handleDeleteConnector"
    @clear-pending-connector-setup="props.client.clearPendingConnectorSetup()"
    @refresh-routines="handleRefreshRoutines"
    @toggle-routine="handleToggleRoutine"
    @run-routine-now="handleRunRoutineNow"
    @rotate-routine-webhook="handleRotateRoutineWebhook"
    @dismiss-rotated-webhook="props.client.clearRotatedRoutineWebhook()"
    @delete-routine="handleDeleteRoutine"
    @refresh-memories="handleRefreshMemories"
    @delete-memory="handleDeleteMemory"
    @logout="handleLogout"
  />
</template>
