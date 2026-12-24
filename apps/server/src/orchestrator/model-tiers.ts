import type { ModelTier } from '@bots/protocol';

export type ModelTierMap = Partial<Record<ModelTier, string>>;

export function resolveEffectiveModel(
  defaultModel: string,
  tiers: ModelTierMap,
  botTier: ModelTier | null | undefined,
  routineTier: ModelTier | null | undefined,
): string {
  const selectedTier = routineTier ?? botTier;
  return (selectedTier ? tiers[selectedTier] : undefined) ?? defaultModel;
}
