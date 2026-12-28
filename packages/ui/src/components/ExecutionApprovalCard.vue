<script setup lang="ts">
import {
  isApprovalSessionExemptible,
  type DestructiveActionPreview,
  type ExecutionApprovalDecision,
  type ToolCallProjection,
} from '@bots/protocol';
import {
  APPROVAL_CATEGORY_LABELS,
  DESTRUCTIVE_MODE_LABELS,
  DESTRUCTIVE_PERMANENT_BANNER,
  DESTRUCTIVE_TARGET_KIND_LABELS,
  DESTRUCTIVE_TRUNCATED_WARNING,
  formatApprovalActionLabels,
  formatByteSize,
  formatDestructiveApproveLabel,
  formatTaintBanner,
} from '../utils/activityFormat.js';

const props = defineProps<{
  toolCalls: readonly ToolCallProjection[];
  pendingApprovalIds?: Readonly<Record<string, boolean>>;
  approvalErrors?: Readonly<Record<string, string | undefined>>;
}>();

const emit = defineEmits<{
  resolveApproval: [
    payload: { approvalId: string; decision: ExecutionApprovalDecision },
  ];
  openLiveView: [payload: { approvalId: string }];
}>();

function formatPayload(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function isSubmittingApproval(approvalId: string): boolean {
  return Boolean(props.pendingApprovalIds?.[approvalId]);
}

function submitDecision(
  approvalId: string,
  decision: ExecutionApprovalDecision,
): void {
  if (isSubmittingApproval(approvalId)) {
    return;
  }
  emit('resolveApproval', { approvalId, decision });
}

function approveButtonLabel(tool: ToolCallProjection): string {
  const preview = tool.approval?.destructivePreview;
  if (preview) {
    return formatDestructiveApproveLabel(preview.mode);
  }
  return formatApprovalActionLabels(tool.approval!.category).allowOnce;
}

function isPermanentDelete(tool: ToolCallProjection): boolean {
  return tool.approval?.destructivePreview?.mode === 'permanent';
}

function previewCountValue(
  count: number,
  preview: DestructiveActionPreview,
): string {
  return preview.truncated ? `至少 ${count}` : String(count);
}

function previewSizeValue(preview: DestructiveActionPreview): string {
  const formatted = formatByteSize(preview.totalBytes);
  return preview.truncated ? `至少 ${formatted}` : formatted;
}
</script>

<template>
  <div v-if="props.toolCalls.length > 0" class="my-1.5 space-y-2.5">
    <div
      v-for="tool in props.toolCalls"
      :key="`approval-${tool.approval!.approvalId}`"
      role="region"
      :aria-label="`等待审批：${tool.approval!.summary}`"
      data-testid="execution-approval-card"
      :class="[
        'liquid-glass-strong rounded-card p-4 space-y-3 text-xs ring-1 ring-inset',
        isPermanentDelete(tool) ? 'ring-danger/50' : 'ring-warn/30',
      ]"
    >
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2 min-w-0">
          <span
            :class="[
              'w-2 h-2 rounded-pill animate-pulse shrink-0',
              isPermanentDelete(tool) ? 'bg-danger' : 'bg-warn',
            ]"
          />
          <span
            :class="[
              'rounded-pill px-2 py-0.5 text-[10px] font-semibold shrink-0',
              isPermanentDelete(tool)
                ? 'bg-danger-soft text-danger-foreground'
                : 'bg-warn-soft text-warn-foreground',
            ]"
          >
            {{ APPROVAL_CATEGORY_LABELS[tool.approval!.category] }}
          </span>
          <span class="font-semibold text-ink truncate">
            {{ tool.approval!.machineLabel }}
          </span>
        </div>
        <span
          :class="[
            'rounded-pill px-2 py-0.5 text-[10px] font-medium shrink-0',
            isPermanentDelete(tool)
              ? 'bg-danger-soft text-danger-foreground'
              : 'bg-warn-soft text-warn-foreground',
          ]"
        >
          {{ isPermanentDelete(tool) ? '高危审批' : '需要审批' }}
        </span>
      </div>

      <div class="font-mono text-[12px] text-ink break-all">
        {{ tool.approval!.summary }}
      </div>

      <div
        v-if="tool.approval!.secretNames && tool.approval!.secretNames.length > 0"
        data-testid="approval-secret-badges"
        role="note"
        class="rounded-item bg-accent-soft/80 px-3 py-2 space-y-1.5 ring-1 ring-inset ring-accent/25"
      >
        <div class="text-[11px] font-medium text-accent">
          本次命令请求注入以下执行密钥（仅支持单次允许）：
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <span
            v-for="secretName in tool.approval!.secretNames"
            :key="secretName"
            :data-testid="`approval-secret-badge-${secretName}`"
            class="rounded-pill border border-accent/30 bg-panel/80 px-2 py-0.5 text-[10.5px] font-mono font-medium text-ink"
          >
            {{ secretName }}
          </span>
        </div>
      </div>

      <div
        v-if="tool.approval!.taintSource"
        data-testid="approval-taint-banner"
        role="note"
        class="rounded-item bg-warn-soft px-3 py-2 text-[11.5px] leading-relaxed text-warn-foreground ring-1 ring-inset ring-warn/25"
      >
        {{ formatTaintBanner(tool.approval!.taintSource) }}
      </div>

      <div
        v-if="tool.approval!.destructivePreview"
        data-testid="destructive-preview-panel"
        :data-mode="tool.approval!.destructivePreview.mode"
        :class="[
          'rounded-control border bg-code p-3 space-y-2.5',
          isPermanentDelete(tool) ? 'border-danger/40' : 'border-warn/25',
        ]"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span
            data-testid="destructive-preview-mode-badge"
            :class="[
              'rounded-pill px-2 py-0.5 text-[10.5px] font-semibold',
              isPermanentDelete(tool)
                ? 'bg-danger-soft text-danger-foreground'
                : 'bg-warn-soft text-warn-foreground',
            ]"
          >
            {{ DESTRUCTIVE_MODE_LABELS[tool.approval!.destructivePreview.mode] }}
          </span>
        </div>

        <div
          v-if="isPermanentDelete(tool)"
          data-testid="destructive-preview-permanent-banner"
          role="alert"
          class="rounded-item bg-danger-soft px-3 py-2 text-[11.5px] font-medium leading-relaxed text-danger-foreground ring-1 ring-inset ring-danger/35"
        >
          {{ DESTRUCTIVE_PERMANENT_BANNER }}
        </div>

        <div
          data-testid="destructive-preview-metrics"
          class="flex flex-wrap items-center gap-1.5 text-[11px] text-ink-secondary tabular-nums"
        >
          <span class="rounded-pill bg-ink/[0.05] px-2 py-0.5">
            文件 {{ previewCountValue(tool.approval!.destructivePreview.fileCount, tool.approval!.destructivePreview) }}
          </span>
          <span class="rounded-pill bg-ink/[0.05] px-2 py-0.5">
            目录 {{ previewCountValue(tool.approval!.destructivePreview.dirCount, tool.approval!.destructivePreview) }}
          </span>
          <span
            v-if="tool.approval!.destructivePreview.symlinkCount > 0"
            class="rounded-pill bg-ink/[0.05] px-2 py-0.5"
          >
            符号链接 {{ previewCountValue(tool.approval!.destructivePreview.symlinkCount, tool.approval!.destructivePreview) }}
          </span>
          <span class="rounded-pill bg-ink/[0.05] px-2 py-0.5">
            大小 {{ previewSizeValue(tool.approval!.destructivePreview) }}
          </span>
        </div>

        <div
          v-if="tool.approval!.destructivePreview.truncated"
          data-testid="destructive-preview-truncated-warning"
          role="note"
          class="rounded-item bg-warn-soft px-2.5 py-1.5 text-[11px] leading-relaxed text-warn-foreground ring-1 ring-inset ring-warn/25"
        >
          {{ DESTRUCTIVE_TRUNCATED_WARNING }}
        </div>

        <div
          v-if="tool.approval!.destructivePreview.targets.length > 0"
          data-testid="destructive-preview-targets"
          class="space-y-1"
        >
          <div class="text-[10.5px] font-medium text-ink-muted">
            目标路径（{{ tool.approval!.destructivePreview.targets.length }}）
          </div>
          <ul class="max-h-28 overflow-auto space-y-1">
            <li
              v-for="(target, index) in tool.approval!.destructivePreview.targets"
              :key="`${index}-${target.path}`"
              class="flex items-start gap-1.5 text-[11px]"
            >
              <span class="rounded bg-ink/[0.06] px-1.5 py-0.5 text-[10px] text-ink-secondary shrink-0">
                {{ DESTRUCTIVE_TARGET_KIND_LABELS[target.kind] }}
              </span>
              <span class="font-mono text-ink break-all">{{ target.path }}</span>
            </li>
          </ul>
        </div>

        <div
          v-if="tool.approval!.destructivePreview.samplePaths.length > 0"
          data-testid="destructive-preview-samples"
          class="space-y-1"
        >
          <div class="text-[10.5px] font-medium text-ink-muted">
            影响路径示例（{{ tool.approval!.destructivePreview.samplePaths.length }}）
          </div>
          <ul class="max-h-28 overflow-auto space-y-0.5 font-mono text-[11px] text-ink-secondary">
            <li
              v-for="(samplePath, index) in tool.approval!.destructivePreview.samplePaths"
              :key="`${index}-${samplePath}`"
              class="break-all"
            >
              {{ samplePath }}
            </li>
          </ul>
        </div>

        <div
          v-if="tool.approval!.destructivePreview.missingPaths.length > 0"
          data-testid="destructive-preview-missing"
          role="note"
          class="rounded-item bg-ink/[0.04] px-2.5 py-1.5 space-y-1 text-[11px] text-ink-muted"
        >
          <div>
            以下路径当前不存在，将被跳过（{{ tool.approval!.destructivePreview.missingPaths.length }}）：
          </div>
          <ul class="max-h-20 overflow-auto space-y-0.5 font-mono">
            <li
              v-for="(missingPath, index) in tool.approval!.destructivePreview.missingPaths"
              :key="`${index}-${missingPath}`"
              class="break-all"
            >
              {{ missingPath }}
            </li>
          </ul>
        </div>
      </div>

      <pre
        v-else-if="tool.input !== undefined"
        class="max-h-36 overflow-auto rounded-control border border-code-border bg-code p-2.5 text-[11.5px] leading-relaxed text-ink-secondary font-mono"
      >{{ formatPayload(tool.input) }}</pre>

      <div
        v-if="props.approvalErrors?.[tool.approval!.approvalId]"
        data-testid="execution-approval-error"
        role="alert"
        aria-live="assertive"
        class="rounded-item bg-danger-soft px-3 py-2 text-xs text-danger-foreground ring-1 ring-inset ring-danger/25"
      >
        {{ props.approvalErrors[tool.approval!.approvalId] }}
      </div>

      <div class="flex flex-wrap items-center gap-2 pt-0.5">
        <button
          v-if="tool.approval!.category === 'human_handoff'"
          type="button"
          data-testid="approval-open-live-view"
          class="min-h-[44px] md:min-h-0 rounded-pill border border-accent/40 bg-accent/10 px-3.5 py-1.5 text-[11.5px] font-medium text-accent hover:bg-accent/20 transition-all duration-200 ease-liquid active:scale-[0.97]"
          @click="emit('openLiveView', { approvalId: tool.approval!.approvalId })"
        >
          打开实时画面
        </button>
        <button
          type="button"
          data-testid="approval-allow-once"
          :disabled="isSubmittingApproval(tool.approval!.approvalId)"
          :class="[
            'min-h-[44px] md:min-h-0 rounded-pill px-3.5 py-1.5 text-[11.5px] font-medium text-accent-foreground hover:opacity-90 disabled:opacity-45 transition-all duration-200 ease-liquid active:scale-[0.97]',
            isPermanentDelete(tool) ? 'bg-danger font-semibold' : 'bg-accent',
          ]"
          @click="submitDecision(tool.approval!.approvalId, 'allow_once')"
        >
          {{ approveButtonLabel(tool) }}
        </button>
        <button
          v-if="
            isApprovalSessionExemptible(
              tool.approval!.category,
              tool.approval!.taintSource,
              tool.approval!.secretNames,
            )
          "
          type="button"
          data-testid="approval-allow-session"
          :disabled="isSubmittingApproval(tool.approval!.approvalId)"
          class="min-h-[44px] md:min-h-0 rounded-pill bg-warn-soft px-3.5 py-1.5 text-[11.5px] font-medium text-warn-foreground hover:opacity-85 disabled:opacity-45 transition-all duration-200 ease-liquid active:scale-[0.97]"
          @click="
            submitDecision(tool.approval!.approvalId, 'allow_for_session')
          "
        >
          本会话均允许
        </button>
        <button
          type="button"
          data-testid="approval-deny"
          :disabled="isSubmittingApproval(tool.approval!.approvalId)"
          class="min-h-[44px] md:min-h-0 rounded-pill border border-hairline bg-ink/[0.04] px-3.5 py-1.5 text-[11.5px] font-medium text-ink-secondary hover:bg-danger-soft hover:text-danger-foreground disabled:opacity-45 transition-all duration-200 ease-liquid active:scale-[0.97]"
          @click="submitDecision(tool.approval!.approvalId, 'deny')"
        >
          {{ formatApprovalActionLabels(tool.approval!.category).deny }}
        </button>
      </div>
    </div>
  </div>
</template>
