<script setup lang="ts">
import { computed } from 'vue';
import type { UserDto } from '@bots/protocol';
import type { WsConnectionStatus } from '@bots/client-core';
import { formatWsStatusLabel } from '../utils/botVisualState.js';

const props = withDefaults(
  defineProps<{
    user: UserDto;
    wsStatus: WsConnectionStatus;
    artifactCount?: number;
    isGalleryOpen?: boolean;
    connectorCount?: number;
    routineCount?: number;
    attentionCount?: number;
  }>(),
  {
    artifactCount: 0,
    isGalleryOpen: false,
    connectorCount: 0,
    routineCount: 0,
    attentionCount: 0,
  },
);

const emit = defineEmits<{
  openArtifactGallery: [];
  openMarketplace: [];
  openRoutines: [];
  openActivity: [];
  openConnectors: [];
  openSettings: [];
  logout: [];
}>();

const userInitial = computed(() => {
  const source =
    props.user.displayName?.trim() || props.user.email?.trim() || 'U';
  return source.charAt(0).toUpperCase();
});

function statusDotClass(status: WsConnectionStatus): string {
  switch (status) {
    case 'connected':
      return 'bg-ok shadow-[0_0_8px_var(--ok)]';
    case 'connecting':
    case 'reconnecting':
      return 'bg-warn animate-pulse';
    default:
      return 'bg-ink-muted';
  }
}
</script>

<template>
  <div
    class="border-t border-hairline px-3 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] space-y-1.5 shrink-0"
  >
    <button
      type="button"
      data-testid="open-artifact-gallery-btn"
      aria-label="打开产物库"
      title="浏览并管理全部交互产物"
      :aria-current="props.isGalleryOpen ? 'page' : undefined"
      class="liquid-interactive w-full min-h-[40px] flex items-center justify-between gap-2 rounded-item px-2.5 py-1.5 text-left transition-colors duration-200 ease-liquid"
      :class="
        props.isGalleryOpen
          ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm ring-1 ring-inset ring-white/40 dark:ring-white/10'
          : 'hover:bg-[var(--glass-item-hover)]'
      "
      @click="emit('openArtifactGallery')"
    >
      <span class="inline-flex items-center gap-2 text-xs font-medium text-ink">
        <svg class="w-4 h-4 text-ink-secondary shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
          <rect x="3" y="3" width="7" height="7" rx="1.5" />
          <rect x="14" y="3" width="7" height="7" rx="1.5" />
          <rect x="3" y="14" width="7" height="7" rx="1.5" />
          <rect x="14" y="14" width="7" height="7" rx="1.5" />
        </svg>
        <span>产物</span>
      </span>
      <span
        v-if="props.artifactCount > 0"
        data-testid="sidebar-artifact-count"
        class="rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-semibold text-accent tabular-nums"
      >
        {{ props.artifactCount }}
      </span>
    </button>

    <button
      type="button"
      data-testid="open-marketplace-modal-btn"
      aria-label="打开 Bot 市场"
      title="浏览与安装社区发布的 Bot 模板"
      class="liquid-interactive w-full min-h-[40px] flex items-center justify-between gap-2 rounded-item px-2.5 py-1.5 text-left hover:bg-[var(--glass-item-hover)] transition-colors duration-200 ease-liquid"
      @click="emit('openMarketplace')"
    >
      <span class="inline-flex items-center gap-2 text-xs font-medium text-ink">
        <svg class="w-4 h-4 text-ink-secondary shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
          <path stroke-linecap="round" stroke-linejoin="round" d="M3 9l1.5-5h15L21 9M5 9v10a1 1 0 001 1h12a1 1 0 001-1V9M3 9a3 3 0 006 0 3 3 0 006 0 3 3 0 006 0" />
        </svg>
        <span>市场</span>
      </span>
    </button>

    <button
      type="button"
      data-testid="open-activity-drawer-btn"
      aria-label="打开动态与待处理"
      title="查看待审批操作与例程运行动态"
      class="liquid-interactive w-full min-h-[40px] flex items-center justify-between gap-2 rounded-item px-2.5 py-1.5 text-left hover:bg-[var(--glass-item-hover)] transition-colors duration-200 ease-liquid"
      @click="emit('openActivity')"
    >
      <span class="inline-flex items-center gap-2 text-xs font-medium text-ink">
        <svg class="w-4 h-4 text-ink-secondary shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
          <path stroke-linecap="round" stroke-linejoin="round" d="M15 17h5l-1.4-1.4A2 2 0 0 1 18 14.2V11a6 6 0 1 0-12 0v3.2a2 2 0 0 1-.6 1.4L4 17h5m6 0a3 3 0 1 1-6 0m6 0H9" />
        </svg>
        <span>动态</span>
      </span>
      <span
        v-if="props.attentionCount > 0"
        data-testid="sidebar-attention-count"
        class="rounded-pill bg-warn-soft px-2 py-0.5 text-[10px] font-semibold text-warn-foreground tabular-nums"
      >
        {{ props.attentionCount }}
      </span>
    </button>

    <button
      type="button"
      data-testid="open-routines-drawer-btn"
      aria-label="打开例程总览"
      title="查看并管理定时与 Webhook 例程"
      class="liquid-interactive w-full min-h-[40px] flex items-center justify-between gap-2 rounded-item px-2.5 py-1.5 text-left hover:bg-[var(--glass-item-hover)] transition-colors duration-200 ease-liquid"
      @click="emit('openRoutines')"
    >
      <span class="inline-flex items-center gap-2 text-xs font-medium text-ink">
        <svg class="w-4 h-4 text-ink-secondary shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
          <circle cx="12" cy="12" r="9" />
          <path stroke-linecap="round" stroke-linejoin="round" d="M12 7v5l3 2" />
        </svg>
        <span>例程</span>
      </span>
      <span
        v-if="props.routineCount > 0"
        data-testid="sidebar-routine-count"
        class="rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-semibold text-accent"
      >
        {{ props.routineCount }}
      </span>
    </button>

    <button
      type="button"
      data-testid="open-connectors-modal-btn"
      aria-label="打开外部连接器"
      title="连接外部 MCP 服务与凭据"
      class="liquid-interactive w-full min-h-[40px] flex items-center justify-between gap-2 rounded-item px-2.5 py-1.5 text-left hover:bg-[var(--glass-item-hover)] transition-colors duration-200 ease-liquid"
      @click="emit('openConnectors')"
    >
      <span class="inline-flex items-center gap-2 text-xs font-medium text-ink">
        <svg class="w-4 h-4 text-ink-secondary shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
          <path stroke-linecap="round" stroke-linejoin="round" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
        </svg>
        <span>连接器</span>
      </span>
      <span
        v-if="props.connectorCount > 0"
        data-testid="sidebar-connector-count"
        class="rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-semibold text-accent"
      >
        {{ props.connectorCount }}
      </span>
    </button>

    <button
      type="button"
      data-testid="open-settings-drawer-btn"
      aria-label="打开账号与设备设置"
      title="账号、桌面宿主与外观设置"
      class="liquid-interactive w-full min-h-[44px] flex items-center justify-between gap-2 rounded-item px-2 py-1.5 text-left hover:bg-[var(--glass-item-hover)] transition-colors duration-200 ease-liquid"
      @click="emit('openSettings')"
    >
      <div class="flex items-center gap-2.5 min-w-0">
        <span
          class="w-7 h-7 rounded-pill bg-accent-soft text-accent text-xs font-semibold flex items-center justify-center shrink-0"
        >
          {{ userInitial }}
        </span>
        <div class="min-w-0">
          <div class="text-xs font-medium text-ink truncate">
            {{ props.user.displayName }}
          </div>
          <div class="text-[11px] text-ink-muted truncate">
            {{ props.user.email }}
          </div>
        </div>
      </div>
      <div
        role="status"
        aria-live="polite"
        class="flex items-center gap-1.5 shrink-0"
        :title="`实时连接：${formatWsStatusLabel(props.wsStatus)}`"
      >
        <span
          class="w-2 h-2 rounded-pill"
          :class="statusDotClass(props.wsStatus)"
        />
        <span class="text-[10px] text-ink-secondary">
          {{ formatWsStatusLabel(props.wsStatus) }}
        </span>
        <svg
          class="w-3.5 h-3.5 text-ink-muted shrink-0"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
          aria-hidden="true"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            d="M10.325 4.317a1.724 1.724 0 0 1 3.35 0 1.724 1.724 0 0 0 2.573 1.066 1.724 1.724 0 0 1 2.37 2.37 1.724 1.724 0 0 0 1.065 2.572 1.724 1.724 0 0 1 0 3.35 1.724 1.724 0 0 0-1.066 2.573 1.724 1.724 0 0 1-2.37 2.37 1.724 1.724 0 0 0-2.572 1.065 1.724 1.724 0 0 1-3.35 0 1.724 1.724 0 0 0-2.573-1.066 1.724 1.724 0 0 1-2.37-2.37 1.724 1.724 0 0 0-1.065-2.572 1.724 1.724 0 0 1 0-3.35 1.724 1.724 0 0 0 1.066-2.573 1.724 1.724 0 0 1 2.37-2.37c.996.608 2.296.07 2.572-1.065Z"
          />
          <circle cx="12" cy="12" r="3" />
        </svg>
      </div>
    </button>

    <button
      type="button"
      data-testid="logout-btn"
      class="w-full min-h-[44px] md:min-h-0 rounded-control border border-hairline bg-ink/[0.035] py-1.5 text-xs font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors duration-200 ease-liquid"
      @click="emit('logout')"
    >
      退出登录
    </button>
  </div>
</template>
