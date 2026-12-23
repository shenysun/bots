<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  mapClientPointToViewport,
  type BrowserLiveClientCommand,
  type BrowserLiveFrameMeta,
  type BrowserLiveMode,
} from '@bots/protocol';

export type BrowserLiveViewStatus =
  | 'connecting'
  | 'streaming'
  | 'fallback'
  | 'unavailable'
  | 'closed';

const props = withDefaults(
  defineProps<{
    status: BrowserLiveViewStatus;
    mode?: BrowserLiveMode;
    frameUrl?: string | null;
    frameMeta?: BrowserLiveFrameMeta | null;
    pageUrl?: string;
    pageTitle?: string;
    reason?: string | null;
  }>(),
  {
    mode: 'takeover',
    frameUrl: null,
    frameMeta: null,
    pageUrl: '',
    pageTitle: '',
    reason: null,
  },
);

const emit = defineEmits<{
  close: [];
  setMode: [mode: BrowserLiveMode];
  input: [command: BrowserLiveClientCommand];
}>();

const imgRef = ref<HTMLImageElement | null>(null);
const canInteract = computed(
  () => props.status === 'streaming' && props.mode === 'takeover',
);

const statusLabel = computed(() => {
  switch (props.status) {
    case 'connecting':
      return '正在连接实时画面…';
    case 'streaming':
      return props.mode === 'takeover' ? '实时画面（接管中）' : '实时画面（只读）';
    case 'fallback':
      return '静态快照降级';
    case 'unavailable':
      return '实时画面不可用';
    case 'closed':
      return '已断开';
  }
});

function eventModifiers(e: MouseEvent | KeyboardEvent): number {
  return (
    (e.altKey ? 1 : 0) |
    (e.ctrlKey ? 2 : 0) |
    (e.metaKey ? 4 : 0) |
    (e.shiftKey ? 8 : 0)
  );
}

function mouseButton(button: number): 'left' | 'right' | 'middle' | 'none' {
  if (button === 0) return 'left';
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return 'none';
}

function resolvePointerCoords(e: MouseEvent): { x: number; y: number } | null {
  const el = imgRef.value;
  if (!el || !props.frameMeta) return null;
  return mapClientPointToViewport(
    e.clientX,
    e.clientY,
    el.getBoundingClientRect(),
    props.frameMeta,
  );
}

function toggleMode(): void {
  emit('setMode', props.mode === 'takeover' ? 'view' : 'takeover');
}

function handlePointerDown(e: MouseEvent): void {
  if (!canInteract.value) return;
  const pt = resolvePointerCoords(e);
  if (!pt) return;
  emit('input', {
    type: 'input_mouse',
    event: 'down',
    x: pt.x,
    y: pt.y,
    button: mouseButton(e.button),
    clickCount: 1,
    modifiers: eventModifiers(e),
  });
}

function handlePointerUp(e: MouseEvent): void {
  if (!canInteract.value) return;
  const pt = resolvePointerCoords(e);
  if (!pt) return;
  emit('input', {
    type: 'input_mouse',
    event: 'up',
    x: pt.x,
    y: pt.y,
    button: mouseButton(e.button),
    clickCount: 1,
    modifiers: eventModifiers(e),
  });
}

function handlePointerMove(e: MouseEvent): void {
  if (!canInteract.value) return;
  const pt = resolvePointerCoords(e);
  if (!pt) return;
  emit('input', {
    type: 'input_mouse',
    event: 'move',
    x: pt.x,
    y: pt.y,
    button: 'none',
    clickCount: 0,
    modifiers: eventModifiers(e),
  });
}

function handleWheel(e: WheelEvent): void {
  if (!canInteract.value) return;
  const pt = resolvePointerCoords(e);
  if (!pt) return;
  e.preventDefault();
  emit('input', {
    type: 'input_wheel',
    x: pt.x,
    y: pt.y,
    deltaX: e.deltaX,
    deltaY: e.deltaY,
    modifiers: eventModifiers(e),
  });
}

function handleKeyDown(e: KeyboardEvent): void {
  if (!canInteract.value) return;
  e.preventDefault();
  emit('input', {
    type: 'input_key',
    event: 'keyDown',
    key: e.key,
    code: e.code || undefined,
    text: e.key.length === 1 && !e.ctrlKey && !e.metaKey ? e.key : undefined,
    modifiers: eventModifiers(e),
  });
}

function handleKeyUp(e: KeyboardEvent): void {
  if (!canInteract.value) return;
  e.preventDefault();
  emit('input', {
    type: 'input_key',
    event: 'keyUp',
    key: e.key,
    code: e.code || undefined,
    modifiers: eventModifiers(e),
  });
}

function handlePaste(e: ClipboardEvent): void {
  if (!canInteract.value) return;
  const text = e.clipboardData?.getData('text/plain');
  if (!text) return;
  e.preventDefault();
  emit('input', { type: 'input_text', text });
}
</script>

<template>
  <aside
    data-testid="browser-live-view-panel"
    role="region"
    aria-label="云端浏览器实时画面"
    class="flex flex-col h-full w-full md:w-[460px] shrink-0 border-l border-hairline bg-canvas/95 backdrop-blur-xl z-20"
  >
    <header class="flex items-center justify-between gap-2 px-4 py-3 border-b border-hairline shrink-0">
      <div class="min-w-0">
        <div class="flex items-center gap-2">
          <span
            class="w-2 h-2 rounded-pill shrink-0"
            :class="
              props.status === 'streaming'
                ? 'bg-emerald-500 animate-pulse'
                : props.status === 'fallback'
                  ? 'bg-warn'
                  : 'bg-ink-muted'
            "
          />
          <span data-testid="browser-live-status" class="text-xs font-semibold text-ink truncate">
            {{ statusLabel }}
          </span>
        </div>
        <p
          v-if="props.pageTitle || props.pageUrl"
          data-testid="browser-live-url"
          class="text-[11px] text-ink-muted truncate mt-0.5 font-mono"
        >
          {{ props.pageTitle || props.pageUrl }}
        </p>
      </div>
      <div class="flex items-center gap-1.5 shrink-0">
        <button
          v-if="props.status === 'streaming'"
          type="button"
          data-testid="browser-live-mode-toggle"
          class="rounded-pill border border-hairline px-2.5 py-1 text-xs transition-colors"
          :class="
            props.mode === 'takeover'
              ? 'bg-accent text-accent-foreground border-accent'
              : 'bg-ink/[0.04] text-ink-secondary hover:text-ink hover:bg-ink/[0.08]'
          "
          @click="toggleMode"
        >
          {{ props.mode === 'takeover' ? '切换只读' : '接管操作' }}
        </button>
        <button
          type="button"
          data-testid="browser-live-close-btn"
          class="rounded-pill border border-hairline bg-ink/[0.04] px-2.5 py-1 text-xs text-ink-secondary hover:text-ink hover:bg-ink/[0.08] transition-colors shrink-0"
          @click="emit('close')"
        >
          关闭
        </button>
      </div>
    </header>

    <div
      v-if="props.status === 'fallback'"
      data-testid="browser-live-fallback-banner"
      class="px-4 py-2 bg-warn-soft text-warn-foreground text-[11px] border-b border-warn/20 shrink-0"
    >
      实时流暂不可用，当前显示单次快照：{{ props.reason || '已降级为静态截图' }}
    </div>

    <div
      data-testid="browser-live-stage"
      tabindex="0"
      class="flex-1 min-h-0 flex items-center justify-center p-3 overflow-auto bg-black/5 focus:outline-none"
      @keydown="handleKeyDown"
      @keyup="handleKeyUp"
      @paste="handlePaste"
    >
      <img
        v-if="(props.status === 'streaming' || props.status === 'fallback') && props.frameUrl"
        ref="imgRef"
        data-testid="browser-live-frame-img"
        :src="props.frameUrl"
        :alt="props.pageTitle || '云端浏览器画面'"
        draggable="false"
        class="max-w-full max-h-full rounded-control border border-hairline object-contain bg-white select-none"
        :class="canInteract ? 'cursor-crosshair' : 'cursor-default'"
        @mousedown="handlePointerDown"
        @mouseup="handlePointerUp"
        @mousemove="handlePointerMove"
        @wheel="handleWheel"
        @contextmenu.prevent
      />

      <div
        v-else-if="props.status === 'connecting'"
        data-testid="browser-live-connecting"
        class="text-xs text-ink-secondary"
      >
        正在建立安全画面通道…
      </div>

      <div
        v-else
        data-testid="browser-live-unavailable"
        class="text-center space-y-1.5 px-6"
      >
        <p class="text-xs font-medium text-ink">
          {{ props.status === 'closed' ? '实时画面连接已关闭' : '无法显示实时画面' }}
        </p>
        <p v-if="props.reason" class="text-[11px] text-ink-muted break-words">
          {{ props.reason }}
        </p>
      </div>
    </div>
  </aside>
</template>
