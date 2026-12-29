<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ArtifactKind } from '@bots/protocol';
import {
  MAX_ANNOTATION_NOTE_CHARS,
  MAX_ANNOTATION_QUOTE_CHARS,
  normalizeAnnotationText,
} from '../utils/artifactAnnotations.js';
import { ARTIFACT_KIND_LABELS } from '../utils/artifactCards.js';
import type { ArtifactSelectionCapture } from '../utils/artifactSelection.js';

export interface ArtifactAnnotationDraft {
  readonly quote?: string;
  readonly note?: string;
}

const props = withDefaults(
  defineProps<{
    artifactId: string;
    artifactVersion: number;
    artifactTitle: string;
    artifactKind: ArtifactKind;
    selection?: ArtifactSelectionCapture | null;
    disabled?: boolean;
    notice?: string | null;
  }>(),
  {
    selection: null,
    disabled: false,
    notice: null,
  },
);

const emit = defineEmits<{
  attach: [payload: ArtifactAnnotationDraft];
  clearQuote: [];
}>();

const barRef = ref<HTMLElement | null>(null);
const isExpanded = ref(false);
const manuallyExpanded = ref(false);
const draftQuote = ref<string | null>(null);
const note = ref('');

function isBarFocused(): boolean {
  if (typeof document === 'undefined' || !barRef.value) return false;
  return barRef.value.contains(document.activeElement);
}

function resetDraft(): void {
  draftQuote.value = null;
  note.value = '';
  isExpanded.value = false;
  manuallyExpanded.value = false;
}

watch(
  () => [props.artifactId, props.artifactVersion] as const,
  () => {
    resetDraft();
  },
);

watch(
  () => props.selection,
  (next) => {
    if (next && next.artifactId === props.artifactId) {
      const normalized = normalizeAnnotationText(
        next.text,
        MAX_ANNOTATION_QUOTE_CHARS,
      );
      if (normalized) {
        draftQuote.value = normalized;
        isExpanded.value = true;
        return;
      }
    }
    if (next === null && note.value.trim().length === 0 && !isBarFocused()) {
      draftQuote.value = null;
      if (!manuallyExpanded.value) {
        isExpanded.value = false;
      }
    }
  },
  { immediate: true },
);

const noteLength = computed(() => note.value.length);

function handleExpand(): void {
  manuallyExpanded.value = true;
  isExpanded.value = true;
}

function handleCollapse(): void {
  manuallyExpanded.value = false;
  isExpanded.value = false;
}

function handleClearQuote(): void {
  draftQuote.value = null;
  manuallyExpanded.value = true;
  emit('clearQuote');
}

function handleSubmit(): void {
  if (props.disabled) return;
  const normalizedQuote = normalizeAnnotationText(
    draftQuote.value ?? undefined,
    MAX_ANNOTATION_QUOTE_CHARS,
  );
  const normalizedNote = normalizeAnnotationText(
    note.value,
    MAX_ANNOTATION_NOTE_CHARS,
  );
  emit('attach', {
    ...(normalizedQuote !== undefined ? { quote: normalizedQuote } : {}),
    ...(normalizedNote !== undefined ? { note: normalizedNote } : {}),
  });
  resetDraft();
}

function handleNoteKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    handleSubmit();
  }
}
</script>

<template>
  <footer
    ref="barRef"
    data-testid="artifact-annotation-bar"
    class="shrink-0 border-t border-hairline bg-surface/60 px-3.5 py-2.5"
  >
    <!-- Compact Trigger Row -->
    <div
      v-if="!isExpanded"
      class="flex items-center justify-between gap-2"
    >
      <span class="text-[11px] text-ink-muted truncate">
        {{
          props.artifactKind === 'svg'
            ? '可为整份 SVG 产物添加批注追问'
            : '选中正文可直接引用，或点击添加整份产物批注'
        }}
      </span>

      <button
        type="button"
        data-testid="artifact-annotation-trigger-btn"
        class="shrink-0 min-h-[36px] md:min-h-[30px] rounded-pill border border-hairline bg-code px-3 py-1 text-xs font-medium text-ink inline-flex items-center gap-1.5 hover:bg-[var(--glass-item-hover)] transition-colors"
        @click="handleExpand"
      >
        <svg
          class="w-3.5 h-3.5 text-accent"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          aria-hidden="true"
        >
          <path
            stroke-linecap="round"
            stroke-linejoin="round"
            d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"
          />
        </svg>
        <span>引用 / 批注追问</span>
      </button>
    </div>

    <!-- Expanded Quote & Note Editor -->
    <form
      v-else
      data-testid="artifact-annotation-editor"
      class="space-y-2"
      @submit.prevent="handleSubmit"
    >
      <div class="flex items-start justify-between gap-2">
        <div
          v-if="draftQuote"
          data-testid="artifact-annotation-quote"
          class="min-w-0 flex-1 flex items-start gap-2 rounded-item border-l-2 border-accent bg-accent-soft/40 px-2.5 py-1.5 text-xs text-ink-secondary"
        >
          <p class="min-w-0 flex-1 line-clamp-2 break-words whitespace-pre-wrap">
            {{ draftQuote }}
          </p>
          <button
            type="button"
            data-testid="artifact-annotation-clear-quote-btn"
            aria-label="清除引用"
            class="shrink-0 min-h-[24px] min-w-[24px] rounded-pill inline-flex items-center justify-center text-ink-muted hover:text-ink hover:bg-ink/[0.08] transition-colors"
            @click="handleClearQuote"
          >
            ×
          </button>
        </div>

        <div
          v-else
          data-testid="artifact-annotation-whole-hint"
          class="min-w-0 flex-1 flex items-center gap-1.5 text-xs text-ink-secondary py-1"
        >
          <span class="shrink-0 rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
            {{ ARTIFACT_KIND_LABELS[props.artifactKind] }}
          </span>
          <span class="truncate">
            整份产物 · {{ props.artifactTitle }} v{{ props.artifactVersion }}
          </span>
        </div>

        <button
          type="button"
          data-testid="artifact-annotation-collapse-btn"
          aria-label="收起批注栏"
          class="shrink-0 min-h-[28px] rounded-pill px-2 text-[11px] text-ink-muted hover:text-ink hover:bg-[var(--glass-item-hover)] transition-colors"
          @click="handleCollapse"
        >
          收起
        </button>
      </div>

      <div
        v-if="props.notice"
        data-testid="artifact-annotation-notice"
        role="alert"
        class="rounded-item bg-danger-soft px-2.5 py-1.5 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
      >
        {{ props.notice }}
      </div>

      <textarea
        v-model="note"
        data-testid="artifact-annotation-note-input"
        rows="2"
        :maxlength="MAX_ANNOTATION_NOTE_CHARS"
        placeholder="补充批注或修改要求（可选，最多 1,000 字）…"
        class="w-full resize-none rounded-item border border-hairline bg-code px-3 py-2 text-xs leading-relaxed text-ink placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-accent"
        @keydown="handleNoteKeydown"
      />

      <div class="flex items-center justify-between gap-2">
        <span class="text-[11px] text-ink-muted">
          <template v-if="noteLength > 0">
            {{ noteLength }} / {{ MAX_ANNOTATION_NOTE_CHARS }}
          </template>
          <template v-else>
            附加到对话输入框，可继续补充说明后发送
          </template>
        </span>

        <button
          type="submit"
          data-testid="artifact-annotation-submit-btn"
          :disabled="props.disabled"
          class="shrink-0 min-h-[36px] md:min-h-[30px] rounded-pill bg-accent px-3.5 py-1 text-xs font-medium text-accent-foreground shadow-glass-sm hover:opacity-90 disabled:opacity-40 disabled:pointer-events-none transition-opacity"
        >
          加入对话追问
        </button>
      </div>
    </form>
  </footer>
</template>
