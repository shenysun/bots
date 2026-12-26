import type {
  ModelTier,
  ModelTierStatuses,
  ModelTierWarningCode,
} from '@bots/protocol';

export const MODEL_TIER_LABELS: Readonly<Record<ModelTier, string>> = {
  fast: 'Fast',
  balanced: 'Balanced',
  deep: 'Deep',
};

const MODEL_TIER_WARNING_LABELS: Readonly<Record<ModelTierWarningCode, string>> = {
  unmapped_tier: '未配置该档位，将回退到默认模型',
  non_chat_model: '所配模型可能非对话模型',
  missing_tool_use: '所配模型可能不支持工具调用',
  missing_vision: '所配模型可能不支持图片理解',
};

export function formatModelTier(tier: ModelTier | null | undefined): string {
  return tier ? MODEL_TIER_LABELS[tier] : 'Default';
}

export function resolveModelTierWarnings(
  tier: ModelTier | null | undefined,
  statuses: ModelTierStatuses | null | undefined,
): ModelTierWarningCode[] {
  if (!statuses) return [];
  if (!tier) return [...statuses.default.warnings];
  const entry = statuses[tier];
  if (entry.configured) return [...entry.warnings];
  return [
    ...new Set<ModelTierWarningCode>([
      'unmapped_tier',
      ...entry.warnings,
      ...statuses.default.warnings,
    ]),
  ];
}

export function formatModelTierWarningSummary(
  warnings: readonly ModelTierWarningCode[],
): string {
  if (warnings.length === 0) return '';
  return [...new Set(warnings)]
    .map((code) => MODEL_TIER_WARNING_LABELS[code])
    .join('；');
}
