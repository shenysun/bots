<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type {
  BotListingDetailDto,
  BotListingSnapshot,
  TargetPreference,
} from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';

const props = defineProps<{
  open: boolean;
  botId: string | null;
  previewListing?: (botId: string) => Promise<BotListingSnapshot>;
  publishListing?: (botId: string) => Promise<BotListingDetailDto>;
}>();

const emit = defineEmits<{
  close: [];
  published: [listing: BotListingDetailDto];
}>();

const dialogRef = ref<HTMLElement | null>(null);
const loading = ref(false);
const publishing = ref(false);
const error = ref<string | null>(null);
const snapshot = ref<BotListingSnapshot | null>(null);
let loadSeq = 0;

const isOpen = computed(() => props.open && Boolean(props.botId));

useDialogFocusTrap({
  containerRef: dialogRef,
  isOpen,
  onClose: () => {
    if (!publishing.value) emit('close');
  },
});

async function loadPreview(): Promise<void> {
  if (!props.botId || !props.previewListing) return;
  const seq = ++loadSeq;
  loading.value = true;
  error.value = null;
  snapshot.value = null;
  try {
    const result = await props.previewListing(props.botId);
    if (seq !== loadSeq) return;
    snapshot.value = result;
  } catch (err) {
    if (seq !== loadSeq) return;
    error.value =
      err instanceof Error && err.message ? err.message : '加载发布预览失败，请重试';
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

watch(
  () => [props.open, props.botId] as const,
  ([open, botId]) => {
    if (open && botId) {
      void loadPreview();
    } else {
      loadSeq += 1;
      snapshot.value = null;
      error.value = null;
      loading.value = false;
    }
  },
  { immediate: true },
);

async function handleConfirmPublish(): Promise<void> {
  if (!props.botId || !props.publishListing || publishing.value || !snapshot.value) {
    return;
  }
  publishing.value = true;
  error.value = null;
  try {
    const listing = await props.publishListing(props.botId);
    emit('published', listing);
    emit('close');
  } catch (err) {
    error.value =
      err instanceof Error && err.message ? err.message : '发布模板失败，请重试';
  } finally {
    publishing.value = false;
  }
}

function formatTargetPreference(pref: TargetPreference): string {
  switch (pref) {
    case 'auto':
      return '自动选择';
    case 'cloud_only':
      return '仅云端';
    case 'prefer_desktop':
      return '优先桌面';
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="bots-modal">
      <div
        v-if="isOpen"
        data-testid="publish-listing-backdrop"
        class="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
        @click.self="!publishing && emit('close')"
      >
        <div
          ref="dialogRef"
          role="dialog"
          aria-modal="true"
          aria-label="发布为模板"
          tabindex="-1"
          data-testid="publish-listing-dialog"
          class="bots-modal-panel liquid-glass-strong rounded-modal w-full max-w-[600px] max-h-[85dvh] flex flex-col overflow-hidden text-ink shadow-glass-lg focus:outline-none"
        >
          <!-- Header -->
          <div class="flex items-center justify-between gap-3 px-5 py-4 border-b border-hairline shrink-0">
            <div>
              <h2 class="font-editorial text-lg tracking-tight text-ink">
                发布为模板
              </h2>
              <p class="text-[11px] text-ink-muted mt-0.5">
                以下内容为服务端脱敏后的只读快照，确认后将对所有已登录用户可见
              </p>
            </div>
            <button
              type="button"
              data-testid="publish-listing-close-btn"
              aria-label="关闭发布预览"
              :disabled="publishing"
              class="w-9 h-9 md:w-8 md:h-8 shrink-0 rounded-pill inline-flex items-center justify-center text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors disabled:opacity-50"
              @click="emit('close')"
            >
              <svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          <!-- Body -->
          <div class="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-4">
            <div
              data-testid="publish-privacy-notice"
              class="rounded-item bg-warn-soft/70 border border-warn/25 px-3.5 py-2.5 text-xs text-warn-foreground leading-relaxed"
            >
              隐私保护提示：记忆（User/Bot 记忆与笔记）、历史对话、绑定设备、连接器密钥、OAuth 状态及内网私有地址均已在服务端自动剥离，不会包含在发布的模板中。
            </div>

            <div
              v-if="error"
              role="alert"
              data-testid="publish-listing-error"
              class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25 flex items-center justify-between gap-2"
            >
              <span>{{ error }}</span>
              <button
                v-if="!snapshot"
                type="button"
                class="text-[11px] font-medium underline shrink-0"
                @click="loadPreview"
              >
                重试
              </button>
            </div>

            <div
              v-if="loading"
              data-testid="publish-listing-loading"
              class="py-8 text-center text-xs text-ink-muted"
            >
              正在生成服务端脱敏快照预览…
            </div>

            <template v-else-if="snapshot">
              <!-- Identity & Capabilities -->
              <section class="space-y-2">
                <div class="text-sm font-semibold text-ink">
                  {{ snapshot.name }}
                </div>
                <p v-if="snapshot.description" class="text-xs text-ink-secondary leading-relaxed">
                  {{ snapshot.description }}
                </p>
                <div class="flex flex-wrap gap-1.5 pt-1">
                  <span
                    class="rounded-pill px-2.5 py-0.5 text-[11px] font-medium"
                    :class="snapshot.executionEnabled ? 'bg-ok-soft text-ok-foreground' : 'bg-ink/[0.05] text-ink-secondary'"
                  >
                    远程执行：{{ snapshot.executionEnabled ? '开启' : '关闭' }}
                  </span>
                  <span
                    class="rounded-pill px-2.5 py-0.5 text-[11px] font-medium"
                    :class="snapshot.webSearchEnabled ? 'bg-accent-soft text-accent' : 'bg-ink/[0.05] text-ink-secondary'"
                  >
                    联网搜索：{{ snapshot.webSearchEnabled ? '开启' : '关闭' }}
                  </span>
                  <span class="rounded-pill border border-hairline bg-ink/[0.03] px-2.5 py-0.5 text-[11px] font-medium text-ink-secondary">
                    运行环境：{{ formatTargetPreference(snapshot.targetPreference) }}
                  </span>
                </div>
              </section>

              <!-- System Prompt -->
              <section class="space-y-1.5">
                <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
                  角色指令
                </div>
                <div
                  data-testid="publish-preview-system-prompt"
                  class="rounded-item border border-hairline bg-code p-3 text-xs text-ink-secondary leading-relaxed whitespace-pre-wrap max-h-40 overflow-y-auto"
                >
                  {{ snapshot.systemPrompt || '（空）' }}
                </div>
              </section>

              <!-- Bundled Skills -->
              <section class="space-y-1.5">
                <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
                  随附技能 ({{ snapshot.bundledSkills.length }})
                </div>
                <div
                  v-if="snapshot.bundledSkills.length === 0"
                  class="text-xs text-ink-muted italic"
                >
                  无随附技能
                </div>
                <div v-else class="space-y-1.5">
                  <div
                    v-for="skill in snapshot.bundledSkills"
                    :key="skill.slug"
                    class="rounded-item border border-hairline bg-code px-3 py-2 text-xs"
                  >
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="font-medium text-ink">{{ skill.name }}</span>
                      <span class="font-mono text-[10px] text-ink-muted">{{ skill.slug }}</span>
                    </div>
                    <p v-if="skill.description" class="text-[11px] text-ink-secondary mt-0.5">
                      {{ skill.description }}
                    </p>
                  </div>
                </div>
              </section>

              <!-- Sanitized Connectors -->
              <section class="space-y-1.5">
                <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
                  连接器声明 ({{ snapshot.connectorDeclarations.length }})
                </div>
                <div
                  v-if="snapshot.connectorDeclarations.length === 0"
                  class="text-xs text-ink-muted italic"
                >
                  无声明连接器
                </div>
                <div v-else class="space-y-1.5">
                  <div
                    v-for="connector in snapshot.connectorDeclarations"
                    :key="connector.slug"
                    class="rounded-item border border-hairline bg-code px-3 py-2 text-xs space-y-0.5"
                  >
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="font-medium text-ink">{{ connector.name }}</span>
                      <span class="rounded-pill bg-ink/[0.06] px-1.5 py-0.5 text-[10px] text-ink-secondary">
                        {{ connector.transport }} · {{ connector.authType }}
                      </span>
                    </div>
                    <div class="font-mono text-[10px] text-ink-muted break-all">
                      {{ connector.url || '（已脱敏）' }}
                    </div>
                  </div>
                </div>
              </section>
            </template>
          </div>

          <!-- Footer -->
          <div class="flex items-center justify-end gap-2 px-5 py-3.5 border-t border-hairline shrink-0">
            <button
              type="button"
              :disabled="publishing"
              class="rounded-pill border border-hairline bg-ink/[0.03] px-4 py-1.5 text-xs font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors disabled:opacity-50"
              @click="emit('close')"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="confirm-publish-listing-btn"
              :disabled="loading || publishing || !snapshot"
              class="rounded-pill bg-accent text-accent-foreground px-4 py-1.5 text-xs font-medium shadow-glass-sm hover:opacity-92 transition-all disabled:opacity-50"
              @click="handleConfirmPublish"
            >
              {{ publishing ? '发布中…' : '确认发布' }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
