import { onBeforeUnmount, ref } from 'vue';
import {
  createBrowserLiveClient,
  type BrowserLiveClientHandle,
} from '@bots/client-core';
import type {
  BrowserLiveClientCommand,
  BrowserLiveFrameMeta,
  BrowserLiveMode,
  BrowserLiveOpenParams,
  BrowserLiveOpenResult,
} from '@bots/protocol';
import type { BrowserLiveViewStatus } from '../components/BrowserLiveViewPanel.vue';

export interface UseBrowserLiveViewOptions {
  getSelectedSessionId: () => string | null;
  openBrowserLive?: (
    params: BrowserLiveOpenParams,
  ) => Promise<BrowserLiveOpenResult>;
  resolveBrowserLiveWsUrl?: (wsPath: string, ticket: string) => string;
}

export function useBrowserLiveView(options: UseBrowserLiveViewOptions) {
  const isOpen = ref(false);
  const status = ref<BrowserLiveViewStatus>('connecting');
  const mode = ref<BrowserLiveMode>('takeover');
  const frameUrl = ref<string | null>(null);
  const frameMeta = ref<BrowserLiveFrameMeta | null>(null);
  const pageUrl = ref('');
  const pageTitle = ref('');
  const reason = ref<string | null>(null);
  let handle: BrowserLiveClientHandle | null = null;
  let objectUrl: string | null = null;

  function revokeObjectUrl(): void {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
  }

  function close(): void {
    handle?.close();
    handle = null;
    revokeObjectUrl();
    frameUrl.value = null;
    frameMeta.value = null;
    pageUrl.value = '';
    pageTitle.value = '';
    reason.value = null;
    isOpen.value = false;
  }

  function setMode(nextMode: BrowserLiveMode): void {
    mode.value = nextMode;
    handle?.setMode(nextMode);
  }

  function sendInput(command: BrowserLiveClientCommand): void {
    if (mode.value !== 'takeover') return;
    handle?.sendCommand(command);
  }

  async function open(payload: { approvalId: string; mode?: BrowserLiveMode }): Promise<void> {
    const threadId = options.getSelectedSessionId();
    if (!threadId || !options.openBrowserLive || !options.resolveBrowserLiveWsUrl) {
      return;
    }
    close();
    isOpen.value = true;
    status.value = 'connecting';
    mode.value = payload.mode ?? 'takeover';
    reason.value = null;
    try {
      const opened = await options.openBrowserLive({
        threadId,
        approvalId: payload.approvalId,
        mode: mode.value,
      });
      mode.value = opened.mode;
      const wsUrl = options.resolveBrowserLiveWsUrl(opened.wsPath, opened.ticket);
      handle = createBrowserLiveClient(wsUrl, {
        onReady(msg) {
          status.value = 'streaming';
          mode.value = msg.mode;
          pageUrl.value = msg.url;
          pageTitle.value = msg.title;
        },
        onMode(msg) {
          mode.value = msg.mode;
        },
        onFrame(meta, jpeg) {
          const blobBytes = new Uint8Array(jpeg.byteLength);
          blobBytes.set(jpeg);
          const nextUrl = URL.createObjectURL(
            new Blob([blobBytes], { type: 'image/jpeg' }),
          );
          revokeObjectUrl();
          objectUrl = nextUrl;
          frameUrl.value = nextUrl;
          frameMeta.value = meta;
          pageUrl.value = meta.url;
          pageTitle.value = meta.title;
          mode.value = meta.mode;
          status.value = 'streaming';
        },
        onFallback(msg) {
          revokeObjectUrl();
          frameMeta.value = null;
          frameUrl.value = `data:${msg.mimeType};base64,${msg.base64}`;
          pageUrl.value = msg.url;
          pageTitle.value = msg.title;
          reason.value = msg.reason;
          status.value = 'fallback';
        },
        onUnavailable(msg) {
          revokeObjectUrl();
          frameMeta.value = null;
          frameUrl.value = null;
          reason.value = msg.reason;
          status.value = 'unavailable';
        },
        onClose(_code, closeReason) {
          if (status.value === 'connecting' || status.value === 'streaming') {
            status.value = 'closed';
            reason.value = closeReason || null;
          }
        },
      });
    } catch (err) {
      status.value = 'unavailable';
      reason.value = err instanceof Error ? err.message : '无法打开实时画面';
    }
  }

  onBeforeUnmount(() => {
    close();
  });

  return {
    isOpen,
    status,
    mode,
    frameUrl,
    frameMeta,
    pageUrl,
    pageTitle,
    reason,
    open,
    close,
    setMode,
    sendInput,
  };
}
