import { onBeforeUnmount, ref } from 'vue';
import {
  createBrowserLiveClient,
  type BrowserLiveClientHandle,
} from '@bots/client-core';
import type {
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
  const frameUrl = ref<string | null>(null);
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
    pageUrl.value = '';
    pageTitle.value = '';
    reason.value = null;
    isOpen.value = false;
  }

  async function open(payload: { approvalId: string }): Promise<void> {
    const threadId = options.getSelectedSessionId();
    if (!threadId || !options.openBrowserLive || !options.resolveBrowserLiveWsUrl) {
      return;
    }
    close();
    isOpen.value = true;
    status.value = 'connecting';
    reason.value = null;
    try {
      const opened = await options.openBrowserLive({
        threadId,
        approvalId: payload.approvalId,
        mode: 'view',
      });
      const wsUrl = options.resolveBrowserLiveWsUrl(opened.wsPath, opened.ticket);
      handle = createBrowserLiveClient(wsUrl, {
        onReady(msg) {
          status.value = 'streaming';
          pageUrl.value = msg.url;
          pageTitle.value = msg.title;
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
          pageUrl.value = meta.url;
          pageTitle.value = meta.title;
          status.value = 'streaming';
        },
        onFallback(msg) {
          revokeObjectUrl();
          frameUrl.value = `data:${msg.mimeType};base64,${msg.base64}`;
          pageUrl.value = msg.url;
          pageTitle.value = msg.title;
          reason.value = msg.reason;
          status.value = 'fallback';
        },
        onUnavailable(msg) {
          revokeObjectUrl();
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
    frameUrl,
    pageUrl,
    pageTitle,
    reason,
    open,
    close,
  };
}
