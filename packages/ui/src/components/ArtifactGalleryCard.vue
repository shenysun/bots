<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { ArtifactSummaryDto, BotDto, GroupDto } from '@bots/protocol';
import {
  ARTIFACT_KIND_LABELS,
  formatArtifactUpdatedAt,
} from '../utils/artifactCards.js';
import {
  extractMarkdownPlainExcerpt,
  resolveArtifactAuthorName,
  resolveArtifactSourceInfo,
} from '../utils/artifactGallery.js';
import {
  buildSandboxedHtmlSrcdoc,
  buildSandboxedSvgSrcdoc,
} from '../utils/artifactSandbox.js';

const props = withDefaults(
  defineProps<{
    artifact: ArtifactSummaryDto;
    bots?: readonly BotDto[];
    groups?: readonly GroupDto[];
    coverContent?: string | null;
    allowHtmlMount?: boolean;
    pinning?: boolean;
  }>(),
  {
    bots: () => [],
    groups: () => [],
    coverContent: null,
    allowHtmlMount: false,
    pinning: false,
  },
);

const emit = defineEmits<{
  visibilityChange: [artifactId: string, visible: boolean];
  openViewer: [artifact: ArtifactSummaryDto];
  openAsSpace: [artifact: ArtifactSummaryDto];
  share: [artifact: ArtifactSummaryDto];
  jumpToSource: [artifact: ArtifactSummaryDto];
  delete: [artifact: ArtifactSummaryDto];
}>();

const cardRef = ref<HTMLElement | null>(null);
let observer: IntersectionObserver | null = null;
let lastVisible = false;

onMounted(() => {
  if (typeof IntersectionObserver === 'undefined' || !cardRef.value) {
    return;
  }
  observer = new IntersectionObserver(
    (entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const nextVisible = Boolean(entry.isIntersecting);
      if (nextVisible !== lastVisible) {
        lastVisible = nextVisible;
        emit('visibilityChange', props.artifact.id, nextVisible);
      }
    },
    { threshold: 0.05 },
  );
  observer.observe(cardRef.value);
});

onBeforeUnmount(() => {
  if (observer) {
    observer.disconnect();
    observer = null;
  }
  if (lastVisible) {
    lastVisible = false;
    emit('visibilityChange', props.artifact.id, false);
  }
});

const kindLabel = computed(() => ARTIFACT_KIND_LABELS[props.artifact.kind]);

const sourceInfo = computed(() =>
  resolveArtifactSourceInfo(
    props.artifact.sourceSessionId,
    props.bots,
    props.groups,
  ),
);

const authorName = computed(() =>
  resolveArtifactAuthorName(props.artifact, props.bots),
);

const formattedUpdatedAt = computed(() =>
  formatArtifactUpdatedAt(props.artifact.updatedAt),
);

const sourceButtonTitle = computed(() => {
  if (!sourceInfo.value.isFallback) {
    return `前往来源对话：${sourceInfo.value.label}`;
  }
  if (sourceInfo.value.fallbackBotName) {
    return `${sourceInfo.value.label}，将跳转到默认 Bot（${sourceInfo.value.fallbackBotName}）`;
  }
  return `${sourceInfo.value.label}，暂无可用默认 Bot`;
});

const htmlSrcdoc = computed<string | null>(() => {
  if (
    props.artifact.kind !== 'html' ||
    !props.allowHtmlMount ||
    !props.coverContent
  ) {
    return null;
  }
  return buildSandboxedHtmlSrcdoc(props.coverContent, {
    artifactId: props.artifact.id,
    mode: 'readonly',
  }).srcdoc;
});

const svgSrcdoc = computed<string | null>(() => {
  if (props.artifact.kind !== 'svg' || !props.coverContent) {
    return null;
  }
  return buildSandboxedSvgSrcdoc(props.coverContent);
});

const markdownExcerpt = computed<string | null>(() => {
  if (props.artifact.kind !== 'markdown' || !props.coverContent) {
    return null;
  }
  const text = extractMarkdownPlainExcerpt(props.coverContent, 240);
  return text.length > 0 ? text : null;
});
</script>

<template>
  <article
    ref="cardRef"
    :data-testid="`gallery-card-${props.artifact.id}`"
    data-artifact-gallery-card="true"
    class="liquid-glass rounded-card border border-hairline overflow-hidden flex flex-col transition-shadow duration-150 hover:shadow-glass"
  >
    <button
      type="button"
      data-testid="gallery-card-body-btn"
      class="group flex-1 flex flex-col text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
      @click="emit('openViewer', props.artifact)"
    >
      <!-- Cover preview area -->
      <div
        class="relative w-full aspect-[16/10] overflow-hidden border-b border-hairline bg-code/70"
      >
        <iframe
          v-if="htmlSrcdoc"
          data-testid="gallery-card-html-iframe"
          sandbox="allow-scripts"
          referrerpolicy="no-referrer"
          :srcdoc="htmlSrcdoc"
          tabindex="-1"
          aria-hidden="true"
          class="pointer-events-none block w-[200%] h-[200%] origin-top-left scale-50 border-0 bg-white"
        />

        <iframe
          v-else-if="svgSrcdoc"
          data-testid="gallery-card-svg-iframe"
          sandbox=""
          referrerpolicy="no-referrer"
          :srcdoc="svgSrcdoc"
          tabindex="-1"
          aria-hidden="true"
          class="pointer-events-none block w-full h-full border-0 bg-transparent"
        />

        <div
          v-else-if="markdownExcerpt"
          data-testid="gallery-card-markdown-excerpt"
          class="w-full h-full p-3.5 text-[11px] leading-relaxed text-ink-secondary whitespace-pre-line overflow-hidden line-clamp-6"
        >
          {{ markdownExcerpt }}
        </div>

        <div
          v-else
          data-testid="gallery-card-metadata-cover"
          class="w-full h-full p-4 flex flex-col justify-between bg-gradient-to-br from-surface-elevated/90 via-code/60 to-accent-soft/40"
        >
          <div class="flex items-center justify-between gap-2">
            <span
              class="rounded-pill bg-surface/80 border border-hairline px-2 py-0.5 text-[10px] font-medium text-ink-secondary"
            >
              {{ kindLabel }}
            </span>
            <span class="text-[11px] font-mono text-ink-muted">
              v{{ props.artifact.currentVersion }}
            </span>
          </div>
          <div class="min-w-0">
            <div class="text-xs font-semibold text-ink line-clamp-2">
              {{ props.artifact.title }}
            </div>
            <p
              v-if="props.artifact.summary"
              class="mt-1 text-[11px] text-ink-secondary line-clamp-2"
            >
              {{ props.artifact.summary }}
            </p>
          </div>
        </div>

        <!-- Floating badges -->
        <div
          class="pointer-events-none absolute top-2.5 left-2.5 flex items-center gap-1.5"
        >
          <span
            data-testid="gallery-card-kind-badge"
            class="rounded-pill bg-surface/90 backdrop-blur-xs border border-hairline px-2 py-0.5 text-[10px] font-medium text-accent shadow-xs"
          >
            {{ kindLabel }}
          </span>
          <span
            v-if="props.artifact.pinned"
            data-testid="gallery-card-space-badge"
            class="rounded-pill bg-accent text-accent-foreground px-2 py-0.5 text-[10px] font-medium shadow-xs"
          >
            Space
          </span>
        </div>
      </div>

      <!-- Metadata body -->
      <div class="p-3.5 flex-1 flex flex-col gap-1.5 min-w-0 w-full">
        <div class="flex items-start justify-between gap-2">
          <h3
            data-testid="gallery-card-title"
            class="text-sm font-semibold text-ink line-clamp-1 group-hover:text-accent transition-colors"
          >
            {{ props.artifact.title }}
          </h3>
          <span
            class="shrink-0 rounded-pill bg-code border border-hairline px-1.5 py-0.5 text-[10px] font-mono text-ink-secondary"
          >
            v{{ props.artifact.currentVersion }}
          </span>
        </div>

        <p
          v-if="props.artifact.summary"
          data-testid="gallery-card-summary"
          class="text-xs text-ink-secondary line-clamp-2"
        >
          {{ props.artifact.summary }}
        </p>

        <div
          class="mt-auto pt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-ink-muted"
        >
          <span data-testid="gallery-card-source-label" class="truncate max-w-[140px]">
            {{ sourceInfo.label }}
          </span>
          <span aria-hidden="true">·</span>
          <span data-testid="gallery-card-author-label" class="truncate max-w-[110px]">
            {{ authorName }}
          </span>
          <time
            data-testid="gallery-card-updated-at"
            :datetime="props.artifact.updatedAt"
            class="ml-auto shrink-0 font-mono text-[10px]"
          >
            {{ formattedUpdatedAt }}
          </time>
        </div>
      </div>
    </button>

    <!-- Quick actions -->
    <div
      class="px-3 py-2 border-t border-hairline bg-surface/40 flex items-center justify-between gap-1.5"
    >
      <div class="flex items-center gap-1 min-w-0">
        <button
          type="button"
          data-testid="gallery-card-space-btn"
          :disabled="props.pinning"
          :title="props.artifact.pinned ? '打开 Space' : '固定并打开 Space'"
          class="h-7 rounded-pill border px-2.5 text-[11px] font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          :class="
            props.artifact.pinned
              ? 'border-accent/40 bg-accent-soft text-accent'
              : 'border-hairline text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink'
          "
          @click="emit('openAsSpace', props.artifact)"
        >
          {{ props.pinning ? '固定中…' : 'Space' }}
        </button>

        <button
          type="button"
          data-testid="gallery-card-share-btn"
          title="分享链接"
          class="h-7 rounded-pill border border-hairline px-2.5 text-[11px] font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
          @click="emit('share', props.artifact)"
        >
          分享
        </button>

        <button
          type="button"
          data-testid="gallery-card-source-btn"
          :disabled="!sourceInfo.targetSessionId"
          :title="sourceButtonTitle"
          class="h-7 rounded-pill border border-hairline px-2.5 text-[11px] font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
          @click="emit('jumpToSource', props.artifact)"
        >
          来源
        </button>
      </div>

      <button
        type="button"
        data-testid="gallery-card-delete-btn"
        aria-label="删除产物"
        title="删除交互产物"
        class="h-7 rounded-pill border border-hairline px-2.5 text-[11px] font-medium text-danger-foreground hover:bg-danger-soft transition-colors shrink-0"
        @click="emit('delete', props.artifact)"
      >
        删除
      </button>
    </div>
  </article>
</template>
