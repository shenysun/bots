<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  PORTABILITY_MAX_BUNDLE_BYTES,
  type PortabilityExportQuery,
  type PortabilityScope,
} from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import {
  formatPortabilityBytes,
  formatPortabilityFindingLocation,
  usePortability,
  type PortabilityActions,
} from '../composables/usePortability.js';

const props = defineProps<{
  open: boolean;
  scope: PortabilityScope | null;
  botId?: string | null;
  botName?: string | null;
  portability?: PortabilityActions;
}>();

const emit = defineEmits<{
  close: [];
}>();

const dialogRef = ref<HTMLElement | null>(null);
const {
  exportPreview,
  exportLoading,
  exportDownloading,
  exportError,
  exportBlockingFindings,
  exportWarningFindings,
  exportLimitErrors,
  exportHasBlockers,
  loadExportPreview,
  runExportDownload,
  resetExport,
} = usePortability(() => props.portability);

const isOpen = computed(
  () =>
    props.open &&
    (props.scope === 'workspace' ||
      (props.scope === 'bot' && Boolean(props.botId))),
);

const activeQuery = computed<PortabilityExportQuery | null>(() => {
  if (props.scope === 'workspace') return { scope: 'workspace' };
  if (props.scope === 'bot' && props.botId) {
    return { scope: 'bot', botId: props.botId };
  }
  return null;
});

const titleText = computed(() =>
  props.scope === 'bot'
    ? props.botName
      ? `导出 Bot 配置 · ${props.botName}`
      : '导出 Bot 配置'
    : '导出工作区配置包',
);

const hasOmittedItems = computed(() => {
  const o = exportPreview.value?.omitted;
  if (!o) return false;
  return (
    o.archivedBots > 0 ||
    o.archivedGroups > 0 ||
    o.archivedGroupMembers > 0 ||
    o.emptyGroups > 0 ||
    o.emptyGroupRoutines > 0
  );
});

const sizePercent = computed(() => {
  const preview = exportPreview.value;
  if (!preview || preview.maxBytes <= 0) return 0;
  return Math.min(100, Math.round((preview.byteSize / preview.maxBytes) * 100));
});

const isOverSize = computed(() => {
  const preview = exportPreview.value;
  if (!preview) return false;
  return preview.byteSize > preview.maxBytes;
});

const nonBlockingWarnings = computed(() => [
  ...exportWarningFindings.value.map(
    (f) => `${formatPortabilityFindingLocation(f)}：${f.hint}（${f.count} 处）`,
  ),
  ...(exportPreview.value?.warnings ?? []).map((w) => w.message),
]);

useDialogFocusTrap({
  containerRef: dialogRef,
  isOpen,
  onClose: () => {
    if (!exportDownloading.value) emit('close');
  },
});

watch(
  () => [props.open, props.scope, props.botId] as const,
  () => {
    if (isOpen.value && activeQuery.value) {
      void loadExportPreview(activeQuery.value);
    } else {
      resetExport();
    }
  },
  { immediate: true },
);

function handleRetry(): void {
  if (activeQuery.value) {
    void loadExportPreview(activeQuery.value);
  }
}

async function handleDownload(): Promise<void> {
  if (!activeQuery.value) return;
  await runExportDownload(activeQuery.value);
}
</script>

<template>
  <Teleport to="body">
    <Transition name="bots-modal">
      <div
        v-if="isOpen"
        data-testid="export-bundle-backdrop"
        class="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
        @click.self="!exportDownloading && emit('close')"
      >
        <div
          ref="dialogRef"
          role="dialog"
          aria-modal="true"
          :aria-label="titleText"
          tabindex="-1"
          data-testid="export-bundle-dialog"
          class="bots-modal-panel liquid-glass-strong rounded-modal w-full max-w-[600px] max-h-[85dvh] flex flex-col overflow-hidden text-ink shadow-glass-lg focus:outline-none"
        >
          <!-- Header -->
          <div class="flex items-center justify-between gap-3 px-5 py-4 border-b border-hairline shrink-0">
            <div class="min-w-0">
              <h2 class="font-editorial text-lg tracking-tight text-ink truncate">
                {{ titleText }}
              </h2>
              <p class="text-[11px] text-ink-muted mt-0.5">
                生成确定性 YAML 单文件（schemaVersion: 1），适用于 Git 版本控制与跨部署迁移
              </p>
            </div>
            <button
              type="button"
              data-testid="export-bundle-close-btn"
              aria-label="关闭导出配置包"
              :disabled="exportDownloading"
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
              data-testid="export-privacy-notice"
              class="rounded-item bg-ink/[0.035] border border-hairline px-3.5 py-2.5 text-xs text-ink-secondary leading-relaxed"
            >
              安全白名单导出：对话记录、用户/Bot 记忆、附件、产物、连接器密钥/OAuth 令牌及执行密钥密文均不会导出；内网连接器地址将自动置空。
            </div>

            <div
              v-if="exportError"
              role="alert"
              data-testid="export-bundle-error"
              class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25 flex items-center justify-between gap-2"
            >
              <span>{{ exportError }}</span>
              <button
                v-if="!exportPreview"
                type="button"
                class="text-[11px] font-medium underline shrink-0"
                @click="handleRetry"
              >
                重试
              </button>
            </div>

            <div
              v-if="exportLoading"
              data-testid="export-bundle-loading"
              class="py-8 text-center text-xs text-ink-muted"
            >
              正在扫描配置并计算导出预览…
            </div>

            <!-- Blockers (shown even if preview failed with structured error details) -->
            <div
              v-if="exportHasBlockers"
              role="alert"
              data-testid="export-bundle-blockers"
              class="rounded-item bg-danger-soft px-3.5 py-2.5 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25 space-y-1.5"
            >
              <div class="font-medium">
                存在阻塞项，当前无法导出（请先处理以下问题）：
              </div>
              <ul class="list-disc pl-4 space-y-1 leading-relaxed">
                <li
                  v-for="(finding, idx) in exportBlockingFindings"
                  :key="`eb-${idx}-${finding.entityKey}-${finding.field}-${finding.kind}`"
                  data-testid="export-blocker-item"
                >
                  {{ formatPortabilityFindingLocation(finding) }}：{{ finding.hint }}（{{ finding.count }} 处）
                </li>
                <li
                  v-for="(limitErr, idx) in exportLimitErrors"
                  :key="`el-${idx}-${limitErr.code}-${limitErr.entityKey ?? ''}`"
                  data-testid="export-blocker-item"
                >
                  <span>{{ limitErr.message }}</span>
                  <span v-if="limitErr.guidance" class="block text-[11px] opacity-90">
                    建议：{{ limitErr.guidance }}
                  </span>
                </li>
              </ul>
            </div>

            <template v-if="exportPreview && !exportLoading">
              <!-- Non-blocking warnings -->
              <div
                v-if="nonBlockingWarnings.length > 0"
                role="status"
                data-testid="export-bundle-warnings"
                class="rounded-item bg-warn-soft/70 border border-warn/25 px-3.5 py-2.5 text-xs text-warn-foreground space-y-1.5"
              >
                <div class="font-medium">
                  非阻塞提示（不影响导出，请确认以下信息）：
                </div>
                <ul class="list-disc pl-4 space-y-0.5 leading-relaxed">
                  <li
                    v-for="(msg, idx) in nonBlockingWarnings"
                    :key="`ew-${idx}`"
                    data-testid="export-warning-item"
                  >
                    {{ msg }}
                  </li>
                </ul>
              </div>

              <!-- Size Budget vs 6 MiB -->
              <section
                data-testid="export-bundle-size"
                class="rounded-item border border-hairline bg-code p-3 space-y-2"
              >
                <div class="flex items-center justify-between gap-2 text-xs">
                  <span class="font-medium text-ink">配置包体积</span>
                  <span
                    class="font-mono text-[11px]"
                    :class="isOverSize ? 'text-danger-foreground font-semibold' : 'text-ink-secondary'"
                  >
                    {{ formatPortabilityBytes(exportPreview.byteSize) }} /
                    {{ formatPortabilityBytes(exportPreview.maxBytes || PORTABILITY_MAX_BUNDLE_BYTES) }}
                  </span>
                </div>
                <div class="h-1.5 w-full rounded-pill bg-ink/10 overflow-hidden">
                  <div
                    class="h-full rounded-pill transition-all duration-200"
                    :class="isOverSize ? 'bg-danger' : 'bg-accent'"
                    :style="{ width: `${sizePercent}%` }"
                  />
                </div>
                <div class="text-[11px] text-ink-muted font-mono truncate">
                  目标文件：{{ exportPreview.filename }}
                </div>
              </section>

              <!-- Entity Counts -->
              <section class="space-y-2" data-testid="export-bundle-counts">
                <div class="text-[11px] font-medium uppercase tracking-wider text-ink-muted">
                  包含实体统计
                </div>
                <div class="grid grid-cols-3 gap-2">
                  <div
                    data-testid="export-count-bots"
                    class="rounded-item border border-hairline bg-code px-3 py-2"
                  >
                    <div class="text-[11px] text-ink-muted">Bot</div>
                    <div class="text-sm font-semibold text-ink">
                      {{ exportPreview.counts.bots }}
                    </div>
                  </div>
                  <div
                    data-testid="export-count-skills"
                    class="rounded-item border border-hairline bg-code px-3 py-2"
                  >
                    <div class="text-[11px] text-ink-muted">技能</div>
                    <div class="text-sm font-semibold text-ink">
                      {{ exportPreview.counts.skills }}
                    </div>
                  </div>
                  <div
                    data-testid="export-count-groups"
                    class="rounded-item border border-hairline bg-code px-3 py-2"
                  >
                    <div class="text-[11px] text-ink-muted">群组</div>
                    <div class="text-sm font-semibold text-ink">
                      {{ exportPreview.counts.groups }}
                    </div>
                  </div>
                  <div
                    data-testid="export-count-routines"
                    class="rounded-item border border-hairline bg-code px-3 py-2"
                  >
                    <div class="text-[11px] text-ink-muted">例行任务</div>
                    <div class="text-sm font-semibold text-ink">
                      {{ exportPreview.counts.routines }}
                    </div>
                  </div>
                  <div
                    data-testid="export-count-connectors"
                    class="rounded-item border border-hairline bg-code px-3 py-2"
                  >
                    <div class="text-[11px] text-ink-muted">连接器声明</div>
                    <div class="text-sm font-semibold text-ink">
                      {{ exportPreview.counts.connectors }}
                    </div>
                  </div>
                  <div
                    data-testid="export-count-secrets"
                    class="rounded-item border border-hairline bg-code px-3 py-2"
                  >
                    <div class="text-[11px] text-ink-muted">执行密钥声明</div>
                    <div class="text-sm font-semibold text-ink">
                      {{ exportPreview.counts.secrets }}
                    </div>
                  </div>
                </div>
              </section>

              <!-- Omitted archived items -->
              <section
                v-if="hasOmittedItems"
                data-testid="export-bundle-omitted"
                class="rounded-item border border-hairline bg-code px-3.5 py-2.5 text-xs text-ink-secondary space-y-1"
              >
                <div class="font-medium text-ink">已自动跳过的归档或无效项</div>
                <ul class="list-disc pl-4 space-y-0.5 text-[11px]">
                  <li v-if="exportPreview.omitted.archivedBots > 0">
                    已归档 Bot：{{ exportPreview.omitted.archivedBots }} 个
                  </li>
                  <li v-if="exportPreview.omitted.archivedGroups > 0">
                    已归档群组：{{ exportPreview.omitted.archivedGroups }} 个
                  </li>
                  <li v-if="exportPreview.omitted.archivedGroupMembers > 0">
                    群组中已归档成员：{{ exportPreview.omitted.archivedGroupMembers }} 处
                  </li>
                  <li v-if="exportPreview.omitted.emptyGroups > 0">
                    过滤后无成员的群组：{{ exportPreview.omitted.emptyGroups }} 个
                  </li>
                  <li v-if="exportPreview.omitted.emptyGroupRoutines > 0">
                    关联空群组的例行任务：{{ exportPreview.omitted.emptyGroupRoutines }} 个
                  </li>
                </ul>
              </section>
            </template>
          </div>

          <!-- Footer -->
          <div class="flex items-center justify-end gap-2 px-5 py-3.5 border-t border-hairline shrink-0">
            <button
              type="button"
              data-testid="export-bundle-cancel-btn"
              :disabled="exportDownloading"
              class="rounded-pill border border-hairline bg-ink/[0.03] px-4 py-1.5 text-xs font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors disabled:opacity-50"
              @click="emit('close')"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="export-bundle-download-btn"
              :disabled="
                exportLoading ||
                exportDownloading ||
                !exportPreview ||
                exportHasBlockers
              "
              class="rounded-pill bg-accent text-accent-foreground px-4 py-1.5 text-xs font-medium shadow-glass-sm hover:opacity-92 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
              @click="handleDownload"
            >
              {{ exportDownloading ? '正在下载…' : '下载 .yaml 配置包' }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
