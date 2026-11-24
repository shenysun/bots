<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue';
import {
  createBotsClient,
  createBrowserPlatformBridge,
} from '@bots/client-core';
import { BotsWorkspace } from '@bots/ui';

function resolveEndpoints(): { baseUrl: string; wsUrl: string } {
  const origin = window.location.origin;
  const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProtocol}//${window.location.host}/ws`;
  return { baseUrl: origin, wsUrl };
}

const { baseUrl, wsUrl } = resolveEndpoints();
const client = createBotsClient({
  baseUrl,
  wsUrl,
  bridge: createBrowserPlatformBridge(),
});

onMounted(() => {
  void client.initialize();
});

onUnmounted(() => {
  client.dispose();
});
</script>

<template>
  <BotsWorkspace :client="client" />
</template>
