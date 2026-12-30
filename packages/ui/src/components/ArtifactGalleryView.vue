<script setup lang="ts">
import type {
  ArtifactDetailDto,
  ArtifactSummaryDto,
  BotDto,
  GroupDto,
} from '@bots/protocol';
import { ARTIFACT_KIND_LABELS } from '../utils/artifactCards.js';
import type { ArtifactGalleryKindFilter } from '../utils/artifactGallery.js';
import { useArtifactGallery } from '../composables/useArtifactGallery.js';
import ArtifactGalleryCard from './ArtifactGalleryCard.vue';

const props = withDefaults(
  defineProps<{
    artifacts: readonly ArtifactSummaryDto[];
    artifactRevisionsByKey?: Readonly<Record<string, ArtifactDetailDto>>;
    bots?: readonly BotDto[];
    groups?: readonly GroupDto[];
    getArtifact?: (
      artifactId: string,
      version?: number,
    ) => Promise<ArtifactDetailDto>;
    showSidebarToggle?: boolean;
    pinningArtifactIds?: Readonly<Record<string, boolean>>;
    actionError?: string | null;
  }>(),
  {
    artifactRevisionsByKey: () => ({}),
    bots: () => [],
    groups: () => [],
    getArtifact: undefined,
    showSidebarToggle: false,
    pinningArtifactIds: () => ({}),
    actionError: null,
  },
);

const emit = defineEmits<{
  openSidebar: [];
  toggleMobileDrawer: [];
  dismissActionError: [];
  openViewer: [artifact: ArtifactSummaryDto];
  openAsSpace: [artifact: ArtifactSummaryDto];
  share: [artifact: ArtifactSummaryDto];
  jumpToSource: [artifact: ArtifactSummaryDto];
  delete: [artifact: ArtifactSummaryDto];
}>();

const KIND_OPTIONS: ReadonlyArray<{
  readonly value: ArtifactGalleryKindFilter;
  readonly label: string;
}> = [
  { value: 'all', label: '全部' },
  { value: 'html', label: ARTIFACT_KIND_LABELS.html },
  { value: 'markdown', label: ARTIFACT_KIND_LABELS.markdown },
  { value: 'svg', label: ARTIFACT_KIND_LABELS.svg },
  { value: 'mermaid', label: ARTIFACT_KIND_LABELS.mermaid },
];

const gallery = useArtifactGallery({
  artifacts: () => props.artifacts,
  artifactRevisionsByKey: () => props.artifactRevisionsByKey,
  bots: () => props.bots,
  groups: () => props.groups,
  getArtifact: () => props.getArtifact,
});
</script>

<template>
  <section
    data-testid="artifact-gallery-view"
    aria-label="产物库"
    class="flex-1 min-h-0 flex flex-col bg-canvas text-ink overflow-hidden"
  >
    <!-- Header -->
    <header
      class="flex items-center justify-between gap-2 px-3.5 md:px-6 h-14 border-b border-hairline shrink-0"
    >
      <div class="flex items-center gap-2 min-w-0">
        <button
          type="button"
          data-testid="gallery-mobile-sidebar-toggle-btn"
          aria-label="打开导航栏"
          class="md:hidden w-9 h-9 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors shrink-0"
          @click="emit('toggleMobileDrawer')"
        >
          <svg
            class="w-4 h-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
          >
            <path
              stroke-linecap="round"
              stroke-linejoin="round"
              d="M4 6h16M4 12h16M4 18h16"
            />
          </svg>
        </button>

        <button
          v-if="props.showSidebarToggle"
          type="button"
          data-testid="gallery-sidebar-toggle-btn"
          aria-label="展开侧边栏"
          class="hidden md:inline-flex w-8 h-8 rounded-pill items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors shrink-0"
          @click="emit('openSidebar')"
        >
          <svg
            class="w-4 h-4"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
          >
            <rect x="3" y="4" width="18" height="16" rx="3" />
            <path stroke-linecap="round" d="M9 4v16" />
          </svg>
        </button>

        <h1 class="text-sm md:text-base font-semibold text-ink truncate">
          产物库
        </h1>

        <span
          data-testid="gallery-count-badge"
          class="rounded-pill bg-code border border-hairline px-2 py-0.5 text-[11px] font-mono text-ink-secondary shrink-0"
        >
          {{
            gallery.hasActiveFilters.value
              ? `${gallery.filteredArtifacts.value.length} / ${props.artifacts.length}`
              : props.artifacts.length
          }}
        </span>
      </div>
    </header>

    <!-- Filter toolbar -->
    <div
      class="px-3.5 md:px-6 py-3 border-b border-hairline flex flex-col md:flex-row md:items-center gap-2.5 shrink-0 bg-surface/30"
    >
      <div class="relative flex-1 min-w-0 md:max-w-sm">
        <svg
          class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-ink-muted"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="7" />
          <path stroke-linecap="round" d="M20 20l-3.5-3.5" />
        </svg>
        <input
          v-model="gallery.searchQuery.value"
          type="search"
          data-testid="gallery-search-input"
          aria-label="搜索产物"
          placeholder="搜索标题、摘要、来源对话或 Bot…"
          class="w-full h-9 rounded-pill border border-hairline bg-surface pl-8 pr-3 text-xs text-ink placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-accent"
        />
      </div>

      <div class="flex flex-wrap items-center gap-1.5">
        <div
          role="group"
          aria-label="按类型筛选"
          class="flex flex-wrap items-center gap-1"
        >
          <button
            v-for="opt in KIND_OPTIONS"
            :key="opt.value"
            type="button"
            :data-testid="`gallery-filter-kind-${opt.value}`"
            :aria-pressed="gallery.kindFilter.value === opt.value ? 'true' : 'false'"
            class="h-8 rounded-pill border px-3 text-xs font-medium transition-colors"
            :class="
              gallery.kindFilter.value === opt.value
                ? 'border-accent/40 bg-accent-soft text-accent'
                : 'border-hairline text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'
            "
            @click="gallery.kindFilter.value = opt.value"
          >
            {{ opt.label }}
          </button>
        </div>

        <button
          type="button"
          data-testid="gallery-filter-pinned-btn"
          :aria-pressed="gallery.pinnedOnly.value ? 'true' : 'false'"
          class="h-8 rounded-pill border px-3 text-xs font-medium transition-colors"
          :class="
            gallery.pinnedOnly.value
              ? 'border-accent/40 bg-accent text-accent-foreground'
              : 'border-hairline text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'
          "
          @click="gallery.pinnedOnly.value = !gallery.pinnedOnly.value"
        >
          仅看 Spaces
        </button>
      </div>
    </div>

    <!-- Inline action error banner -->
    <div
      v-if="props.actionError"
      data-testid="gallery-action-error"
      role="alert"
      class="mx-3.5 md:mx-6 mt-3 rounded-item border border-danger-foreground/20 bg-danger-soft px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs text-danger-foreground shrink-0"
    >
      <span class="min-w-0 break-words">{{ props.actionError }}</span>
      <button
        type="button"
        data-testid="gallery-action-error-dismiss-btn"
        aria-label="关闭错误提示"
        class="shrink-0 rounded-pill px-2 py-0.5 text-[11px] font-medium hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
        @click="emit('dismissActionError')"
      >
        关闭
      </button>
    </div>

    <!-- Main scrollable body -->
    <div class="flex-1 min-h-0 overflow-y-auto px-3.5 md:px-6 py-4">
      <!-- Empty state -->
      <div
        v-if="props.artifacts.length === 0"
        data-testid="gallery-empty-state"
        class="h-full min-h-[260px] flex flex-col items-center justify-center text-center px-4"
      >
        <div
          class="w-12 h-12 rounded-card bg-accent-soft text-accent flex items-center justify-center text-lg font-semibold mb-3"
          aria-hidden="true"
        >
          ✦
        </div>
        <h2 class="text-sm font-semibold text-ink">还没有交互产物</h2>
        <p class="mt-1.5 text-xs text-ink-secondary max-w-sm">
          在对话中让 Bot 生成 HTML、Markdown、SVG 或 Mermaid 产物后，它们会自动汇聚在这里。
        </p>
      </div>

      <!-- No-match state -->
      <div
        v-else-if="gallery.filteredArtifacts.value.length === 0"
        data-testid="gallery-no-match-state"
        class="h-full min-h-[260px] flex flex-col items-center justify-center text-center px-4"
      >
        <h2 class="text-sm font-semibold text-ink">没有找到匹配的产物</h2>
        <p class="mt-1.5 text-xs text-ink-secondary max-w-sm">
          可以尝试更换搜索关键词，或清空当前筛选条件查看全部产物。
        </p>
        <button
          type="button"
          data-testid="gallery-reset-filters-btn"
          class="mt-3 h-8 rounded-pill bg-accent-soft px-4 text-xs font-medium text-accent hover:opacity-90 transition-opacity"
          @click="gallery.resetFilters()"
        >
          清空筛选
        </button>
      </div>

      <!-- Responsive gallery grid -->
      <div
        v-else
        data-testid="artifact-gallery-grid"
        class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4"
      >
        <ArtifactGalleryCard
          v-for="artifact in gallery.filteredArtifacts.value"
          :key="artifact.id"
          :artifact="artifact"
          :bots="props.bots"
          :groups="props.groups"
          :cover-content="gallery.getCoverContent(artifact)"
          :allow-html-mount="gallery.isHtmlCoverMounted(artifact.id)"
          :pinning="Boolean(props.pinningArtifactIds[artifact.id])"
          @visibility-change="gallery.setCardVisible"
          @open-viewer="emit('openViewer', $event)"
          @open-as-space="emit('openAsSpace', $event)"
          @share="emit('share', $event)"
          @jump-to-source="emit('jumpToSource', $event)"
          @delete="emit('delete', $event)"
        />
      </div>
    </div>
  </section>
</template>
