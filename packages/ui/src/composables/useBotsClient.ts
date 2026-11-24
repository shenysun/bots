import { onUnmounted, shallowRef, type ShallowRef } from 'vue';
import type { BotsClient, ClientState } from '@bots/client-core';

export function useBotsClient(client: BotsClient): ShallowRef<ClientState> {
  const state = shallowRef<ClientState>(client.getState());
  const unsubscribe = client.subscribe((next) => {
    state.value = next;
  });

  onUnmounted(() => {
    unsubscribe();
  });

  return state;
}
