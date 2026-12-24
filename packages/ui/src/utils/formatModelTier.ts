import type { ModelTier } from '@bots/protocol';

export const MODEL_TIER_LABELS: Readonly<Record<ModelTier, string>> = {
  fast: 'Fast',
  balanced: 'Balanced',
  deep: 'Deep',
};

export function formatModelTier(tier: ModelTier | null | undefined): string {
  return tier ? MODEL_TIER_LABELS[tier] : 'Default';
}
