<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { ArtifactShareDto, ArtifactSummaryDto } from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import {
  ARTIFACT_KIND_LABELS,
  formatArtifactUpdatedAt,
} from '../utils/artifactCards.js';

const props = withDefaults(
  defineProps<{
    artifact: ArtifactSummaryDto | null;
    share: ArtifactShareDto | null;
    shareUrl?: string | null;
    loading?: boolean;
    busy?: boolean;
    error?: string | null;
  }>(),
  {
    shareUrl: null,
    loading: false,
    busy: false,
    error: null,
  },
);

const emit = defineEmits<{
  close: [];
  create: [];
  rotate: [];
  revoke: [];
}>();

const dialogRef = ref<HTMLElement | null>(null);
const confirmed = ref(false);
const copied = ref(false);
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

const isOpen = computed(() => props.artifact !== null);
const isSupported = computed(() => props.artifact?.kind === 'html');
const formattedCreatedAt = computed(() =>
  props.share ? formatArtifactUpdatedAt(props.share.createdAt) : null,
);

watch(
  () => [props.artifact?.id, props.share?.tokenPrefix] as const,
  () => {
    confirmed.value = false;
    copied.value = false;
  },
);

useDialogFocusTrap({
  containerRef: dialogRef,
  isOpen,
  onClose: () => {
    if (!props.busy) {
      emit('close');
    }
  },
});

async function copyUrl(): Promise<void> {
  const url = props.shareUrl;
  if (!url) return;
  let ok = false;
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(url);
      ok = true;
    } catch {
      // Fallback below
    }
  }
  if (!ok && typeof document !== 'undefined') {
    const textarea = document.createElement('textarea');
    textarea.value = url;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    ok = document.execCommand('copy');
    document.body.removeChild(textarea);
  }
  if (!ok) return;
  copied.value = true;
  if (copyResetTimer) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    copied.value = false;
    copyResetTimer = null;
  }, 2000);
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
    v-if="props.artifact"
    class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
    @click.self="!props.busy && emit('close')"
  >
    <div
      ref="dialogRef"
      role="dialog"
      aria-modal="true"
      aria-labelledby="artifact-share-title"
      data-testid="artifact-share-dialog"
      tabindex="-1"
      class="w-full max-w-md rounded-sheet liquid-glass-strong p-5 space-y-4 text-ink shadow-glass-lg focus:outline-none"
    >
      <div class="flex items-start justify-between gap-3">
        <div class="space-y-1 min-w-0">
          <h3 id="artifact-share-title" class="text-sm font-semibold text-ink truncate">
            分享链接 · {{ props.artifact.title }}
          </h3>
          <p class="text-[11px] text-ink-secondary">
            创建只读快照链接，无需登录即可打开。
          </p>
        </div>
        <button
          type="button"
          data-testid="artifact-share-close-btn"
          aria-label="关闭分享弹窗"
          :disabled="props.busy"
          class="w-8 h-8 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink disabled:opacity-50 transition-colors shrink-0"
          @click="emit('close')"
        >
          <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>

      <!-- Unsupported non-HTML Artifact in v1 -->
      <div
        v-if="!isSupported"
        data-testid="artifact-share-unsupported"
        class="rounded-item bg-warn-soft px-3.5 py-3 text-xs text-warn-foreground leading-relaxed space-y-1"
      >
        <p class="font-medium">
          当前版本暂不支持分享 {{ ARTIFACT_KIND_LABELS[props.artifact.kind] }} 产物
        </p>
        <p>
          v1 仅支持为 HTML 交互产物创建只读分享链接。
        </p>
      </div>

      <!-- Loading -->
      <div
        v-else-if="props.loading"
        data-testid="artifact-share-loading"
        class="py-4 text-center text-xs text-ink-secondary"
      >
        正在加载分享状态…
      </div>

      <!-- Supported HTML Artifact -->
      <template v-else>
        <!-- Active Share View -->
        <div v-if="props.share" class="space-y-3">
          <div class="rounded-item border border-hairline bg-code p-3 space-y-1.5 text-xs">
            <div class="flex items-center justify-between gap-2">
              <span class="text-ink-muted">令牌前缀</span>
              <span
                data-testid="artifact-share-token-prefix"
                class="font-mono text-ink"
              >
                {{ props.share.tokenPrefix }}…
              </span>
            </div>
            <div class="flex items-center justify-between gap-2">
              <span class="text-ink-muted">快照版本</span>
              <span
                data-testid="artifact-share-snapshot-version"
                class="font-medium text-ink"
              >
                v{{ props.share.snapshotVersion }}
              </span>
            </div>
            <div class="flex items-center justify-between gap-2">
              <span class="text-ink-muted">创建时间</span>
              <time
                data-testid="artifact-share-created-at"
                :datetime="props.share.createdAt"
                class="text-ink-secondary"
              >
                {{ formattedCreatedAt }}
              </time>
            </div>
          </div>

          <!-- Newly created / rotated raw URL (shown once) -->
          <div v-if="props.shareUrl" class="space-y-1.5">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] font-medium text-ink-muted">
                分享链接（仅在创建或轮换后展示一次）
              </span>
              <button
                type="button"
                data-testid="artifact-share-copy-btn"
                class="text-[11px] font-medium text-accent hover:underline"
                @click="void copyUrl()"
              >
                {{ copied ? '已复制' : '复制链接' }}
              </button>
            </div>
            <div
              data-testid="artifact-share-url"
              class="rounded-item border border-hairline bg-code px-3 py-2 text-xs font-mono text-ink break-all select-all"
            >
              {{ props.shareUrl }}
            </div>
          </div>

          <p
            v-else
            class="text-xs text-ink-secondary leading-relaxed"
          >
            出于安全考虑，服务器仅保存链接哈希与前缀，关闭后无法再次查看完整 URL。如需重新获取完整链接或发布最新内容，请轮换链接。
          </p>

          <p class="rounded-item bg-warn-soft px-3 py-2 text-xs text-warn-foreground leading-relaxed">
            该链接为冻结快照：之后的 HTML 与状态修改保持私密，不会自动同步。轮换后旧链接会立即失效（返回 HTTP 404）。撤销仅阻止后续请求，无法撤回已被加载或复制的副本。
          </p>
        </div>

        <!-- No Active Share: Disclosure & Confirmation -->
        <div v-else class="space-y-3">
          <div class="rounded-item bg-warn-soft px-3.5 py-3 text-xs text-warn-foreground leading-relaxed space-y-1.5">
            <p class="font-medium">创建前请确认公开范围：</p>
            <ul class="list-disc pl-4 space-y-1">
              <li>完整 HTML 源码与完整 JSON 状态都会对持有该链接的任何人只读可见。</li>
              <li>创建时生成冻结快照：后续对 HTML 或状态的修改保持私密，直到手动轮换链接。</li>
              <li>撤销链接仅能阻止后续请求，无法撤回已被打开或复制的副本。</li>
            </ul>
          </div>

          <label class="flex items-start gap-2 text-xs text-ink-secondary cursor-pointer select-none">
            <input
              v-model="confirmed"
              type="checkbox"
              data-testid="artifact-share-confirm-checkbox"
              class="mt-0.5 rounded border-hairline accent-accent"
            />
            <span>我已知晓完整 HTML 源码与 JSON 状态将通过只读链接公开，且撤销无法撤回已有副本。</span>
          </label>
        </div>
      </template>

      <p
        v-if="props.error"
        data-testid="artifact-share-error"
        role="alert"
        class="rounded-control bg-danger-soft px-3 py-2 text-xs text-danger-foreground"
      >
        {{ props.error }}
      </p>

      <div class="flex items-center justify-end gap-2 pt-1">
        <template v-if="isSupported && !props.loading && props.share">
          <button
            type="button"
            data-testid="artifact-share-revoke-btn"
            :disabled="props.busy"
            class="h-9 rounded-pill bg-danger-soft px-3.5 text-xs font-medium text-danger-foreground hover:opacity-90 disabled:opacity-50 transition-opacity"
            @click="emit('revoke')"
          >
            撤销链接
          </button>
          <button
            type="button"
            data-testid="artifact-share-rotate-btn"
            :disabled="props.busy"
            class="h-9 rounded-pill bg-accent px-3.5 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50 transition-opacity"
            @click="emit('rotate')"
          >
            {{ props.busy ? '处理中…' : '轮换链接' }}
          </button>
        </template>
        <template v-else-if="isSupported && !props.loading">
          <button
            type="button"
            data-testid="artifact-share-cancel-btn"
            :disabled="props.busy"
            class="h-9 rounded-pill border border-hairline px-3.5 text-xs font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink disabled:opacity-50 transition-colors"
            @click="emit('close')"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="artifact-share-create-btn"
            :disabled="!confirmed || props.busy"
            class="h-9 rounded-pill bg-accent px-3.5 text-xs font-medium text-accent-foreground hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed transition-opacity"
            @click="emit('create')"
          >
            {{ props.busy ? '正在创建…' : '创建分享链接' }}
          </button>
        </template>
        <button
          v-else
          type="button"
          class="h-9 rounded-pill border border-hairline px-3.5 text-xs font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors"
          @click="emit('close')"
        >
          关闭
        </button>
      </div>
    </div>
  </div>
</template>
