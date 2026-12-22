<script setup lang="ts">
import { onMounted, onUnmounted, ref, shallowRef } from 'vue';
import {
  createBotsClient,
  createBrowserPlatformBridge,
  type BotsClient,
  type PlatformBridge,
  type WebSocketLike,
} from '@bots/client-core';
import { BotsWorkspace, useTheme } from '@bots/ui';
import type { DesktopHostBridge } from '../shared/ipc.js';

useTheme();

const props = defineProps<{
  hostBridge?: DesktopHostBridge;
  customFetch?: typeof globalThis.fetch;
  customCreateWebSocket?: (url: string) => WebSocketLike;
}>();

const client = shallowRef<BotsClient | null>(null);
const bootError = ref<string | null>(null);
let unmounted = false;
let unsubscribeSessionCleared: (() => void) | null = null;
let unsubscribeNavigateSession: (() => void) | null = null;

function buildDesktopPlatformBridge(
  hostBridge: DesktopHostBridge,
): PlatformBridge {
  const baseBridge = createBrowserPlatformBridge();

  return {
    ...baseBridge,
    fetch: props.customFetch ?? baseBridge.fetch,
    createWebSocket: props.customCreateWebSocket ?? baseBridge.createWebSocket,
    sessionToken: {
      get: () => hostBridge.getSessionToken(),
      set: (token: string) => hostBridge.setSessionToken(token),
      clear: () => hostBridge.clearSessionToken(),
    },
  };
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

    const runtimeInfo = await hostBridge.getRuntimeInfo();
    if (unmounted) {
      return;
    }
    if (runtimeInfo.pendingNavigateSessionId && !pendingNavigateSessionId) {
      pendingNavigateSessionId = runtimeInfo.pendingNavigateSessionId;
    }

    const createdClient = createBotsClient({
      baseUrl: runtimeInfo.serverBaseUrl,
      wsUrl: runtimeInfo.serverWsUrl,
      bridge: buildDesktopPlatformBridge(hostBridge),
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
      unsubscribeSessionCleared?.();
      unsubscribeSessionCleared = null;
      unsubscribeNavigateSession?.();
      unsubscribeNavigateSession = null;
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
  unsubscribeSessionCleared?.();
  unsubscribeSessionCleared = null;
  unsubscribeNavigateSession?.();
  unsubscribeNavigateSession = null;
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

  <BotsWorkspace v-else :client="client" />
</template>
