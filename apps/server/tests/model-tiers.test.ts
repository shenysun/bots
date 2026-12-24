import { describe, expect, it } from 'vitest';
import {
  resolveEffectiveModel,
  type ModelTierMap,
} from '../src/orchestrator/model-tiers.js';

describe('resolveEffectiveModel', () => {
  const defaultModel = 'claude-sonnet-4-6';
  const tiers: ModelTierMap = {
    fast: 'claude-haiku-4-5',
    balanced: 'claude-sonnet-4-6',
    deep: 'claude-opus-4-6',
  };

  it('uses defaultModel when both botTier and routineTier are null or undefined', () => {
    expect(resolveEffectiveModel(defaultModel, tiers, null, null)).toBe(
      defaultModel,
    );
    expect(resolveEffectiveModel(defaultModel, tiers, undefined, undefined)).toBe(
      defaultModel,
    );
  });

  it('uses botTier when routineTier is null or undefined', () => {
    expect(resolveEffectiveModel(defaultModel, tiers, 'fast', null)).toBe(
      'claude-haiku-4-5',
    );
    expect(resolveEffectiveModel(defaultModel, tiers, 'deep', undefined)).toBe(
      'claude-opus-4-6',
    );
  });

  it('prefers routineTier over botTier', () => {
    expect(resolveEffectiveModel(defaultModel, tiers, 'deep', 'fast')).toBe(
      'claude-haiku-4-5',
    );
    expect(resolveEffectiveModel(defaultModel, tiers, 'fast', 'deep')).toBe(
      'claude-opus-4-6',
    );
  });

  it('falls back to defaultModel when the selected tier is unmapped or config is empty', () => {
    const partialTiers: ModelTierMap = { fast: 'claude-haiku-4-5' };
    expect(
      resolveEffectiveModel(defaultModel, partialTiers, 'deep', null),
    ).toBe(defaultModel);
    expect(
      resolveEffectiveModel(defaultModel, partialTiers, 'fast', 'deep'),
    ).toBe(defaultModel);
    expect(resolveEffectiveModel(defaultModel, {}, 'fast', 'deep')).toBe(
      defaultModel,
    );
  });
});
