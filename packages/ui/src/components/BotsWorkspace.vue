<script setup lang="ts">
import { ref } from 'vue';
import type { BotsClient } from '@bots/client-core';
import type { ExecutionApprovalDecision } from '@bots/protocol';
import { useBotsClient } from '../composables/useBotsClient.js';
import { useTheme } from '../composables/useTheme.js';
import AppShell from './AppShell.vue';
import AuthView from './AuthView.vue';

const props = defineProps<{
  client: BotsClient;
}>();

useTheme();
const state = useBotsClient(props.client);
const machineError = ref<string | null>(null);
const pendingApprovalIds = ref<Readonly<Record<string, boolean>>>({});

async function handleLogin(payload: { email: string; password: string }): Promise<void> {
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
async function handleCreateThread(): Promise<void> {
  if (!state.value.selectedBotId) return;
  await props.client.createThread(state.value.selectedBotId).catch(() => undefined);
}

async function handleDeleteThread(threadId: string): Promise<void> {
  await props.client.deleteThread(threadId).catch(() => undefined);
}

async function handleSendMessage(threadId: string, content: string): Promise<void> {
  await props.client.sendMessage(threadId, content).catch(() => undefined);
}

async function handleStopRun(threadId: string): Promise<void> {
  await props.client.stopRun(threadId).catch(() => undefined);
}

async function handleResolveApproval(payload: {
  threadId: string;
  runId: string;
  approvalId: string;
  decision: ExecutionApprovalDecision;
}): Promise<void> {
  if (pendingApprovalIds.value[payload.approvalId]) {
    return;
  }
  pendingApprovalIds.value = {
    ...pendingApprovalIds.value,
    [payload.approvalId]: true,
  };
  try {
    await props.client.resolveExecutionApproval(payload);
  } catch {
    // Allow retry by clearing the in-flight lock in finally.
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
        : 'Failed to update remote use setting.';
  }
}

async function handleRemoveMachine(machineId: string): Promise<void> {
  machineError.value = null;
  try {
    await props.client.removeMachine(machineId);
  } catch (err) {
    machineError.value =
      err instanceof Error ? err.message : 'Failed to remove desktop machine.';
  }
}
</script>

<template>
  <div
    v-if="state.authStatus === 'unknown'"
    class="min-h-dvh w-full bg-canvas text-ink-secondary flex items-center justify-center text-sm"
  >
    Loading workspace...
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
    :pending-approval-ids="pendingApprovalIds"
    @select-bot="(id) => void props.client.selectBot(id)"
    @select-thread="(id) => void props.client.selectThread(id)"
    @create-thread="handleCreateThread"
    @delete-thread="handleDeleteThread"
    @send-message="handleSendMessage"
    @stop-run="handleStopRun"
    @resolve-approval="handleResolveApproval"
    @toggle-machine-remote-use="handleToggleMachineRemoteUse"
    @remove-machine="handleRemoveMachine"
    @logout="handleLogout"
  />
</template>
