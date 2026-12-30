<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ImportApplyResult } from '@bots/protocol';
import { useDialogFocusTrap } from '../composables/useDialogFocusTrap.js';
import {
  formatPortabilityBytes,
  formatPortabilityFindingLocation,
  usePortability,
  type PortabilityActions,
} from '../composables/usePortability.js';
import ImportBundleChecklist from './ImportBundleChecklist.vue';
import ImportBundleDiff from './ImportBundleDiff.vue';

const props = defineProps<{
  open: boolean;
  portability?: PortabilityActions;
}>();

const emit = defineEmits<{
  close: [];
  imported: [result: ImportApplyResult];
}>();

const dialogRef = ref<HTMLElement | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);
const {
  importContent,
  importFilename,
  importMode,
  importPreview,
  importResult,
  importLoading,
  importApplying,
  importError,
  importBlockingFindings,
  importWarningFindings,
  importLimitErrors,
  importValidationErrors,
  importHasBlockers,
  setImportContent,
  loadImportFile,
  setImportMode,
  runImportPreview,
  runImportApply,
  resetImport,
} = usePortability(() => props.portability);

const isOpen = computed(() => props.open);

const nonBlockingWarnings = computed(() => [
  ...importWarningFindings.value.map(
    (f) => `${formatPortabilityFindingLocation(f)}：${f.hint}（${f.count} 处）`,
  ),
  ...(importPreview.value?.warnings ?? []).map((w) => w.message),
]);

const recommendedModeLabel = computed(() => {
  if (!importPreview.value) return '';
  return importPreview.value.scope === 'bot'
    ? '单 Bot 配置包推荐：克隆新建（clone）'
    : '工作区配置包推荐：合并更新（merge）';
});

useDialogFocusTrap({
  containerRef: dialogRef,
  isOpen,
  onClose: () => {
    if (!importApplying.value) emit('close');
  },
});

watch(
  () => props.open,
  (open) => {
    if (!open) {
      resetImport();
      if (fileInputRef.value) fileInputRef.value.value = '';
    }
  },
);

async function handleFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement | null;
  const file = input?.files?.[0];
  if (!file) return;
  const loaded = await loadImportFile(file);
  if (loaded) {
    await runImportPreview();
  }
}

function handleContentInput(event: Event): void {
  const target = event.target as HTMLTextAreaElement | null;
  setImportContent(target?.value ?? '', null);
}

async function handleApply(): Promise<void> {
  const result = await runImportApply();
  if (result) {
    emit('imported', result);
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="bots-modal">
      <div
        v-if="isOpen"
        data-testid="import-bundle-backdrop"
        class="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/40 backdrop-blur-xs"
        @click.self="!importApplying && emit('close')"
      >
        <div
          ref="dialogRef"
          role="dialog"
          aria-modal="true"
          aria-label="导入配置包"
          tabindex="-1"
          data-testid="import-bundle-dialog"
          class="bots-modal-panel liquid-glass-strong rounded-modal w-full max-w-[660px] max-h-[88dvh] flex flex-col overflow-hidden text-ink shadow-glass-lg focus:outline-none"
        >
          <!-- Header -->
          <div class="flex items-center justify-between gap-3 px-5 py-4 border-b border-hairline shrink-0">
            <div class="min-w-0">
              <h2 class="font-editorial text-lg tracking-tight text-ink">
                导入配置包
              </h2>
              <p class="text-[11px] text-ink-muted mt-0.5">
                支持 .yaml / .yml / .json 配置包，先生成变更预览再原子应用；不会删除未列出实体或自动挂载密钥
              </p>
            </div>
            <button
              type="button"
              data-testid="import-bundle-close-btn"
              aria-label="关闭导入配置包"
              :disabled="importApplying"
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
            <!-- Post-import result panel -->
            <template v-if="importResult">
              <div data-testid="import-result-panel" class="space-y-4">
                <div
                  data-testid="import-success-banner"
                  role="status"
                  class="rounded-item bg-ok-soft px-3.5 py-3 text-xs text-ok-foreground ring-1 ring-inset ring-ok/25 space-y-1"
                >
                  <div class="font-semibold">
                    配置包已原子应用（模式：{{ importResult.mode === 'clone' ? '克隆新建' : '合并更新' }}）
                  </div>
                  <div class="text-[11px]">
                    Bot +{{ importResult.counts.botsCreated }} / 更新 {{ importResult.counts.botsUpdated }} ·
                    技能 +{{ importResult.counts.skillsCreated }} / 更新 {{ importResult.counts.skillsUpdated }} ·
                    群组 +{{ importResult.counts.groupsCreated }} / 更新 {{ importResult.counts.groupsUpdated }} ·
                    例行任务 +{{ importResult.counts.routinesCreated }} / 更新 {{ importResult.counts.routinesUpdated }}
                  </div>
                </div>

                <div class="space-y-2">
                  <div class="text-xs font-semibold text-ink">
                    后续人工核对清单
                  </div>
                  <ImportBundleChecklist
                    :connectors="importResult.connectors"
                    :secrets="importResult.secrets"
                    :webhook-checklist="importResult.webhookChecklist"
                    test-id-prefix="import-post-checklist"
                  />
                </div>
              </div>
            </template>

            <!-- Input + Dry-run preview flow -->
            <template v-else>
              <section class="space-y-2.5">
                <div class="flex items-center justify-between gap-2 flex-wrap">
                  <label
                    for="import-bundle-file-input"
                    class="text-[11px] font-medium uppercase tracking-wider text-ink-muted"
                  >
                    选择文件或粘贴内容（YAML / JSON）
                  </label>
                  <span
                    v-if="importFilename"
                    data-testid="import-file-name"
                    class="font-mono text-[11px] text-accent truncate max-w-[260px]"
                  >
                    已载入：{{ importFilename }}
                  </span>
                </div>

                <input
                  id="import-bundle-file-input"
                  ref="fileInputRef"
                  type="file"
                  accept=".yaml,.yml,.json,application/yaml,text/yaml,application/json"
                  data-testid="import-file-input"
                  :disabled="importLoading || importApplying"
                  class="block w-full text-xs text-ink-secondary file:mr-3 file:rounded-pill file:border file:border-hairline file:bg-ink/[0.04] file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-ink hover:file:bg-[var(--glass-item-hover)]"
                  @change="handleFileChange"
                />

                <textarea
                  :value="importContent"
                  data-testid="import-content-textarea"
                  rows="5"
                  placeholder="或在此粘贴 Workspace Bundle YAML / JSON 内容…"
                  :disabled="importLoading || importApplying"
                  class="w-full rounded-item border border-hairline bg-code p-3 font-mono text-xs text-ink placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-accent"
                  @input="handleContentInput"
                />

                <!-- Mode toggle & preview button -->
                <div class="flex items-center justify-between gap-3 flex-wrap">
                  <div
                    data-testid="import-mode-toggle"
                    class="inline-flex items-center gap-1 rounded-control bg-ink/[0.045] p-1 ring-1 ring-inset ring-hairline"
                  >
                    <button
                      type="button"
                      data-testid="import-mode-clone-btn"
                      :aria-pressed="importMode === 'clone' ? 'true' : 'false'"
                      :disabled="importLoading || importApplying"
                      class="rounded-lg px-3 py-1 text-[11px] font-medium transition-all"
                      :class="
                        importMode === 'clone'
                          ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm'
                          : 'text-ink-secondary hover:text-ink'
                      "
                      @click="void setImportMode('clone')"
                    >
                      克隆新建 (clone)
                    </button>
                    <button
                      type="button"
                      data-testid="import-mode-merge-btn"
                      :aria-pressed="importMode === 'merge' ? 'true' : 'false'"
                      :disabled="importLoading || importApplying"
                      class="rounded-lg px-3 py-1 text-[11px] font-medium transition-all"
                      :class="
                        importMode === 'merge'
                          ? 'bg-[image:var(--glass-item-active)] text-ink shadow-glass-sm'
                          : 'text-ink-secondary hover:text-ink'
                      "
                      @click="void setImportMode('merge')"
                    >
                      合并更新 (merge)
                    </button>
                  </div>

                  <button
                    type="button"
                    data-testid="import-preview-btn"
                    :disabled="!importContent.trim() || importLoading || importApplying"
                    class="rounded-pill border border-hairline bg-ink/[0.04] px-3.5 py-1.5 text-xs font-medium text-ink hover:bg-[var(--glass-item-hover)] transition-colors disabled:opacity-50"
                    @click="void runImportPreview()"
                  >
                    {{ importLoading ? '正在解析预览…' : '预览变更' }}
                  </button>
                </div>

                <div v-if="recommendedModeLabel" class="text-[11px] text-ink-muted">
                  {{ recommendedModeLabel }} · 体积 {{ formatPortabilityBytes(importPreview?.byteSize ?? 0) }}
                </div>
              </section>

              <div
                v-if="importError"
                role="alert"
                data-testid="import-bundle-error"
                class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
              >
                {{ importError }}
              </div>

              <div
                v-if="importLoading"
                data-testid="import-bundle-loading"
                class="py-6 text-center text-xs text-ink-muted"
              >
                正在校验配置包并生成 dry-run 变更计划…
              </div>

              <!-- Blockers -->
              <div
                v-if="importHasBlockers"
                role="alert"
                data-testid="import-bundle-blockers"
                class="rounded-item bg-danger-soft px-3.5 py-2.5 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25 space-y-1.5"
              >
                <div class="font-medium">
                  存在阻塞项，无法应用导入：
                </div>
                <ul class="list-disc pl-4 space-y-1 leading-relaxed">
                  <li
                    v-for="(finding, idx) in importBlockingFindings"
                    :key="`ib-${idx}-${finding.entityKey}-${finding.field}-${finding.kind}`"
                    data-testid="import-blocker-item"
                  >
                    {{ formatPortabilityFindingLocation(finding) }}：{{ finding.hint }}（{{ finding.count }} 处）
                  </li>
                  <li
                    v-for="(limitErr, idx) in importLimitErrors"
                    :key="`il-${idx}-${limitErr.code}`"
                    data-testid="import-blocker-item"
                  >
                    {{ limitErr.message }}
                  </li>
                  <li
                    v-for="(valErr, idx) in importValidationErrors"
                    :key="`iv-${idx}-${valErr.code}`"
                    data-testid="import-blocker-item"
                  >
                    {{ valErr.message }}
                  </li>
                </ul>
              </div>

              <!-- Warnings -->
              <div
                v-if="nonBlockingWarnings.length > 0 && !importLoading"
                role="status"
                data-testid="import-bundle-warnings"
                class="rounded-item bg-warn-soft/70 border border-warn/25 px-3.5 py-2.5 text-xs text-warn-foreground space-y-1"
              >
                <div class="font-medium">导入注意事项：</div>
                <ul class="list-disc pl-4 space-y-0.5 leading-relaxed">
                  <li
                    v-for="(msg, idx) in nonBlockingWarnings"
                    :key="`iw-${idx}`"
                    data-testid="import-warning-item"
                  >
                    {{ msg }}
                  </li>
                </ul>
              </div>

              <ImportBundleDiff
                v-if="importPreview && !importLoading"
                :preview="importPreview"
              />
            </template>
          </div>

          <!-- Footer -->
          <div class="flex items-center justify-end gap-2 px-5 py-3.5 border-t border-hairline shrink-0">
            <template v-if="importResult">
              <button
                type="button"
                data-testid="import-done-btn"
                class="rounded-pill bg-accent text-accent-foreground px-4 py-1.5 text-xs font-medium shadow-glass-sm hover:opacity-92 transition-all"
                @click="emit('close')"
              >
                完成
              </button>
            </template>
            <template v-else>
              <button
                type="button"
                data-testid="import-cancel-btn"
                :disabled="importApplying"
                class="rounded-pill border border-hairline bg-ink/[0.03] px-4 py-1.5 text-xs font-medium text-ink-secondary hover:bg-[var(--glass-item-hover)] hover:text-ink transition-colors disabled:opacity-50"
                @click="emit('close')"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="import-apply-btn"
                :disabled="
                  !importPreview ||
                  importLoading ||
                  importApplying ||
                  importHasBlockers
                "
                class="rounded-pill bg-accent text-accent-foreground px-4 py-1.5 text-xs font-medium shadow-glass-sm hover:opacity-92 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                @click="handleApply"
              >
                {{ importApplying ? '正在应用…' : '确认应用导入' }}
              </button>
            </template>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
