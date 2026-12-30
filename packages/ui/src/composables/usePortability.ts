import { computed, ref, type Ref } from 'vue';
import {
  ClientApiError,
  type BotsClient,
  type DownloadExportBundleResult,
  type PortabilityRequestOptions,
} from '@bots/client-core';
import {
  PortabilityErrorDetailsSchema,
  type ExportPreviewResult,
  type ImportApplyResult,
  type ImportMode,
  type ImportPreviewResult,
  type ImportValidationError,
  type PortabilityErrorDetails,
  type PortabilityExportQuery,
  type PortabilityImportRequest,
  type PortabilityLimitError,
  type PortabilitySafetyEntityType,
  type PortabilitySafetyFinding,
} from '@bots/protocol';
import { triggerBlobDownload } from '../utils/attachments.js';

export interface PortabilityActions {
  readonly previewExport: (
    query: PortabilityExportQuery,
    options?: PortabilityRequestOptions,
  ) => Promise<ExportPreviewResult>;
  readonly downloadExport: (
    query: PortabilityExportQuery,
    options?: PortabilityRequestOptions,
  ) => Promise<DownloadExportBundleResult>;
  readonly previewImport: (
    request: PortabilityImportRequest,
    options?: PortabilityRequestOptions,
  ) => Promise<ImportPreviewResult>;
  readonly applyImport: (
    request: PortabilityImportRequest,
    options?: PortabilityRequestOptions,
  ) => Promise<ImportApplyResult>;
}

export type PortabilityClientLike = Pick<
  BotsClient,
  'previewExport' | 'downloadExport' | 'previewImport' | 'applyImport'
>;

export function createPortabilityActions(
  getClient: () => PortabilityClientLike,
): PortabilityActions {
  return {
    previewExport: (query, options) => getClient().previewExport(query, options),
    downloadExport: (query, options) => getClient().downloadExport(query, options),
    previewImport: (request, options) => getClient().previewImport(request, options),
    applyImport: (request, options) => getClient().applyImport(request, options),
  };
}

const ENTITY_TYPE_LABELS: Record<PortabilitySafetyEntityType, string> = {
  bot: 'Bot',
  skill: '技能',
  group: '群组',
  routine: '例行任务',
};

const FIELD_LABELS: Record<string, string> = {
  name: '名称',
  description: '简介',
  systemPrompt: '角色指令',
  content: '正文',
  prompt: '提示词',
};

export function formatPortabilityFindingLocation(
  finding: PortabilitySafetyFinding,
): string {
  const entityLabel = ENTITY_TYPE_LABELS[finding.entityType] ?? finding.entityType;
  const fieldLabel = FIELD_LABELS[finding.field] ?? finding.field;
  return `${entityLabel}「${finding.entityName}」· ${fieldLabel}`;
}

export function formatPortabilityBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib >= 100 ? Math.round(kib) : kib.toFixed(1)} KiB`;
  const mib = kib / 1024;
  return `${mib >= 10 ? mib.toFixed(1) : mib.toFixed(2)} MiB`;
}

export function parsePortabilityErrorDetails(
  err: unknown,
): PortabilityErrorDetails | null {
  if (!(err instanceof ClientApiError) || err.details === undefined) {
    return null;
  }
  const parsed = PortabilityErrorDetailsSchema.safeParse(err.details);
  return parsed.success ? parsed.data : null;
}

export function formatPortabilityErrorMessage(
  err: unknown,
  fallback: string,
): string {
  if (err instanceof ClientApiError) {
    const msg = err.message.trim();
    if (err.code === 'PAYLOAD_TOO_LARGE') {
      return msg || '配置包体积超过 6 MiB 上限，请精简内容或改为单 Bot 导出';
    }
    if (err.code === 'RATE_LIMITED') {
      return msg || '当前已有导入任务正在执行，请稍后重试';
    }
    if (msg) return msg;
  }
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim();
  }
  return fallback;
}

function recordPortabilityError(
  err: unknown,
  fallback: string,
  targets: {
    error: Ref<string | null>;
    findings: Ref<PortabilitySafetyFinding[]>;
    limitErrors: Ref<PortabilityLimitError[]>;
    validationErrors?: Ref<ImportValidationError[]>;
  },
): void {
  const details = parsePortabilityErrorDetails(err);
  if (details?.findings?.length) {
    targets.findings.value = [...details.findings];
  }
  if (details?.limitErrors?.length) {
    targets.limitErrors.value = [...details.limitErrors];
  }
  if (targets.validationErrors && details?.validationErrors?.length) {
    targets.validationErrors.value = [...details.validationErrors];
  }
  targets.error.value = formatPortabilityErrorMessage(err, fallback);
}

export function usePortability(getActions: () => PortabilityActions | undefined) {
  // --- Export state ---
  const exportPreview = ref<ExportPreviewResult | null>(null);
  const exportLoading = ref(false);
  const exportDownloading = ref(false);
  const exportError = ref<string | null>(null);
  const exportExtraFindings = ref<PortabilitySafetyFinding[]>([]);
  const exportExtraLimitErrors = ref<PortabilityLimitError[]>([]);
  let exportSeq = 0;

  const exportSafetyFindings = computed<PortabilitySafetyFinding[]>(() => [
    ...(exportPreview.value?.safetyFindings ?? []),
    ...exportExtraFindings.value,
  ]);
  const exportBlockingFindings = computed(() =>
    exportSafetyFindings.value.filter((f) => f.severity === 'block'),
  );
  const exportWarningFindings = computed(() =>
    exportSafetyFindings.value.filter((f) => f.severity === 'warn'),
  );
  const exportLimitErrors = computed<PortabilityLimitError[]>(() => [
    ...(exportPreview.value?.limitErrors ?? []),
    ...exportExtraLimitErrors.value,
  ]);
  const exportHasBlockers = computed(
    () =>
      Boolean(exportPreview.value?.blocked) ||
      exportBlockingFindings.value.length > 0 ||
      exportLimitErrors.value.length > 0,
  );

  function resetExport(): void {
    exportSeq += 1;
    exportPreview.value = null;
    exportLoading.value = false;
    exportDownloading.value = false;
    exportError.value = null;
    exportExtraFindings.value = [];
    exportExtraLimitErrors.value = [];
  }

  async function loadExportPreview(query: PortabilityExportQuery): Promise<void> {
    const actions = getActions();
    if (!actions) return;
    const seq = ++exportSeq;
    exportLoading.value = true;
    exportDownloading.value = false;
    exportError.value = null;
    exportPreview.value = null;
    exportExtraFindings.value = [];
    exportExtraLimitErrors.value = [];
    try {
      const result = await actions.previewExport(query);
      if (seq !== exportSeq) return;
      exportPreview.value = result;
    } catch (err) {
      if (seq !== exportSeq) return;
      recordPortabilityError(err, '加载导出预览失败，请重试', {
        error: exportError,
        findings: exportExtraFindings,
        limitErrors: exportExtraLimitErrors,
      });
    } finally {
      if (seq === exportSeq) {
        exportLoading.value = false;
      }
    }
  }

  async function runExportDownload(
    query: PortabilityExportQuery,
  ): Promise<boolean> {
    const actions = getActions();
    if (
      !actions ||
      exportLoading.value ||
      exportDownloading.value ||
      exportHasBlockers.value
    ) {
      return false;
    }
    const seq = ++exportSeq;
    exportDownloading.value = true;
    exportError.value = null;
    exportExtraFindings.value = [];
    exportExtraLimitErrors.value = [];
    try {
      const downloaded = await actions.downloadExport(query);
      if (seq !== exportSeq) return false;
      triggerBlobDownload(downloaded.blob, downloaded.filename);
      return true;
    } catch (err) {
      if (seq !== exportSeq) return false;
      recordPortabilityError(err, '导出配置包失败，请重试', {
        error: exportError,
        findings: exportExtraFindings,
        limitErrors: exportExtraLimitErrors,
      });
      return false;
    } finally {
      if (seq === exportSeq) {
        exportDownloading.value = false;
      }
    }
  }

  // --- Import state ---
  const importContent = ref('');
  const importFilename = ref<string | null>(null);
  const importMode = ref<ImportMode>('merge');
  const importModeUserOverridden = ref(false);
  const importPreview = ref<ImportPreviewResult | null>(null);
  const importResult = ref<ImportApplyResult | null>(null);
  const importLoading = ref(false);
  const importApplying = ref(false);
  const importError = ref<string | null>(null);
  const importExtraFindings = ref<PortabilitySafetyFinding[]>([]);
  const importExtraLimitErrors = ref<PortabilityLimitError[]>([]);
  const importExtraValidationErrors = ref<ImportValidationError[]>([]);
  let importSeq = 0;

  const importSafetyFindings = computed<PortabilitySafetyFinding[]>(() => [
    ...(importPreview.value?.safetyFindings ?? []),
    ...importExtraFindings.value,
  ]);
  const importBlockingFindings = computed(() =>
    importSafetyFindings.value.filter((f) => f.severity === 'block'),
  );
  const importWarningFindings = computed(() =>
    importSafetyFindings.value.filter((f) => f.severity === 'warn'),
  );
  const importLimitErrors = computed<PortabilityLimitError[]>(() => [
    ...(importPreview.value?.limitErrors ?? []),
    ...importExtraLimitErrors.value,
  ]);
  const importValidationErrors = computed<ImportValidationError[]>(() => [
    ...(importPreview.value?.validationErrors ?? []),
    ...importExtraValidationErrors.value,
  ]);
  const importHasBlockers = computed(
    () =>
      Boolean(importPreview.value?.blocked) ||
      importBlockingFindings.value.length > 0 ||
      importLimitErrors.value.length > 0 ||
      importValidationErrors.value.length > 0,
  );

  function clearImportPreviewState(): void {
    importPreview.value = null;
    importResult.value = null;
    importError.value = null;
    importExtraFindings.value = [];
    importExtraLimitErrors.value = [];
    importExtraValidationErrors.value = [];
  }

  function resetImport(): void {
    importSeq += 1;
    importContent.value = '';
    importFilename.value = null;
    importMode.value = 'merge';
    importModeUserOverridden.value = false;
    importLoading.value = false;
    importApplying.value = false;
    clearImportPreviewState();
  }

  function setImportContent(text: string, filename: string | null = null): void {
    importSeq += 1;
    importContent.value = text;
    importFilename.value = filename;
    importModeUserOverridden.value = false;
    importLoading.value = false;
    importApplying.value = false;
    clearImportPreviewState();
  }

  async function loadImportFile(file: File): Promise<boolean> {
    const seq = ++importSeq;
    importLoading.value = false;
    importApplying.value = false;
    try {
      const text = await file.text();
      if (seq !== importSeq) return false;
      setImportContent(text, file.name);
      return true;
    } catch (err) {
      if (seq !== importSeq) return false;
      importError.value = formatPortabilityErrorMessage(
        err,
        '读取文件失败，请重试',
      );
      return false;
    }
  }

  async function runImportPreview(overrideMode?: ImportMode): Promise<boolean> {
    const actions = getActions();
    const content = importContent.value;
    if (!actions || !content.trim()) {
      importError.value = '请先选择配置文件或粘贴 YAML / JSON 内容';
      return false;
    }
    const seq = ++importSeq;
    importLoading.value = true;
    importApplying.value = false;
    importError.value = null;
    importResult.value = null;
    importExtraFindings.value = [];
    importExtraLimitErrors.value = [];
    importExtraValidationErrors.value = [];
    try {
      const modeToSend =
        overrideMode ??
        (importModeUserOverridden.value ? importMode.value : undefined);
      const request: PortabilityImportRequest = modeToSend
        ? { content, mode: modeToSend }
        : { content };
      const preview = await actions.previewImport(request);
      if (seq !== importSeq) return false;
      importPreview.value = preview;
      if (!overrideMode && !importModeUserOverridden.value) {
        importMode.value =
          preview.recommendedMode ??
          (preview.scope === 'bot' ? 'clone' : 'merge');
      } else {
        importMode.value = preview.mode;
      }
      return true;
    } catch (err) {
      if (seq !== importSeq) return false;
      importPreview.value = null;
      recordPortabilityError(err, '解析或预览导入失败，请检查配置包格式', {
        error: importError,
        findings: importExtraFindings,
        limitErrors: importExtraLimitErrors,
        validationErrors: importExtraValidationErrors,
      });
      return false;
    } finally {
      if (seq === importSeq) {
        importLoading.value = false;
      }
    }
  }

  async function setImportMode(nextMode: ImportMode): Promise<void> {
    if (importMode.value === nextMode && importModeUserOverridden.value) {
      return;
    }
    importMode.value = nextMode;
    importModeUserOverridden.value = true;
    if (importPreview.value && importContent.value.trim()) {
      await runImportPreview(nextMode);
    }
  }

  async function runImportApply(): Promise<ImportApplyResult | null> {
    const actions = getActions();
    if (
      !actions ||
      importLoading.value ||
      importApplying.value ||
      !importPreview.value ||
      importHasBlockers.value
    ) {
      return null;
    }
    const seq = ++importSeq;
    importApplying.value = true;
    importError.value = null;
    importExtraFindings.value = [];
    importExtraLimitErrors.value = [];
    importExtraValidationErrors.value = [];
    try {
      const applied = await actions.applyImport({
        content: importContent.value,
        mode: importMode.value,
      });
      if (seq !== importSeq) return null;
      importResult.value = applied;
      return applied;
    } catch (err) {
      if (seq !== importSeq) return null;
      recordPortabilityError(err, '应用导入失败，请重试', {
        error: importError,
        findings: importExtraFindings,
        limitErrors: importExtraLimitErrors,
        validationErrors: importExtraValidationErrors,
      });
      return null;
    } finally {
      if (seq === importSeq) {
        importApplying.value = false;
      }
    }
  }

  return {
    exportPreview,
    exportLoading,
    exportDownloading,
    exportError,
    exportSafetyFindings,
    exportBlockingFindings,
    exportWarningFindings,
    exportLimitErrors,
    exportHasBlockers,
    loadExportPreview,
    runExportDownload,
    resetExport,
    importContent,
    importFilename,
    importMode,
    importModeUserOverridden,
    importPreview,
    importResult,
    importLoading,
    importApplying,
    importError,
    importSafetyFindings,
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
  };
}
