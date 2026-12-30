<script setup lang="ts">
import { ARTIFACT_KIND_LABELS } from '../utils/artifactCards.js';
import type { ComposerArtifactAnnotation } from '../utils/artifactAnnotations.js';

const PREVIEW_MAX_CHARS = 72;

const props = withDefaults(
  defineProps<{
    annotations: readonly ComposerArtifactAnnotation[];
    overflowNotice?: string | null;
  }>(),
  {
    overflowNotice: null,
  },
);

const emit = defineEmits<{
  remove: [annotationId: string];
}>();

function truncatePreview(value: string | undefined): string | null {
  if (!value) return null;
  const compact = value.replace(/\s+/g, ' ').trim();
  if (compact.length === 0) return null;
  return compact.length > PREVIEW_MAX_CHARS
    ? `${compact.slice(0, PREVIEW_MAX_CHARS)}…`
    : compact;
}
</script>

<template>
  <div
    v-if="props.annotations.length > 0 || props.overflowNotice"
    data-testid="composer-annotation-strip"
    class="mx-auto w-full max-w-[660px] space-y-1.5"
  >
    <div
      v-if="props.overflowNotice"
      data-testid="composer-annotation-overflow-notice"
      role="alert"
      class="liquid-glass rounded-item px-3 py-1.5 text-xs text-danger-foreground bg-danger-soft ring-1 ring-inset ring-danger/25"
    >
      {{ props.overflowNotice }}
    </div>

    <div
      v-if="props.annotations.length > 0"
      class="flex flex-wrap items-stretch gap-1.5"
    >
      <div
        v-for="item in props.annotations"
        :key="item.id"
        data-testid="composer-annotation-chip"
        :data-annotation-id="item.id"
        :data-artifact-id="item.artifactId"
        class="liquid-glass rounded-item pl-2.5 pr-1.5 py-1.5 max-w-full sm:max-w-[320px] flex items-start gap-2 ring-1 ring-inset ring-accent/25"
      >
        <div class="min-w-0 flex-1 space-y-0.5">
          <div class="flex items-center gap-1.5 min-w-0">
            <span
              data-testid="composer-annotation-kind"
              class="shrink-0 rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent"
            >
              {{ ARTIFACT_KIND_LABELS[item.kind] }}
            </span>
            <span
              data-testid="composer-annotation-title"
              class="text-xs font-medium text-ink truncate"
              :title="item.title"
            >
              {{ item.title }}
            </span>
            <span
              data-testid="composer-annotation-version"
              class="shrink-0 text-[10px] font-mono text-ink-muted"
            >
              v{{ item.version }}
            </span>
          </div>

          <p
            v-if="truncatePreview(item.quote)"
            data-testid="composer-annotation-quote"
            class="text-[11px] text-ink-secondary truncate border-l-2 border-accent/40 pl-1.5"
            :title="item.quote"
          >
            {{ truncatePreview(item.quote) }}
          </p>

          <p
            v-if="truncatePreview(item.note)"
            data-testid="composer-annotation-note"
            class="text-[11px] text-ink truncate"
            :title="item.note"
          >
            批注：{{ truncatePreview(item.note) }}
          </p>
        </div>

        <button
          type="button"
          data-testid="composer-annotation-remove-btn"
          :aria-label="`移除批注 ${item.title}`"
          class="shrink-0 min-h-[24px] min-w-[24px] rounded-pill inline-flex items-center justify-center text-xs text-ink-muted hover:text-ink hover:bg-ink/[0.08] transition-colors"
          @click="emit('remove', item.id)"
        >
          ×
        </button>
      </div>
    </div>
  </div>
</template>
