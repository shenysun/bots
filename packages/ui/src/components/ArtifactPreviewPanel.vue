<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type {
  ArtifactDetailDto,
  ArtifactKind,
  ArtifactStateDto,
  JsonObject,
} from '@bots/protocol';
import type { ArtifactPreviewMode } from '../composables/useArtifactPreview.js';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import type { ComposerArtifactAnnotationInput } from '../utils/artifactAnnotations.js';
import {
  ARTIFACT_KIND_LABELS,
  formatArtifactUpdatedAt,
} from '../utils/artifactCards.js';
import type { ArtifactSelectionCapture } from '../utils/artifactSelection.js';
import ArtifactAnnotationBar, {
  type ArtifactAnnotationDraft,
} from './ArtifactAnnotationBar.vue';
import ArtifactPreviewContent from './ArtifactPreviewContent.vue';

export interface ArtifactUnavailableState {
  readonly reason: 'deleted' | 'pruned' | 'error';
  readonly title?: string;
  readonly kind?: ArtifactKind;
  readonly requestedVersion?: number;
  readonly latestVersion?: number;
  readonly message?: string;
}

const props = withDefaults(
  defineProps<{
    detail: ArtifactDetailDto | null;
    loading?: boolean;
    unavailable?: ArtifactUnavailableState | null;
    mode?: ArtifactPreviewMode;
    showSidebarToggle?: boolean;
    focusTrapPaused?: boolean;
    fallbackTitle?: string;
    fallbackKind?: ArtifactKind;
    annotationDisabled?: boolean;
    annotationNotice?: string | null;
    stateSnapshot?: ArtifactStateDto | null;
    onGetState?: (artifactId: string) => Promise<ArtifactStateDto>;
    onPatchState?: (input: {
      artifactId: string;
      patch: JsonObject;
      expectedVersion?: number;
    }) => Promise<ArtifactStateDto>;
  }>(),
  {
    loading: false,
    unavailable: null,
    mode: 'split',
    showSidebarToggle: false,
    focusTrapPaused: false,
    fallbackTitle: undefined,
    fallbackKind: undefined,
    annotationDisabled: false,
    annotationNotice: null,
    stateSnapshot: null,
    onGetState: undefined,
    onPatchState: undefined,
  },
);

const emit = defineEmits<{
  close: [];
  openSidebar: [];
  toggleMobileDrawer: [];
  selectVersion: [version: number];
  selectionChange: [capture: ArtifactSelectionCapture | null];
  attachAnnotation: [payload: ComposerArtifactAnnotationInput];
}>();

const panelRef = ref<HTMLElement | null>(null);
const viewMode = ref<'preview' | 'source'>('preview');
const copied = ref(false);
const capturedSelection = ref<ArtifactSelectionCapture | null>(null);
const selectionResetSignal = ref(0);
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

function clearCapturedSelection(): void {
  capturedSelection.value = null;
  selectionResetSignal.value += 1;
}

const isModalMode = computed(() => props.mode === 'modal');

useDialogFocusTrap({
  containerRef: panelRef,
  isOpen: isModalMode,
  onClose: () => emit('close'),
  paused: computed(() => props.focusTrapPaused),
});

const panelLayoutClass = computed(() => {
  if (props.mode === 'full') {
    return 'flex-1 h-full bg-canvas';
  }
  if (props.mode === 'modal') {
    return 'fixed inset-0 z-40 bg-canvas pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] md:inset-auto md:left-1/2 md:top-1/2 md:-translate-x-1/2 md:-translate-y-1/2 md:w-[min(92vw,1100px)] md:h-[min(88dvh,860px)] md:liquid-glass-strong md:rounded-modal md:border md:border-hairline md:shadow-glass-lg md:pt-0 md:pb-0 focus:outline-none';
  }
  return 'fixed inset-0 z-50 bg-canvas pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] md:static md:inset-auto md:z-20 md:my-3.5 md:mr-3.5 md:w-[46%] lg:w-[48%] md:min-w-[380px] md:max-w-[720px] md:shrink-0 md:liquid-glass md:rounded-sheet md:pt-0 md:pb-0';
});

watch(
  () => props.detail?.artifact.id,
  () => {
    viewMode.value = 'preview';
    copied.value = false;
    clearCapturedSelection();
  },
);

watch(
  () => props.detail?.revision.version,
  () => {
    clearCapturedSelection();
  },
);

function handleSelectionChange(capture: ArtifactSelectionCapture | null): void {
  if (
    capture === null ||
    capture.artifactId === props.detail?.artifact.id
  ) {
    capturedSelection.value = capture;
  }
  emit('selectionChange', capture);
}

function handleAttachAnnotation(draft: ArtifactAnnotationDraft): void {
  const detail = props.detail;
  if (!detail) return;
  clearCapturedSelection();
  emit('attachAnnotation', {
    artifactId: detail.artifact.id,
    title: detail.artifact.title,
    kind: detail.artifact.kind,
    version: detail.revision.version,
    ...(draft.quote !== undefined ? { quote: draft.quote } : {}),
    ...(draft.note !== undefined ? { note: draft.note } : {}),
  });
}

const displayTitle = computed(
  () =>
    props.detail?.artifact.title ??
    props.unavailable?.title ??
    props.fallbackTitle ??
    'Artifact 预览',
);

const displayKind = computed<ArtifactKind | undefined>(
  () =>
    props.detail?.artifact.kind ??
    props.unavailable?.kind ??
    props.fallbackKind,
);

const sortedVersions = computed(() => {
  const versions = props.detail?.availableVersions ?? [];
  return [...versions].sort((a, b) => b - a);
});

const currentRevisionVersion = computed(
  () => props.detail?.revision.version ?? null,
);

const formattedUpdatedAt = computed(() =>
  props.detail ? formatArtifactUpdatedAt(props.detail.artifact.updatedAt) : null,
);

function handleVersionChange(event: Event): void {
  const target = event.target as HTMLSelectElement | null;
  if (!target) return;
  const parsed = Number.parseInt(target.value, 10);
  if (Number.isInteger(parsed) && parsed > 0) {
    emit('selectVersion', parsed);
  }
}

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback to execCommand below
    }
  }
  if (typeof document === 'undefined') {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(textarea);
  return ok;
}

async function handleCopySource(): Promise<void> {
  const content = props.detail?.revision.content;
  if (!content) return;
  const ok = await copyText(content);
  if (!ok) return;
  copied.value = true;
  if (copyResetTimer) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    copied.value = false;
    copyResetTimer = null;
  }, 1800);
}

onBeforeUnmount(() => {
  if (copyResetTimer) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
});
</script>

<template>
  <div
    v-if="isModalMode"
    data-testid="artifact-modal-backdrop"
    class="fixed inset-0 z-40 bg-black/45 backdrop-blur-xs"
    @click="emit('close')"
  />

  <section
    ref="panelRef"
    data-testid="artifact-preview-panel"
    :data-mode="props.mode"
    :role="isModalMode ? 'dialog' : undefined"
    :aria-modal="isModalMode ? 'true' : undefined"
    :tabindex="isModalMode ? -1 : undefined"
    aria-label="Artifact 预览面板"
    class="flex flex-col min-h-0 overflow-hidden text-ink"
    :class="panelLayoutClass"
  >
    <!-- Header -->
    <header
      class="flex items-center justify-between gap-2 px-3.5 h-14 border-b border-hairline shrink-0"
    >
      <div class="flex items-center gap-2 min-w-0 flex-1">
        <button
          v-if="props.mode === 'full'"
          type="button"
          data-testid="space-mobile-sidebar-toggle-btn"
          aria-label="打开导航栏"
          class="md:hidden w-9 h-9 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors shrink-0"
          @click="emit('toggleMobileDrawer')"
        >
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>

        <button
          v-if="props.mode === 'full' && props.showSidebarToggle"
          type="button"
          data-testid="space-sidebar-toggle-btn"
          aria-label="展开侧边栏"
          class="hidden md:inline-flex w-8 h-8 rounded-pill items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors shrink-0"
          @click="emit('openSidebar')"
        >
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <rect x="3" y="4" width="18" height="16" rx="3" />
            <path stroke-linecap="round" d="M9 4v16" />
          </svg>
        </button>

        <button
          v-if="props.mode === 'split' || props.mode === 'modal'"
          type="button"
          data-testid="artifact-preview-back-btn"
          :aria-label="props.mode === 'modal' ? '返回产物库' : '返回对话'"
          class="md:hidden w-9 h-9 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors shrink-0"
          @click="emit('close')"
        >
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M15 19l-7-7 7-7" />
          </svg>
        </button>

        <h2
          data-testid="artifact-preview-title"
          class="text-sm font-semibold text-ink truncate"
        >
          {{ displayTitle }}
        </h2>

        <span
          v-if="displayKind"
          data-testid="artifact-preview-kind"
          class="shrink-0 rounded-pill bg-accent-soft px-2 py-0.5 text-[10px] font-medium text-accent"
        >
          {{ ARTIFACT_KIND_LABELS[displayKind] }}
        </span>

        <time
          v-if="props.detail && formattedUpdatedAt"
          data-testid="artifact-updated-at"
          :datetime="props.detail.artifact.updatedAt"
          :title="`最近更新：${props.detail.artifact.updatedAt}`"
          class="hidden sm:inline-block shrink-0 text-[11px] text-ink-muted"
        >
          更新于 {{ formattedUpdatedAt }}
        </time>
      </div>

      <div class="flex items-center gap-1.5 shrink-0">
        <!-- Version Switcher -->
        <select
          v-if="sortedVersions.length > 0 && currentRevisionVersion !== null"
          data-testid="artifact-version-select"
          aria-label="切换版本"
          :value="currentRevisionVersion"
          class="h-8 rounded-pill border border-hairline bg-code px-2.5 text-xs font-medium text-ink focus:outline-none focus:ring-1 focus:ring-accent"
          @change="handleVersionChange"
        >
          <option
            v-for="ver in sortedVersions"
            :key="ver"
            :value="ver"
          >
            v{{ ver }}
          </option>
        </select>

        <!-- Preview / Source Toggle -->
        <div
          v-if="props.detail"
          role="group"
          aria-label="切换预览或源码"
          class="inline-flex items-center rounded-pill border border-hairline bg-code p-0.5 text-[11px]"
        >
          <button
            type="button"
            data-testid="artifact-mode-preview-btn"
            class="px-2.5 py-1 rounded-pill font-medium transition-colors"
            :class="
              viewMode === 'preview'
                ? 'bg-accent-soft text-accent'
                : 'text-ink-secondary hover:text-ink'
            "
            @click="viewMode = 'preview'"
          >
            预览
          </button>
          <button
            type="button"
            data-testid="artifact-mode-source-btn"
            class="px-2.5 py-1 rounded-pill font-medium transition-colors"
            :class="
              viewMode === 'source'
                ? 'bg-accent-soft text-accent'
                : 'text-ink-secondary hover:text-ink'
            "
            @click="viewMode = 'source'"
          >
            源码
          </button>
        </div>

        <!-- Copy Source -->
        <button
          v-if="props.detail"
          type="button"
          data-testid="artifact-copy-source-btn"
          :aria-label="copied ? '已复制源码' : '复制源码'"
          class="h-8 rounded-pill border border-hairline px-2.5 text-[11px] font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
          @click="handleCopySource"
        >
          {{ copied ? '已复制' : '复制源码' }}
        </button>

        <!-- Extension slot for Ticket #51 (Pin / Edit in chat / Delete) -->
        <slot name="header-actions" />

        <!-- Close Button -->
        <button
          type="button"
          data-testid="artifact-preview-close-btn"
          aria-label="关闭预览"
          class="w-9 h-9 md:w-8 md:h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
          @click="emit('close')"
        >
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
    </header>

    <!-- Body -->
    <div class="flex-1 min-h-0 flex flex-col relative">
      <!-- Loading -->
      <div
        v-if="props.loading && !props.detail"
        data-testid="artifact-preview-loading"
        class="flex-1 flex items-center justify-center text-xs text-ink-secondary"
      >
        正在加载交互产物…
      </div>

      <!-- Graceful Unavailable Notice (Deleted / Pruned beyond 50 revisions) -->
      <div
        v-else-if="props.unavailable"
        data-testid="artifact-unavailable-notice"
        role="status"
        class="flex-1 flex flex-col items-center justify-center px-6 py-10 text-center space-y-3"
      >
        <div
          class="w-11 h-11 rounded-pill bg-code border border-hairline flex items-center justify-center text-ink-muted text-base"
        >
          !
        </div>
        <div class="space-y-1 max-w-sm">
          <h3 class="text-sm font-semibold text-ink">
            {{
              props.unavailable.reason === 'pruned'
                ? '该历史版本已不可用'
                : props.unavailable.reason === 'deleted'
                  ? '该交互产物已被删除'
                  : '暂时无法加载该交互产物'
            }}
          </h3>
          <p class="text-xs text-ink-secondary leading-relaxed">
            <template v-if="props.unavailable.reason === 'pruned'">
              版本 v{{ props.unavailable.requestedVersion }} 已超出最近 50 个版本保留上限并被清理。
            </template>
            <template v-else-if="props.unavailable.reason === 'deleted'">
              该交互产物已被移除，无法继续预览。
            </template>
            <template v-else>
              {{ props.unavailable.message || '请稍后重试。' }}
            </template>
          </p>
        </div>
        <button
          v-if="
            props.unavailable.reason === 'pruned' &&
            props.unavailable.latestVersion
          "
          type="button"
          data-testid="artifact-open-latest-btn"
          class="rounded-pill bg-accent-soft px-3.5 py-1.5 text-xs font-medium text-accent hover:opacity-90 transition-opacity"
          @click="emit('selectVersion', props.unavailable.latestVersion)"
        >
          查看最新版本 (v{{ props.unavailable.latestVersion }})
        </button>
      </div>

      <!-- Sandboxed Renderer -->
      <ArtifactPreviewContent
        v-else-if="props.detail"
        :artifact-id="props.detail.artifact.id"
        :kind="props.detail.artifact.kind"
        :content="props.detail.revision.content"
        :title="props.detail.artifact.title"
        :view-mode="viewMode"
        :selection-reset-signal="selectionResetSignal"
        :state-snapshot="props.stateSnapshot"
        :on-get-state="props.onGetState"
        :on-patch-state="props.onPatchState"
        @selection-change="handleSelectionChange"
      />
    </div>

    <ArtifactAnnotationBar
      v-if="props.detail && !props.unavailable"
      :artifact-id="props.detail.artifact.id"
      :artifact-version="props.detail.revision.version"
      :artifact-title="props.detail.artifact.title"
      :artifact-kind="props.detail.artifact.kind"
      :selection="capturedSelection"
      :disabled="props.annotationDisabled"
      :notice="props.annotationNotice"
      @attach="handleAttachAnnotation"
      @clear-quote="clearCapturedSelection"
    />
  </section>
</template>
