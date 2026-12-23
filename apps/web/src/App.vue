<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue';
import {
  createBotsClient,
  createBrowserPlatformBridge,
} from '@bots/client-core';
import { BotsWorkspace } from '@bots/ui';
import {
  createSessionDeepLinkBuffer,
  readSessionIdFromSearch,
} from './pwa';

function resolveEndpoints(): { baseUrl: string; wsUrl: string } {
  const origin = window.location.origin;
  const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProtocol}//${window.location.host}/ws`;
  return { baseUrl: origin, wsUrl };
}

function clearSessionQueryParam(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('session')) {
    return;
  }
  url.searchParams.delete('session');
  window.history.replaceState(window.history.state, '', url.toString());
}

const { baseUrl, wsUrl } = resolveEndpoints();
const client = createBotsClient({
  baseUrl,
  wsUrl,
  bridge: createBrowserPlatformBridge(),
});
const deepLinkBuffer = createSessionDeepLinkBuffer(
  readSessionIdFromSearch(window.location.search),
);
let unsubscribeState: (() => void) | null = null;

onMounted(() => {
  unsubscribeState = client.subscribe((state) => {
    deepLinkBuffer.flushIfReady(state, (sessionId) => {
      clearSessionQueryParam();
      void client.selectSession(sessionId);
    });
  });
  void client.initialize();
});

onUnmounted(() => {
  unsubscribeState?.();
  unsubscribeState = null;
  client.dispose();
});
</script>

<template>
  <BotsWorkspace :client="client" />
</template>
