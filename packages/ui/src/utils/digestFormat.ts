import type {
  ChannelBindingDto,
  ExternalChannelDto,
  RoutineDigestCounts,
} from '@bots/protocol';

export type DigestWindowHoursPreset = 12 | 24 | 72;

export interface DigestWindowPreset {
  readonly hours: DigestWindowHoursPreset;
  readonly shortLabel: string;
  readonly label: string;
}

export const DIGEST_WINDOW_PRESETS: readonly DigestWindowPreset[] = [
  { hours: 12, shortLabel: '12h', label: '近 12 小时' },
  { hours: 24, shortLabel: '24h', label: '近 24 小时' },
  { hours: 72, shortLabel: '72h', label: '近 72 小时' },
];

export function formatDigestWindowLabel(hours: number): string {
  const preset = DIGEST_WINDOW_PRESETS.find((p) => p.hours === hours);
  return preset ? preset.label : `近 ${hours} 小时`;
}

export type DigestSummaryPillKey = 'succeeded' | 'failed' | 'other' | 'attention';

export interface DigestSummaryPill {
  readonly key: DigestSummaryPillKey;
  readonly label: string;
  readonly count: number;
  readonly badgeClass: string;
}

export function buildDigestSummaryPills(
  counts: RoutineDigestCounts,
  liveAttentionCount: number,
): readonly DigestSummaryPill[] {
  const otherCount =
    counts.budgetStopped +
    counts.skippedBusy +
    counts.rateLimited +
    counts.missed +
    counts.aborted +
    counts.targetMissing +
    counts.running;

  return [
    {
      key: 'succeeded',
      label: '成功',
      count: counts.succeeded,
      badgeClass:
        counts.succeeded > 0
          ? 'bg-ok-soft text-ok-foreground'
          : 'bg-ink/[0.05] text-ink-secondary',
    },
    {
      key: 'failed',
      label: '失败',
      count: counts.failed,
      badgeClass:
        counts.failed > 0
          ? 'bg-danger-soft text-danger-foreground'
          : 'bg-ink/[0.05] text-ink-secondary',
    },
    {
      key: 'other',
      label: '其他',
      count: otherCount,
      badgeClass:
        otherCount > 0
          ? 'bg-warn-soft text-warn-foreground'
          : 'bg-ink/[0.05] text-ink-secondary',
    },
    {
      key: 'attention',
      label: '待处理',
      count: liveAttentionCount,
      badgeClass:
        liveAttentionCount > 0
          ? 'bg-warn-soft text-warn-foreground'
          : 'bg-ink/[0.05] text-ink-secondary',
    },
  ];
}

export interface DigestDmBindingOption {
  readonly bindingId: string;
  readonly channelId: string;
  readonly channelName: string;
  readonly channelEnabled: boolean;
  readonly externalChatTitle: string | null;
  readonly externalChatId: string;
  readonly targetType: ChannelBindingDto['targetType'];
  readonly targetId: string;
  readonly label: string;
}

function toDmBindingOption(
  channel: ExternalChannelDto,
  binding: ChannelBindingDto,
): DigestDmBindingOption {
  const chatName = binding.externalChatTitle?.trim() || binding.externalChatId;
  return {
    bindingId: binding.id,
    channelId: channel.id,
    channelName: channel.name,
    channelEnabled: channel.enabled,
    externalChatTitle: binding.externalChatTitle,
    externalChatId: binding.externalChatId,
    targetType: binding.targetType,
    targetId: binding.targetId,
    label: `${channel.name} · ${chatName}`,
  };
}

/**
 * Returns only private DM bindings (`externalChatType === 'dm'`) belonging to
 * enabled External Channels, preventing cross-bot digests from leaking to
 * external group chats.
 */
export function listEligibleDigestDmBindings(
  channels: readonly ExternalChannelDto[],
): DigestDmBindingOption[] {
  const options: DigestDmBindingOption[] = [];
  for (const channel of channels) {
    if (!channel.enabled) continue;
    for (const binding of channel.bindings) {
      if (binding.externalChatType !== 'dm') continue;
      if (binding.inboundOnly === true) continue;
      options.push(toDmBindingOption(channel, binding));
    }
  }
  return options;
}

export type SavedDigestBindingStatus =
  | { readonly kind: 'none' }
  | { readonly kind: 'eligible'; readonly option: DigestDmBindingOption }
  | { readonly kind: 'channel_disabled'; readonly option: DigestDmBindingOption }
  | { readonly kind: 'binding_inbound_only'; readonly option: DigestDmBindingOption }
  | { readonly kind: 'missing' };

export function resolveSavedDigestBindingStatus(
  channels: readonly ExternalChannelDto[],
  channelBindingId: string | null,
): SavedDigestBindingStatus {
  if (!channelBindingId) {
    return { kind: 'none' };
  }
  for (const channel of channels) {
    for (const binding of channel.bindings) {
      if (binding.id !== channelBindingId) continue;
      if (binding.externalChatType !== 'dm') {
        return { kind: 'missing' };
      }
      const option = toDmBindingOption(channel, binding);
      if (channel.enabled && binding.inboundOnly === true) {
        return { kind: 'binding_inbound_only', option };
      }
      return channel.enabled
        ? { kind: 'eligible', option }
        : { kind: 'channel_disabled', option };
    }
  }
  return { kind: 'missing' };
}
