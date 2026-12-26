import type {
  ActivityItemStatus,
  ActivityTriggerKind,
  BotDto,
  ExecutionApprovalCategory,
  GroupDto,
} from '@bots/protocol';

export const APPROVAL_CATEGORY_LABELS: Record<ExecutionApprovalCategory, string> = {
  shell: 'Shell',
  file_write: '写入文件',
  external_mcp: '外部 MCP',
  browser_action: '浏览器操作',
  human_handoff: '人工接管',
  routine_write: '例程写入',
  run_budget: '运行预算',
};

export interface ApprovalActionLabels {
  readonly allowOnce: string;
  readonly deny: string;
}

export function formatApprovalActionLabels(
  category: ExecutionApprovalCategory,
): ApprovalActionLabels {
  switch (category) {
    case 'run_budget':
      return { allowOnce: '继续执行', deny: '停止运行' };
    case 'human_handoff':
      return { allowOnce: '已完成，继续执行', deny: '拒绝接管并交还 Bot' };
    default:
      return { allowOnce: '仅本次允许', deny: '拒绝' };
  }
}

export interface ActivityStatusMeta {
  readonly label: string;
  readonly badgeClass: string;
}

export function formatActivityStatusMeta(
  status: ActivityItemStatus,
): ActivityStatusMeta {
  switch (status) {
    case 'running':
      return { label: '运行中', badgeClass: 'bg-accent-soft text-accent' };
    case 'succeeded':
      return { label: '成功', badgeClass: 'bg-ok-soft text-ok-foreground' };
    case 'failed':
      return { label: '失败', badgeClass: 'bg-danger-soft text-danger-foreground' };
    case 'skipped_busy':
      return { label: '繁忙跳过', badgeClass: 'bg-warn-soft text-warn-foreground' };
    case 'rate_limited':
      return { label: '已限流', badgeClass: 'bg-warn-soft text-warn-foreground' };
    case 'missed':
      return { label: '已错过', badgeClass: 'bg-ink/[0.06] text-ink-secondary' };
    case 'aborted':
      return { label: '已中止', badgeClass: 'bg-ink/[0.06] text-ink-secondary' };
    case 'target_missing':
      return { label: '目标缺失', badgeClass: 'bg-danger-soft text-danger-foreground' };
    case 'budget_stopped':
      return { label: '预算熔断', badgeClass: 'bg-warn-soft text-warn-foreground' };
  }
}

export function formatActivityTriggerKind(kind: ActivityTriggerKind): string {
  switch (kind) {
    case 'webhook':
      return 'Webhook';
    case 'manual':
      return '手动';
    case 'schedule':
      return '定时';
  }
}

export function formatActivityDuration(durationMs: number | null): string | null {
  if (durationMs === null || durationMs < 0) return null;
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const seconds = durationMs / 1000;
  if (seconds < 60) return `${seconds.toFixed(1).replace(/\.0$/, '')}s`;
  const minutes = Math.floor(seconds / 60);
  const remainSeconds = Math.floor(seconds % 60);
  return remainSeconds > 0 ? `${minutes}m ${remainSeconds}s` : `${minutes}m`;
}

export function formatRemainingExpiry(expiresAt: string, nowMs: number): string {
  const targetMs = Date.parse(expiresAt);
  if (Number.isNaN(targetMs)) return '—';
  const diffSec = Math.ceil((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return '已过期';
  if (diffSec < 60) return `剩 ${diffSec}s`;
  const minutes = Math.floor(diffSec / 60);
  const seconds = diffSec % 60;
  return seconds > 0 ? `剩 ${minutes}m ${seconds}s` : `剩 ${minutes}m`;
}

export function truncateActivityText(
  text: string | null | undefined,
  maxLength = 140,
): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, maxLength - 1)}…`;
}

export function resolveSessionLabel(
  sessionId: string,
  bots: readonly BotDto[],
  groups: readonly GroupDto[],
): { readonly label: string; readonly exists: boolean } {
  const group = groups.find((g) => g.id === sessionId);
  if (group) return { label: group.name, exists: true };
  const bot = bots.find((b) => b.id === sessionId);
  if (bot) return { label: bot.name, exists: true };
  return { label: sessionId, exists: false };
}

export function detectBrowserPushSupport(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window
  );
}
