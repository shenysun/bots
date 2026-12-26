import type {
  BotDto,
  GroupDto,
  RoutineDto,
  RoutineLastRunStatus,
  RoutineTriggerKind,
} from '@bots/protocol';

export function formatRoutineTriggerKindLabel(
  kind: RoutineTriggerKind,
): string {
  return kind === 'webhook' ? 'Webhook 例程' : '定时例程';
}

export function formatRoutineTimestamp(
  iso: string | null | undefined,
  timeZone?: string,
): string {
  if (!iso) {
    return '—';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      ...(timeZone ? { timeZone } : {}),
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  }
}

export function formatRoutineTriggerSummary(routine: RoutineDto): string {
  if (routine.trigger.kind === 'webhook') {
    return `Webhook · ${routine.trigger.tokenPrefix}…`;
  }
  if (routine.trigger.scheduleKind === 'once') {
    const when = formatRoutineTimestamp(
      routine.trigger.runAt,
      routine.trigger.timezone,
    );
    return `单次 · ${when} (${routine.trigger.timezone})`;
  }
  return `定时 · ${routine.trigger.cron} (${routine.trigger.timezone})`;
}

export interface RoutineStatusMeta {
  readonly label: string;
  readonly badgeClass: string;
}

export function formatRoutineStatusMeta(
  status: RoutineLastRunStatus | null,
): RoutineStatusMeta {
  switch (status) {
    case 'succeeded':
      return { label: '成功', badgeClass: 'bg-ok-soft text-ok-foreground' };
    case 'failed':
      return {
        label: '失败',
        badgeClass: 'bg-danger-soft text-danger-foreground',
      };
    case 'skipped_busy':
      return {
        label: '繁忙跳过',
        badgeClass: 'bg-warn-soft text-warn-foreground',
      };
    case 'rate_limited':
      return {
        label: '已限流',
        badgeClass: 'bg-warn-soft text-warn-foreground',
      };
    case 'missed':
      return {
        label: '已错过',
        badgeClass: 'bg-ink/[0.06] text-ink-secondary',
      };
    case 'budget_stopped':
      return {
        label: '预算停机',
        badgeClass: 'bg-warn-soft text-warn-foreground',
      };
    default:
      return {
        label: '未运行',
        badgeClass: 'bg-ink/[0.05] text-ink-muted',
      };
  }
}

export function resolveRoutineTarget(
  routine: RoutineDto,
  bots: readonly BotDto[],
  groups: readonly GroupDto[],
): { readonly name: string; readonly kindLabel: string; readonly exists: boolean } {
  if (routine.target.type === 'group') {
    const group = groups.find((g) => g.id === routine.target.id);
    return {
      name: group?.name ?? routine.target.id,
      kindLabel: '群组',
      exists: Boolean(group),
    };
  }
  const bot = bots.find((b) => b.id === routine.target.id);
  return {
    name: bot?.name ?? routine.target.id,
    kindLabel: 'Bot',
    exists: Boolean(bot),
  };
}
