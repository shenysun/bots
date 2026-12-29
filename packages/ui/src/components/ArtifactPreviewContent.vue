<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  ARTIFACT_BRIDGE_CHANNEL,
  ARTIFACT_STATE_MAX_WRITES_PER_SECOND,
  ArtifactBridgeGuestMessageSchema,
  createEmptyArtifactState,
  type ArtifactBridgeHostMessage,
  type ArtifactKind,
  type ArtifactStateDto,
  type JsonObject,
} from '@bots/protocol';
import {
  buildSandboxedHtmlSrcdoc,
  buildSandboxedSvgSrcdoc,
} from '../utils/artifactSandbox.js';
import {
  normalizeArtifactSelectionText,
  readContainedDomSelection,
  type ArtifactSelectionCapture,
} from '../utils/artifactSelection.js';
import { renderMermaidDiagram } from '../utils/renderMermaid.js';
import MarkdownContent from './MarkdownContent.vue';

const props = withDefaults(
  defineProps<{
    artifactId?: string;
    kind: ArtifactKind;
    content: string;
    viewMode: 'preview' | 'source';
    title?: string;
    readonly?: boolean;
    selectionResetSignal?: number;
    stateSnapshot?: ArtifactStateDto | null;
    onGetState?: (artifactId: string) => Promise<ArtifactStateDto>;
    onPatchState?: (input: {
      artifactId: string;
      patch: JsonObject;
      expectedVersion?: number;
    }) => Promise<ArtifactStateDto>;
  }>(),
  {
    artifactId: undefined,
    title: undefined,
    readonly: false,
    selectionResetSignal: 0,
    stateSnapshot: null,
    onGetState: undefined,
    onPatchState: undefined,
  },
);

const emit = defineEmits<{
  selectionChange: [capture: ArtifactSelectionCapture | null];
}>();

const iframeEl = ref<HTMLIFrameElement | null>(null);
const hostSelectionContainerRef = ref<HTMLElement | null>(null);
const mermaidSvg = ref<string | null>(null);
const mermaidError = ref<string | null>(null);
const mermaidRendering = ref(false);
let mermaidRequestId = 0;

// Bridge session state (invalidated on document switch / content change / unmount)
const activeSrcdoc = ref('');
const activeNonce = ref<string | null>(null);
let iframeReady = false;
let lastSentVersion = -1;
let writeTimestamps: number[] = [];
let activeSelection: ArtifactSelectionCapture | null = null;

function emitSelection(next: ArtifactSelectionCapture | null): void {
  if (activeSelection === null && next === null) return;
  if (
    activeSelection !== null &&
    next !== null &&
    activeSelection.artifactId === next.artifactId &&
    activeSelection.text === next.text &&
    activeSelection.origin === next.origin
  ) {
    return;
  }
  activeSelection = next;
  emit('selectionChange', next);
}

function currentSnapshotFor(id: string): ArtifactStateDto {
  if (props.stateSnapshot && props.stateSnapshot.artifactId === id) {
    return props.stateSnapshot;
  }
  return createEmptyArtifactState(id);
}

function regenerateHtmlDocument(): void {
  activeNonce.value = null;
  iframeReady = false;
  lastSentVersion = -1;
  writeTimestamps = [];

  if (props.kind !== 'html') {
    activeSrcdoc.value = '';
    return;
  }

  if (!props.artifactId) {
    activeSrcdoc.value = buildSandboxedHtmlSrcdoc(props.content);
    return;
  }

  const built = buildSandboxedHtmlSrcdoc(props.content, {
    artifactId: props.artifactId,
    mode: props.readonly ? 'readonly' : 'interactive',
    initialSnapshot: currentSnapshotFor(props.artifactId),
  });
  activeSrcdoc.value = built.srcdoc;
  activeNonce.value = built.nonce;
}

// Intentionally does NOT depend on `props.stateSnapshot` so state updates never regenerate srcdoc
watch(
  () => [props.kind, props.content, props.artifactId, props.readonly] as const,
  () => {
    emitSelection(null);
    regenerateHtmlDocument();
  },
  { immediate: true },
);

watch(
  () => props.viewMode,
  () => emitSelection(null),
);

watch(
  () => props.selectionResetSignal,
  () => {
    activeSelection = null;
  },
);

const svgSrcdoc = computed(() =>
  props.kind === 'svg' ? buildSandboxedSvgSrcdoc(props.content) : '',
);

function postToGuest(message: ArtifactBridgeHostMessage): void {
  const win = iframeEl.value?.contentWindow;
  if (!win) return;
  win.postMessage(message, '*');
}

function checkWriteRateLimit(): boolean {
  const now = Date.now();
  const cutoff = now - 1000;
  writeTimestamps = writeTimestamps.filter((ts) => ts > cutoff);
  if (writeTimestamps.length >= ARTIFACT_STATE_MAX_WRITES_PER_SECOND) {
    return false;
  }
  writeTimestamps.push(now);
  return true;
}

async function handleWindowMessage(event: MessageEvent): Promise<void> {
  const win = iframeEl.value?.contentWindow;
  const nonce = activeNonce.value;
  const artifactId = props.artifactId;
  if (!win || !nonce || !artifactId) return;
  // Never trust event.origin (always "null" for opaque srcdoc); bind to source + nonce + artifactId
  if (event.source !== win) return;

  const parsed = ArtifactBridgeGuestMessageSchema.safeParse(event.data);
  if (!parsed.success) return;
  const msg = parsed.data;
  if (msg.artifactId !== artifactId || msg.nonce !== nonce) return;

  if (msg.type === 'ready') {
    iframeReady = true;
    const snap = currentSnapshotFor(artifactId);
    lastSentVersion = snap.version;
    postToGuest({
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'state.init',
      artifactId,
      nonce,
      snapshot: snap,
    });
    return;
  }

  if (msg.type === 'selection.changed') {
    if (props.readonly || props.viewMode !== 'preview' || props.kind !== 'html') {
      return;
    }
    const text = normalizeArtifactSelectionText(msg.text);
    emitSelection(text ? { artifactId, text, origin: 'bridge' } : null);
    return;
  }

  if (msg.type === 'state.get') {
    try {
      const snap = props.onGetState
        ? await props.onGetState(artifactId)
        : currentSnapshotFor(artifactId);
      if (activeNonce.value !== nonce) return;
      lastSentVersion = Math.max(lastSentVersion, snap.version);
      postToGuest({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'state.result',
        reqId: msg.reqId,
        artifactId,
        nonce,
        ok: true,
        snapshot: snap,
      });
    } catch (err) {
      if (activeNonce.value !== nonce) return;
      postToGuest({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'state.result',
        reqId: msg.reqId,
        artifactId,
        nonce,
        ok: false,
        error: {
          code: extractErrorCode(err) ?? 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'Failed to load state',
        },
      });
    }
    return;
  }

  if (msg.type === 'state.patch') {
    if (props.readonly || !props.onPatchState) {
      postToGuest({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'state.result',
        reqId: msg.reqId,
        artifactId,
        nonce,
        ok: false,
        error: {
          code: 'FORBIDDEN',
          message: 'Artifact state is read-only',
        },
      });
      return;
    }
    if (!checkWriteRateLimit()) {
      postToGuest({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'state.result',
        reqId: msg.reqId,
        artifactId,
        nonce,
        ok: false,
        error: {
          code: 'RATE_LIMITED',
          message: `Too many state updates (max ${ARTIFACT_STATE_MAX_WRITES_PER_SECOND}/sec)`,
        },
      });
      return;
    }
    try {
      const snap = await props.onPatchState({
        artifactId,
        patch: msg.patch,
        expectedVersion: msg.expectedVersion,
      });
      if (activeNonce.value !== nonce) return;
      lastSentVersion = Math.max(lastSentVersion, snap.version);
      postToGuest({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'state.result',
        reqId: msg.reqId,
        artifactId,
        nonce,
        ok: true,
        snapshot: snap,
      });
    } catch (err) {
      if (activeNonce.value !== nonce) return;
      postToGuest({
        channel: ARTIFACT_BRIDGE_CHANNEL,
        type: 'state.result',
        reqId: msg.reqId,
        artifactId,
        nonce,
        ok: false,
        error: {
          code: extractErrorCode(err) ?? 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : 'Failed to save state',
          details: extractErrorDetails(err),
        },
      });
    }
  }
}

function extractErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function extractErrorDetails(err: unknown): unknown {
  if (typeof err === 'object' && err !== null && 'details' in err) {
    return (err as { details?: unknown }).details;
  }
  return undefined;
}

// Push live server state updates into the iframe without regenerating srcdoc
watch(
  () => props.stateSnapshot,
  (snapshot) => {
    if (!snapshot || !iframeReady || !activeNonce.value || !props.artifactId) {
      return;
    }
    if (snapshot.artifactId !== props.artifactId) return;
    if (snapshot.version < lastSentVersion) return;
    lastSentVersion = snapshot.version;
    postToGuest({
      channel: ARTIFACT_BRIDGE_CHANNEL,
      type: 'state.updated',
      artifactId: props.artifactId,
      nonce: activeNonce.value,
      snapshot,
    });
  },
);

function handleDocumentSelectionChange(): void {
  if (props.readonly || !props.artifactId) return;
  const container = hostSelectionContainerRef.value;
  if (!container) return;
  const text = readContainedDomSelection(container, document.getSelection());
  if (text === undefined) return;
  emitSelection(
    text ? { artifactId: props.artifactId, text, origin: 'dom' } : null,
  );
}

onMounted(() => {
  window.addEventListener('message', handleWindowMessage);
  document.addEventListener('selectionchange', handleDocumentSelectionChange);
});

onBeforeUnmount(() => {
  activeNonce.value = null;
  iframeReady = false;
  emitSelection(null);
  window.removeEventListener('message', handleWindowMessage);
  document.removeEventListener('selectionchange', handleDocumentSelectionChange);
});

watch(
  () => [props.kind, props.content, props.viewMode] as const,
  async ([kind, content, viewMode]) => {
    if (kind !== 'mermaid' || viewMode !== 'preview') {
      return;
    }
    const reqId = ++mermaidRequestId;
    mermaidRendering.value = true;
    mermaidError.value = null;
    const result = await renderMermaidDiagram(content);
    if (reqId !== mermaidRequestId) return;
    mermaidRendering.value = false;
    if (result.ok) {
      mermaidSvg.value = result.svg;
      mermaidError.value = null;
    } else {
      mermaidSvg.value = null;
      mermaidError.value = result.error;
    }
  },
  { immediate: true },
);
</script>

<template>
  <!-- Raw Source Code View -->
  <div
    v-if="props.viewMode === 'source'"
    ref="hostSelectionContainerRef"
    data-testid="artifact-source-view"
    class="flex-1 min-h-0 overflow-auto p-4 bg-code"
  >
    <pre
      class="text-xs leading-relaxed font-mono text-ink whitespace-pre-wrap break-words select-text"
    ><code>{{ props.content }}</code></pre>
  </div>

  <!-- HTML: Opaque-origin zero-network sandboxed iframe -->
  <iframe
    v-else-if="props.kind === 'html'"
    ref="iframeEl"
    data-testid="artifact-html-iframe"
    :title="props.title ? `预览：${props.title}` : 'HTML Artifact 预览'"
    sandbox="allow-scripts"
    referrerpolicy="no-referrer"
    :srcdoc="activeSrcdoc"
    class="flex-1 min-h-0 w-full h-full border-0 bg-white"
  />

  <!-- SVG: Zero-script sandboxed iframe + DOMPurify defense-in-depth -->
  <iframe
    v-else-if="props.kind === 'svg'"
    data-testid="artifact-svg-iframe"
    :title="props.title ? `预览：${props.title}` : 'SVG Artifact 预览'"
    sandbox=""
    referrerpolicy="no-referrer"
    :srcdoc="svgSrcdoc"
    class="flex-1 min-h-0 w-full h-full border-0 bg-transparent"
  />

  <!-- Markdown: Reuses existing sanitized MarkdownContent -->
  <div
    v-else-if="props.kind === 'markdown'"
    ref="hostSelectionContainerRef"
    data-testid="artifact-markdown-view"
    class="flex-1 min-h-0 overflow-y-auto px-5 py-5"
  >
    <MarkdownContent :content="props.content" />
  </div>

  <!-- Mermaid: Locally bundled strict renderer with syntax-error fallback -->
  <div
    v-else-if="props.kind === 'mermaid'"
    class="flex-1 min-h-0 overflow-auto p-4 flex flex-col"
  >
    <div
      v-if="mermaidRendering"
      class="flex-1 flex items-center justify-center text-xs text-ink-secondary"
    >
      正在渲染 Mermaid 图表…
    </div>
    <div
      v-else-if="mermaidError"
      data-testid="artifact-mermaid-error"
      role="alert"
      class="rounded-item border border-danger/30 bg-danger-soft p-4 space-y-2 text-xs text-danger-foreground"
    >
      <div class="font-semibold">Mermaid 语法解析失败</div>
      <p class="font-mono break-words opacity-90">{{ mermaidError }}</p>
      <pre
        class="mt-2 rounded-item bg-code p-3 text-[11px] text-ink font-mono overflow-x-auto whitespace-pre-wrap"
      ><code>{{ props.content }}</code></pre>
    </div>
    <div
      v-else-if="mermaidSvg"
      ref="hostSelectionContainerRef"
      data-testid="artifact-mermaid-view"
      class="flex-1 flex items-center justify-center [&_svg]:max-w-full [&_svg]:h-auto"
      v-html="mermaidSvg"
    />
  </div>
</template>
