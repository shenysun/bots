<script setup lang="ts">
import {
  computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch,
} from 'vue';
import {
  createBotsClient, type BotsClient, type ClientState,
  type TranscribeAudioOptions, type WebSocketLike,
} from '@bots/client-core';
import {
  AttachmentPreviewStrip, BotAvatar, GroupAvatar, inferAttachmentKind,
  useTheme, useVoiceInput, validateAttachmentFile, type PendingAttachmentItem,
} from '@bots/ui';
import type { DesktopHostBridge } from '../shared/ipc.js';
import { buildDesktopPlatformBridge } from './desktop-bridge.js';
import {
  base64ToPngFile, buildCaptureTargets, createPreviewUrl,
  formatClipboardError, formatScreenCaptureError, readPersistedTarget,
  revokePreviewUrl, writePersistedTarget, type CaptureTarget,
} from './quick-capture-helpers.js';

useTheme();

const props = defineProps<{
  hostBridge?: DesktopHostBridge;
  customFetch?: typeof globalThis.fetch;
  customCreateWebSocket?: (url: string) => WebSocketLike;
}>();

const MAX_TEXTAREA_HEIGHT = 180;
const client = shallowRef<BotsClient | null>(null);
const state = shallowRef<ClientState | null>(null);
const bootError = ref<string | null>(null);
const selectedTargetId = ref<string | null>(null);
const hasRestoredTargetForUser = ref<string | null>(null);
const isTargetMenuOpen = ref(false);
const draft = ref('');
const pendingItems = ref<PendingAttachmentItem[]>([]);
const inlineError = ref<string | null>(null);
const isSubmitting = ref(false);
const isCapturing = ref(false);
const isFilePickerOpen = ref(false);
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);

let activeHostBridge: DesktopHostBridge | null = null;
let unmounted = false;
let localSeq = 0;
let pendingClientMessageId: string | null = null;
let pendingDraftSignature: string | null = null;
let isInitializingSession = false;
let reinitQueued = false;
let lastSentSuppressBlurHide: boolean | null = null;
const unsubscribers: Array<() => void> = [];
let unsubscribeClient: (() => void) | null = null;

function createUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  localSeq += 1;
  return `qc-${Date.now()}-${localSeq}`;
}

const bots = computed(() => state.value?.bots ?? []);
const groups = computed(() => state.value?.groups ?? []);
const targets = computed<CaptureTarget[]>(() => buildCaptureTargets(bots.value, groups.value));
const defaultTargetId = computed(
  () => bots.value.find((b) => b.isDefault)?.id ?? bots.value[0]?.id ?? groups.value[0]?.id ?? null,
);
const activeTarget = computed<CaptureTarget | null>(
  () => (selectedTargetId.value ? targets.value.find((t) => t.id === selectedTargetId.value) ?? null : null),
);
const isAuthenticated = computed(() => state.value?.authStatus === 'authenticated');
const isLoadingAuth = computed(() =>
  !state.value ? !bootError.value : state.value.isLoadingAuth || state.value.authStatus === 'unknown',
);
const isWsConnected = computed(() => state.value?.wsStatus === 'connected');

const voice = useVoiceInput({
  sessionId: () => selectedTargetId.value,
  voiceSttEnabled: () => Boolean(state.value?.voiceSttEnabled),
  transcribeAudio: () => {
    const active = client.value;
    return active
      ? (audio: Blob, options?: TranscribeAudioOptions) => active.transcribeAudio(audio, options)
      : undefined;
  },
  onTranscript: (text) => {
    const existing = draft.value.trimEnd();
    draft.value = existing.length > 0 ? `${existing} ${text}` : text;
    inlineError.value = null;
  },
});

const suppressBlurHide = computed(() =>
  voice.status.value === 'recording' ||
  voice.status.value === 'transcribing' ||
  isFilePickerOpen.value ||
  Boolean(inlineError.value) ||
  Boolean(voice.error.value),
);

const pendingAttachmentSignatureParts = computed(() =>
  pendingItems.value.map((item) => item.uploaded?.id ?? item.localId),
);

const canSend = computed(() =>
  isAuthenticated.value && isWsConnected.value && !isSubmitting.value &&
  Boolean(activeTarget.value) &&
  (draft.value.trim().length > 0 || pendingItems.value.length > 0),
);

function syncSuppressBlurHide(force = false): void {
  const hostBridge = activeHostBridge;
  if (!hostBridge) return;
  const next = suppressBlurHide.value;
  if (!force && lastSentSuppressBlurHide === next) return;
  lastSentSuppressBlurHide = next;
  void hostBridge.setQuickCaptureInteractionState({ suppressBlurHide: next }).catch(() => undefined);
}

watch(suppressBlurHide, () => syncSuppressBlurHide());

function resolveDraftSignature(): string {
  return JSON.stringify([selectedTargetId.value, draft.value.trim(), pendingAttachmentSignatureParts.value]);
}

function resetPendingMessageId(): void {
  pendingClientMessageId = null;
  pendingDraftSignature = null;
}

watch([selectedTargetId, draft, pendingAttachmentSignatureParts], () => {
  if (pendingDraftSignature !== null && pendingDraftSignature !== resolveDraftSignature()) {
    resetPendingMessageId();
  }
});

function syncTargetSelection(): void {
  const current = state.value;
  if (!current || current.authStatus !== 'authenticated' || !current.user) {
    selectedTargetId.value = null;
    hasRestoredTargetForUser.value = null;
    return;
  }
  // Wait until both bots and groups finish loading before restoring persisted target.
  if (current.isLoadingWorkspace) return;
  const userId = current.user.id;
  const validIds = new Set(targets.value.map((t) => t.id));
  if (hasRestoredTargetForUser.value !== userId) {
    hasRestoredTargetForUser.value = userId;
    const saved = readPersistedTarget(userId);
    selectedTargetId.value = saved && validIds.has(saved) ? saved : defaultTargetId.value;
    return;
  }
  if (!selectedTargetId.value || !validIds.has(selectedTargetId.value)) {
    selectedTargetId.value = defaultTargetId.value;
  }
}

watch(
  [() => state.value?.authStatus, () => state.value?.isLoadingWorkspace, () => state.value?.user?.id, bots, groups],
  syncTargetSelection,
);

function selectTarget(targetId: string): void {
  selectedTargetId.value = targetId;
  isTargetMenuOpen.value = false;
  inlineError.value = null;
  if (state.value?.user?.id) writePersistedTarget(state.value.user.id, targetId);
  void nextTick(() => textareaRef.value?.focus());
}

function clearDraftAndAttachments(): void {
  draft.value = '';
  for (const item of pendingItems.value) revokePreviewUrl(item.previewUrl);
  pendingItems.value = [];
  inlineError.value = null;
  voice.clearError();
  resetPendingMessageId();
}

function queueLocalFiles(files: readonly File[], base64Fallback?: string): void {
  const nextItems: PendingAttachmentItem[] = [];
  for (const file of files) {
    localSeq += 1;
    const kind = inferAttachmentKind(file);
    const validationError = validateAttachmentFile(file);
    if (validationError) {
      inlineError.value = validationError;
      continue;
    }
    nextItems.push({
      localId: `qc-att-${localSeq}`, file,
      filename: file.name || 'capture.png', mimeType: file.type || 'image/png',
      kind, sizeBytes: file.size,
      previewUrl: kind === 'image' ? createPreviewUrl(file, base64Fallback) : null,
      status: 'ready', progressPercent: 0, uploaded: null, error: null, canRetry: false,
    });
  }
  if (nextItems.length > 0) {
    pendingItems.value = [...pendingItems.value, ...nextItems];
    inlineError.value = null;
  }
}

function removePendingItem(localId: string): void {
  const target = pendingItems.value.find((item) => item.localId === localId);
  if (target) revokePreviewUrl(target.previewUrl);
  pendingItems.value = pendingItems.value.filter((item) => item.localId !== localId);
}

function updatePendingItem(
  localId: string,
  updater: (item: PendingAttachmentItem) => PendingAttachmentItem,
): void {
  pendingItems.value = pendingItems.value.map((item) => (item.localId === localId ? updater(item) : item));
}

async function handleClipboardCapture(): Promise<void> {
  const hostBridge = activeHostBridge;
  if (!hostBridge || isCapturing.value) return;
  isCapturing.value = true;
  inlineError.value = null;
  try {
    const result = await hostBridge.readClipboardImage();
    if (!result.ok) {
      inlineError.value = formatClipboardError(result.reason);
      return;
    }
    queueLocalFiles([base64ToPngFile(result.dataBase64, 'clipboard-image.png')], result.dataBase64);
  } catch (err) {
    inlineError.value = err instanceof Error ? err.message : '读取剪贴板失败';
  } finally {
    isCapturing.value = false;
  }
}

async function handleScreenCapture(): Promise<void> {
  const hostBridge = activeHostBridge;
  if (!hostBridge || isCapturing.value) return;
  isCapturing.value = true;
  inlineError.value = null;
  try {
    const result = await hostBridge.captureScreen();
    if (!result.ok) {
      inlineError.value = formatScreenCaptureError(result.reason);
      return;
    }
    queueLocalFiles([base64ToPngFile(result.dataBase64, 'screen-capture.png')], result.dataBase64);
  } catch (err) {
    inlineError.value = err instanceof Error ? err.message : '屏幕捕获失败';
  } finally {
    isCapturing.value = false;
  }
}

function openFilePicker(): void {
  isFilePickerOpen.value = true;
  syncSuppressBlurHide();
  fileInputRef.value?.click();
}

function handleDrop(event: DragEvent): void {
  if (!isAuthenticated.value) return;
  const files = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
  if (files.length === 0) return;
  queueLocalFiles(files);
}

function handlePaste(event: ClipboardEvent): void {
  if (!isAuthenticated.value) return;
  const files: File[] = [];
  const items = event.clipboardData?.items;
  if (items) {
    for (const item of Array.from(items)) {
      if (item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (files.length === 0 && event.clipboardData?.files) {
    files.push(...Array.from(event.clipboardData.files));
  }
  if (files.length === 0) return;
  event.preventDefault();
  queueLocalFiles(files);
}

function handleFileInputChange(event: Event): void {
  isFilePickerOpen.value = false;
  const input = event.target as HTMLInputElement | null;
  if (!input?.files || input.files.length === 0) return;
  queueLocalFiles(Array.from(input.files));
  input.value = '';
}

async function handleSubmit(): Promise<void> {
  const activeClient = client.value;
  const target = activeTarget.value;
  const hostBridge = activeHostBridge;
  if (!activeClient || !target || !canSend.value || !hostBridge) return;
  isSubmitting.value = true;
  inlineError.value = null;
  try {
    const attachmentIds: string[] = [];
    for (const item of pendingItems.value) {
      if (item.uploaded) {
        attachmentIds.push(item.uploaded.id);
        continue;
      }
      updatePendingItem(item.localId, (c) => ({ ...c, status: 'uploading', progressPercent: 0, error: null, canRetry: false }));
      try {
        const uploaded = await activeClient.uploadAttachment(item.file, {
          filename: item.filename,
          onProgress: (p) => updatePendingItem(item.localId, (c) =>
            c.status === 'uploading' ? { ...c, progressPercent: p.percent } : c,
          ),
        });
        updatePendingItem(item.localId, (c) => ({ ...c, status: 'ready', progressPercent: 100, uploaded, error: null, canRetry: false }));
        attachmentIds.push(uploaded.id);
      } catch (uploadErr) {
        const message = uploadErr instanceof Error ? uploadErr.message : '附件上传失败，请重试';
        updatePendingItem(item.localId, (c) => ({ ...c, status: 'error', error: message, canRetry: true }));
        inlineError.value = message;
        return;
      }
    }
    const trimmedText = draft.value.trim();
    const signature = JSON.stringify([target.id, trimmedText, attachmentIds]);
    if (!pendingClientMessageId || pendingDraftSignature !== signature) {
      pendingClientMessageId = createUuid();
      pendingDraftSignature = signature;
    }
    await activeClient.sendMessage(target.id, trimmedText, {
      clientMessageId: pendingClientMessageId,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    });
    clearDraftAndAttachments();
    await hostBridge.hideQuickCapture();
  } catch (err) {
    inlineError.value = err instanceof Error ? err.message : '发送失败，请重试';
  } finally {
    isSubmitting.value = false;
  }
}

function handleRetryPending(localId: string): void {
  if (!pendingItems.value.some((entry) => entry.localId === localId)) return;
  updatePendingItem(localId, (c) => ({ ...c, status: 'ready', error: null, canRetry: false }));
  void handleSubmit();
}

function syncTextareaHeight(): void {
  const el = textareaRef.value;
  if (!el) return;
  el.style.height = 'auto';
  if (el.scrollHeight > 0) el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`;
  el.style.overflowY = el.scrollHeight > MAX_TEXTAREA_HEIGHT ? 'auto' : 'hidden';
}

watch(draft, async () => { await nextTick(); syncTextareaHeight(); });

function handleTextareaKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void handleSubmit();
  }
}

function handleGlobalKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  if (isTargetMenuOpen.value) {
    isTargetMenuOpen.value = false;
    return;
  }
  void activeHostBridge?.hideQuickCapture();
}

function handleVoiceToggle(): void {
  if (voice.status.value === 'recording') voice.stopAndSubmit();
  else if (voice.status.value === 'transcribing') voice.cancel();
  else voice.start();
}

function handleWindowFocus(): void {
  if (isFilePickerOpen.value) isFilePickerOpen.value = false;
  if (suppressBlurHide.value) syncSuppressBlurHide(true);
  if (!isAuthenticated.value && !isInitializingSession) void reinitializeSession();
}

async function reinitializeSession(): Promise<void> {
  const activeClient = client.value;
  if (!activeClient || unmounted) return;
  if (isInitializingSession) {
    reinitQueued = true;
    return;
  }
  isInitializingSession = true;
  try {
    do {
      reinitQueued = false;
      await activeClient.initialize();
    } while (reinitQueued && !unmounted);
  } finally {
    isInitializingSession = false;
  }
}

async function boot(): Promise<void> {
  const hostBridge = props.hostBridge ?? window.botsDesktop;
  if (!hostBridge) {
    bootError.value = 'Desktop host bridge is unavailable.';
    return;
  }
  activeHostBridge = hostBridge;
  try {
    const runtimeInfo = await hostBridge.getRuntimeInfo();
    if (unmounted) return;
    const createdClient = createBotsClient({
      baseUrl: runtimeInfo.serverBaseUrl,
      wsUrl: runtimeInfo.serverWsUrl,
      bridge: buildDesktopPlatformBridge(hostBridge, {
        customFetch: props.customFetch,
        customCreateWebSocket: props.customCreateWebSocket,
      }),
    });
    client.value = createdClient;
    unsubscribeClient = createdClient.subscribe((next) => { state.value = next; });
    unsubscribers.push(
      hostBridge.onSessionCleared(() => {
        if (unmounted) return;
        voice.cancel();
        clearDraftAndAttachments();
        hasRestoredTargetForUser.value = null;
        selectedTargetId.value = null;
        createdClient.resetSessionState('Desktop credential cleared');
      }),
      hostBridge.onSessionUpdated(() => {
        if (!unmounted && state.value?.authStatus !== 'authenticated') {
          void reinitializeSession();
        }
      }),
      hostBridge.onQuickCaptureHidden(() => {
        if (unmounted) return;
        voice.cancel();
        isFilePickerOpen.value = false;
        isTargetMenuOpen.value = false;
        // Main already resets its suppressBlurHide flag during hideQuickCapture().
        lastSentSuppressBlurHide = false;
      }),
    );
    syncSuppressBlurHide(true);
    await reinitializeSession();
    if (!unmounted && isAuthenticated.value) {
      await nextTick();
      textareaRef.value?.focus();
    }
  } catch (err) {
    if (!unmounted) bootError.value = err instanceof Error ? err.message : 'Failed to initialize Quick Capture.';
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleGlobalKeydown);
  window.addEventListener('focus', handleWindowFocus);
  void boot();
});

onUnmounted(() => {
  unmounted = true;
  window.removeEventListener('keydown', handleGlobalKeydown);
  window.removeEventListener('focus', handleWindowFocus);
  voice.cancel();
  for (const item of pendingItems.value) revokePreviewUrl(item.previewUrl);
  while (unsubscribers.length > 0) unsubscribers.pop()?.();
  unsubscribeClient?.();
  unsubscribeClient = null;
  client.value?.dispose();
  client.value = null;
});
</script>

<template>
  <div
    data-testid="quick-capture-overlay"
    class="min-h-dvh w-full bg-canvas/95 text-ink flex flex-col justify-center p-3 select-none"
    @paste="handlePaste"
    @dragover.prevent
    @drop.prevent="handleDrop"
  >
    <div class="liquid-glass-strong w-full max-w-[680px] mx-auto rounded-modal p-3 space-y-2.5 shadow-glass-md ring-1 ring-inset ring-hairline">
      <div v-if="bootError" data-testid="qc-boot-error" class="text-xs text-danger-foreground px-2 py-3 text-center">
        {{ bootError }}
      </div>
      <div v-else-if="isLoadingAuth" data-testid="qc-loading" class="text-xs text-ink-secondary px-2 py-4 text-center">
        正在连接…
      </div>
      <div v-else-if="!isAuthenticated" data-testid="qc-signed-out" class="flex items-center justify-between gap-3 px-2 py-3">
        <div class="min-w-0">
          <p class="text-sm font-medium text-ink">请先登录 Bots</p>
          <p class="text-xs text-ink-secondary mt-0.5">打开主窗口完成登录后，即可随时快速捕获。</p>
        </div>
        <button type="button" data-testid="qc-open-main-btn" class="shrink-0 rounded-pill bg-accent text-accent-foreground px-4 py-2 text-xs font-medium hover:opacity-90 transition-opacity" @click="activeHostBridge?.openMainWindow()">
          打开主窗口
        </button>
      </div>
      <template v-else>
        <div class="flex items-center justify-between gap-2">
          <div class="relative">
            <button type="button" data-testid="qc-target-picker-btn" :aria-expanded="isTargetMenuOpen" class="liquid-glass-pill rounded-pill pl-1.5 pr-3 py-1 text-xs font-medium text-ink inline-flex items-center gap-2 hover:bg-ink/[0.05] transition-colors" @click="isTargetMenuOpen = !isTargetMenuOpen">
              <template v-if="activeTarget?.kind === 'bot'">
                <BotAvatar :bot-id="activeTarget.id" :name="activeTarget.name" size="xs" />
                <span>{{ activeTarget.name }}</span>
              </template>
              <template v-else-if="activeTarget?.kind === 'group'">
                <GroupAvatar :name="activeTarget.name" :members="activeTarget.members" size="xs" />
                <span>{{ activeTarget.name }}</span>
              </template>
              <span v-else class="px-1 text-ink-secondary">选择对象</span>
              <span class="text-ink-muted text-[10px]">▾</span>
            </button>
            <div v-if="isTargetMenuOpen" data-testid="qc-target-menu" role="listbox" class="liquid-glass-strong absolute left-0 top-full mt-1.5 z-30 min-w-[210px] max-h-[240px] overflow-y-auto rounded-card p-1.5 shadow-glass-md ring-1 ring-inset ring-hairline space-y-0.5">
              <button
                v-for="target in targets"
                :key="target.id"
                type="button"
                role="option"
                :aria-selected="target.id === selectedTargetId"
                :data-testid="`qc-target-option-${target.id}`"
                class="w-full rounded-item px-2 py-1.5 text-left text-xs flex items-center gap-2 transition-colors"
                :class="target.id === selectedTargetId ? 'bg-accent/15 text-ink font-medium' : 'text-ink-secondary hover:bg-ink/[0.06] hover:text-ink'"
                @click="selectTarget(target.id)"
              >
                <BotAvatar v-if="target.kind === 'bot'" :bot-id="target.id" :name="target.name" size="xs" />
                <GroupAvatar v-else :name="target.name" :members="target.members" size="xs" />
                <span class="truncate flex-1">{{ target.name }}</span>
                <span v-if="target.kind === 'group'" class="text-[10px] text-ink-muted shrink-0">群组</span>
              </button>
            </div>
          </div>
          <span class="text-[11px] text-ink-muted">{{ isWsConnected ? 'Enter 发送 · Esc 隐藏' : '正在重连…' }}</span>
        </div>

        <AttachmentPreviewStrip :items="pendingItems" @remove="removePendingItem" @retry="handleRetryPending" />

        <div v-if="inlineError || voice.error.value" data-testid="qc-inline-error" role="alert" class="rounded-item px-3 py-1.5 text-xs text-danger-foreground bg-danger-soft ring-1 ring-inset ring-danger/25 flex items-center justify-between gap-2">
          <span class="min-w-0 break-words">{{ inlineError || voice.error.value }}</span>
          <button type="button" aria-label="关闭错误提示" class="shrink-0 text-danger-foreground/80 hover:text-danger-foreground" @click="inlineError = null; voice.clearError()">×</button>
        </div>

        <textarea
          ref="textareaRef"
          v-model="draft"
          data-testid="qc-input"
          rows="2"
          placeholder="快速输入想法，支持截图、剪贴板图片或语音…"
          class="w-full resize-none bg-transparent px-1.5 py-1 text-[14.5px] leading-snug text-ink placeholder:text-ink-muted focus:outline-none max-h-[180px] overflow-y-hidden"
          @input="syncTextareaHeight"
          @keydown="handleTextareaKeydown"
        />

        <div class="flex items-center justify-between gap-2 pt-1">
          <div class="flex items-center gap-1">
            <input ref="fileInputRef" data-testid="qc-file-input" type="file" multiple class="hidden" @change="handleFileInputChange" @cancel="isFilePickerOpen = false" />
            <button type="button" data-testid="qc-clipboard-btn" aria-label="从剪贴板添加图片" :disabled="isCapturing || isSubmitting" class="rounded-pill px-2.5 py-1.5 text-xs text-ink-secondary hover:text-ink hover:bg-ink/[0.06] disabled:opacity-40 transition-colors" @click="handleClipboardCapture">剪贴板</button>
            <button type="button" data-testid="qc-screen-btn" aria-label="截取屏幕" :disabled="isCapturing || isSubmitting" class="rounded-pill px-2.5 py-1.5 text-xs text-ink-secondary hover:text-ink hover:bg-ink/[0.06] disabled:opacity-40 transition-colors" @click="handleScreenCapture">截图</button>
            <button type="button" data-testid="qc-file-btn" aria-label="添加文件" :disabled="isSubmitting" class="rounded-pill px-2.5 py-1.5 text-xs text-ink-secondary hover:text-ink hover:bg-ink/[0.06] disabled:opacity-40 transition-colors" @click="openFilePicker">文件</button>
            <button
              v-if="voice.mode.value !== 'unsupported'"
              type="button"
              data-testid="qc-voice-btn"
              :aria-label="voice.status.value === 'recording' ? '停止录音并转写' : voice.status.value === 'transcribing' ? '取消转写' : '语音输入'"
              :disabled="!isWsConnected || isSubmitting"
              class="rounded-pill px-2.5 py-1.5 text-xs transition-colors disabled:opacity-40"
              :class="voice.status.value === 'recording' ? 'bg-danger-soft text-danger-foreground font-medium' : voice.status.value === 'transcribing' ? 'bg-accent/15 text-accent font-medium' : 'text-ink-secondary hover:text-ink hover:bg-ink/[0.06]'"
              @click="handleVoiceToggle"
            >
              {{ voice.status.value === 'recording' ? '停止录音' : voice.status.value === 'transcribing' ? '转写中…' : '语音' }}
            </button>
          </div>
          <button type="button" data-testid="qc-send-btn" :disabled="!canSend" class="rounded-pill bg-accent text-accent-foreground px-4 py-1.5 text-xs font-medium shadow-glass-sm hover:opacity-90 disabled:opacity-40 disabled:pointer-events-none transition-opacity" @click="handleSubmit">
            {{ isSubmitting ? '发送中…' : '发送' }}
          </button>
        </div>
      </template>
    </div>
  </div>
</template>
