<script setup lang="ts">
import { computed } from 'vue';

export type BrowserLiveViewStatus =
  | 'connecting'
  | 'streaming'
  | 'fallback'
  | 'unavailable'
  | 'closed';

const props = withDefaults(
  defineProps<{
    status: BrowserLiveViewStatus;
    frameUrl?: string | null;
    pageUrl?: string;
    pageTitle?: string;
    reason?: string | null;
  }>(),
  {
    frameUrl: null,
    pageUrl: '',
    pageTitle: '',
    reason: null,
  },
);

const emit = defineEmits<{
  close: [];
}>();

const statusLabel = computed(() => {
  switch (props.status) {
    case 'connecting':
      return '正在连接实时画面…';
    case 'streaming':
      return '实时画面（只读）';
    case 'fallback':
      return '静态快照降级';
    case 'unavailable':
      return '实时画面不可用';
    case 'closed':
      return '已断开';
  }
});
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
      <button
        type="button"
        data-testid="browser-live-close-btn"
        class="rounded-pill border border-hairline bg-ink/[0.04] px-2.5 py-1 text-xs text-ink-secondary hover:text-ink hover:bg-ink/[0.08] transition-colors shrink-0"
        @click="emit('close')"
      >
        关闭
      </button>
    </header>

    <div
      v-if="props.status === 'fallback'"
      data-testid="browser-live-fallback-banner"
      class="px-4 py-2 bg-warn-soft text-warn-foreground text-[11px] border-b border-warn/20 shrink-0"
    >
      实时流暂不可用，当前显示单次快照：{{ props.reason || '已降级为静态截图' }}
    </div>

    <div class="flex-1 min-h-0 flex items-center justify-center p-3 overflow-auto bg-black/5">
      <img
        v-if="(props.status === 'streaming' || props.status === 'fallback') && props.frameUrl"
        data-testid="browser-live-frame-img"
        :src="props.frameUrl"
        :alt="props.pageTitle || '云端浏览器画面'"
        class="max-w-full max-h-full rounded-control border border-hairline object-contain bg-white"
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
