<script setup lang="ts">
import { onMounted, onUnmounted, readonly, ref, shallowRef } from 'vue';
import {
  createBotsClient,
  type BotsClient,
  type WebSocketLike,
} from '@bots/client-core';
import type { DesktopHostMode } from '@bots/protocol';
import {
  BotsWorkspace,
  useTheme,
  type DesktopHostModeControl,
} from '@bots/ui';
import type { DesktopHostBridge } from '../shared/ipc.js';
import { buildDesktopPlatformBridge } from './desktop-bridge.js';

useTheme();

const props = defineProps<{
  hostBridge?: DesktopHostBridge;
  customFetch?: typeof globalThis.fetch;
  customCreateWebSocket?: (url: string) => WebSocketLike;
}>();

const client = shallowRef<BotsClient | null>(null);
const desktopHostMode = shallowRef<DesktopHostModeControl | null>(null);
const hostMode = ref<DesktopHostMode>('desktop_host');
const hostModeBusy = ref(false);
const hostModeError = ref<string | null>(null);
const bootError = ref<string | null>(null);
let unmounted = false;
let unsubscribeSessionCleared: (() => void) | null = null;
let unsubscribeNavigateSession: (() => void) | null = null;
let unsubscribeHostModeUpdated: (() => void) | null = null;

function cleanupSubscriptions(): void {
  unsubscribeSessionCleared?.();
  unsubscribeSessionCleared = null;
  unsubscribeNavigateSession?.();
  unsubscribeNavigateSession = null;
  unsubscribeHostModeUpdated?.();
  unsubscribeHostModeUpdated = null;
}

async function initializeDesktopWorkspace(): Promise<void> {
  const hostBridge = props.hostBridge ?? window.botsDesktop;
  if (!hostBridge) {
    bootError.value = 'Desktop host bridge is unavailable.';
    return;
  }

  try {
    let pendingNavigateSessionId: string | null = null;
    unsubscribeNavigateSession = hostBridge.onNavigateSession((sessionId) => {
      if (unmounted) {
        return;
      }
      if (
        client.value &&
        client.value.getState().authStatus === 'authenticated'
      ) {
        void client.value.selectSession(sessionId);
        return;
      }
      pendingNavigateSessionId = sessionId;
    });

    let receivedHostModeUpdate = false;
    unsubscribeHostModeUpdated = hostBridge.onHostModeUpdated((nextMode) => {
      if (unmounted) {
        return;
      }
      receivedHostModeUpdate = true;
      hostMode.value = nextMode;
    });

    const runtimeInfo = await hostBridge.getRuntimeInfo();
    if (unmounted) {
      cleanupSubscriptions();
      return;
    }
    if (!receivedHostModeUpdate) {
      hostMode.value = runtimeInfo.hostMode;
    }
    if (runtimeInfo.pendingNavigateSessionId && !pendingNavigateSessionId) {
      pendingNavigateSessionId = runtimeInfo.pendingNavigateSessionId;
    }

    desktopHostMode.value = {
      mode: readonly(hostMode),
      busy: readonly(hostModeBusy),
      error: readonly(hostModeError),
      setMode: async (nextMode: DesktopHostMode) => {
        if (unmounted || hostModeBusy.value) {
          return;
        }
        hostModeError.value = null;
        if (nextMode === hostMode.value) {
          return;
        }
        hostModeBusy.value = true;
        try {
          const persisted = await hostBridge.setHostMode(nextMode);
          if (!unmounted) {
            hostMode.value = persisted;
          }
        } catch (error) {
          if (!unmounted) {
            hostModeError.value =
              error instanceof Error && error.message
                ? error.message
                : '切换本机运行模式失败，请重试';
          }
        } finally {
          if (!unmounted) {
            hostModeBusy.value = false;
          }
        }
      },
    };

    const createdClient = createBotsClient({
      baseUrl: runtimeInfo.serverBaseUrl,
      wsUrl: runtimeInfo.serverWsUrl,
      bridge: buildDesktopPlatformBridge(hostBridge, {
        customFetch: props.customFetch,
        customCreateWebSocket: props.customCreateWebSocket,
      }),
    });

    client.value = createdClient;
    unsubscribeSessionCleared = hostBridge.onSessionCleared(() => {
      if (!unmounted) {
        pendingNavigateSessionId = null;
        createdClient.resetSessionState('Desktop credential cleared');
      }
    });
    await createdClient.initialize();
    if (unmounted) {
      cleanupSubscriptions();
      createdClient.dispose();
      return;
    }
    if (
      pendingNavigateSessionId &&
      createdClient.getState().authStatus === 'authenticated'
    ) {
      const targetSessionId = pendingNavigateSessionId;
      pendingNavigateSessionId = null;
      await createdClient.selectSession(targetSessionId);
    }
  } catch (error) {
    if (!unmounted) {
      bootError.value =
        error instanceof Error
          ? error.message
          : 'Failed to initialize Bots Desktop workspace.';
    }
  }
}

onMounted(() => {
  void initializeDesktopWorkspace();
});

onUnmounted(() => {
  unmounted = true;
  cleanupSubscriptions();
  client.value?.dispose();
  client.value = null;
});
</script>

<template>
  <div
    v-if="bootError"
    class="min-h-dvh w-full bg-canvas text-danger-foreground flex items-center justify-center px-6 text-center text-sm"
  >
    {{ bootError }}
  </div>

  <div
    v-else-if="!client"
    class="min-h-dvh w-full bg-canvas text-ink-secondary flex items-center justify-center text-sm"
  >
    Loading workspace...
  </div>

  <BotsWorkspace
    v-else
    :client="client"
    :desktop-host-mode="desktopHostMode ?? undefined"
  />
</template>
