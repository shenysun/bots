import { describe, expect, it, vi } from 'vitest';
import { ModelTierStatusesSchema } from '@bots/protocol';
import {
  evaluateModelTierPreflight,
  evaluateModelTierPreflightFromEnv,
  extractModelTiersFromEnv,
  formatModelTierSelectionWarning,
  resolveEffectiveModel,
  writeModelTierStartupWarnings,
  type ModelTierMap,
  type ModelTierPreflight,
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

  it('gives turnModelTier strict precedence, forces defaultModel on null, and falls back on unmapped turn tier', () => {
    expect(
      resolveEffectiveModel(defaultModel, tiers, 'fast', 'balanced', 'deep'),
    ).toBe('claude-opus-4-6');
    expect(
      resolveEffectiveModel(defaultModel, tiers, 'deep', 'fast', null),
    ).toBe(defaultModel);
    expect(
      resolveEffectiveModel(defaultModel, tiers, 'deep', null, null),
    ).toBe(defaultModel);
    expect(
      resolveEffectiveModel(defaultModel, tiers, 'deep', 'fast', undefined),
    ).toBe('claude-haiku-4-5');
    expect(
      resolveEffectiveModel(
        defaultModel,
        { fast: 'claude-haiku-4-5' },
        'fast',
        'fast',
        'deep',
      ),
    ).toBe(defaultModel);
  });
});

describe('Model Tier preflight evaluator', () => {
  it('extracts configured tiers from env and omits unset tiers', () => {
    expect(
      extractModelTiersFromEnv({
        BOTS_LLM_TIER_FAST: 'claude-haiku-4-5',
        BOTS_LLM_TIER_BALANCED: undefined,
        BOTS_LLM_TIER_DEEP: 'claude-opus-4-6',
      }),
    ).toEqual({
      fast: 'claude-haiku-4-5',
      deep: 'claude-opus-4-6',
    });
    expect(extractModelTiersFromEnv({})).toEqual({});
  });

  it('emits zero startupWarnings when llm.tiers is completely omitted and defaultModel is compatible', () => {
    const preflight: ModelTierPreflight = evaluateModelTierPreflightFromEnv({
      BOTS_LLM_MODEL: 'agy-cli/claude-sonnet-5-5',
    });

    expect(preflight.defaultModel).toBe('agy-cli/claude-sonnet-5-5');
    expect(preflight.tiers).toEqual({});
    expect(preflight.defaultWarnings).toEqual([]);
    expect(preflight.tierWarnings).toEqual({
      fast: ['unmapped_tier'],
      balanced: ['unmapped_tier'],
      deep: ['unmapped_tier'],
    });
    expect(preflight.startupWarnings).toEqual([]);
    expect(ModelTierStatusesSchema.parse(preflight.clientStatus)).toEqual({
      default: { configured: true, warnings: [] },
      fast: { configured: false, warnings: ['unmapped_tier'] },
      balanced: { configured: false, warnings: ['unmapped_tier'] },
      deep: { configured: false, warnings: ['unmapped_tier'] },
    });
    expect(JSON.stringify(preflight.clientStatus)).not.toContain('claude-sonnet');
  });

  it('does not copy defaultWarnings into unmapped tiers in clientStatus or emit partial-tier warning when zero tiers are configured', () => {
    const preflight = evaluateModelTierPreflight('o1-mini', {});

    expect(preflight.defaultWarnings).toEqual([
      'missing_tool_use',
      'missing_vision',
    ]);
    expect(preflight.clientStatus).toEqual({
      default: {
        configured: true,
        warnings: ['missing_tool_use', 'missing_vision'],
      },
      fast: { configured: false, warnings: ['unmapped_tier'] },
      balanced: { configured: false, warnings: ['unmapped_tier'] },
      deep: { configured: false, warnings: ['unmapped_tier'] },
    });
    expect(preflight.startupWarnings).toHaveLength(1);
    expect(preflight.startupWarnings[0]).toContain('o1-mini');
    expect(preflight.startupWarnings[0]).toContain('missing_tool_use');
    expect(preflight.startupWarnings[0]).toContain('missing_vision');
  });

  it('emits startupWarnings for partial tier mappings (1-2 tiers configured) and stays silent when all 3 are compatible', () => {
    const oneTier = evaluateModelTierPreflight('claude-sonnet-4-6', {
      fast: 'claude-haiku-4-5',
    });
    expect(oneTier.startupWarnings).toHaveLength(1);
    expect(oneTier.startupWarnings[0]).toContain('balanced');
    expect(oneTier.startupWarnings[0]).toContain('deep');
    expect(oneTier.startupWarnings[0]).toContain('claude-sonnet-4-6');

    const twoTiers = evaluateModelTierPreflight('claude-sonnet-4-6', {
      fast: 'claude-haiku-4-5',
      deep: 'claude-opus-4-6',
    });
    expect(twoTiers.startupWarnings).toHaveLength(1);
    expect(twoTiers.startupWarnings[0]).toContain('balanced');
    expect(twoTiers.startupWarnings[0]).not.toContain('fast');
    expect(twoTiers.startupWarnings[0]).not.toContain('deep');

    const fullTiers = evaluateModelTierPreflight('claude-sonnet-4-6', {
      fast: 'claude-haiku-4-5',
      balanced: 'agy-cli/claude-sonnet-5-5',
      deep: 'custom-proxy/my-reasoning-v2',
    });
    expect(fullTiers.startupWarnings).toEqual([]);

    const warnedMapped = evaluateModelTierPreflight('claude-sonnet-4-6', {
      fast: 'deepseek-chat',
      balanced: 'claude-sonnet-4-6',
      deep: 'openai/text-embedding-3-large',
    });
    expect(warnedMapped.startupWarnings).toHaveLength(2);
    expect(warnedMapped.startupWarnings[0]).toContain('fast');
    expect(warnedMapped.startupWarnings[0]).toContain('deepseek-chat');
    expect(warnedMapped.startupWarnings[0]).toContain('missing_vision');
    expect(warnedMapped.startupWarnings[1]).toContain('deep');
    expect(warnedMapped.startupWarnings[1]).toContain('openai/text-embedding-3-large');
    expect(warnedMapped.startupWarnings[1]).toContain('non_chat_model');
  });

  it('classifies conservative denylist with proxy-prefix normalization and non_chat_model isolation', () => {
    const nonChatIds = [
      'text-embedding-3-small',
      'openai/text-embedding-3-large',
      'whisper-1',
      'tts-1-hd',
      'gpt-4o-mini-tts',
      'dall-e-3',
      'omni-moderation-latest',
      'cohere/rerank-english-v3.0',
      'bge-reranker-v2-m3',
    ];
    for (const modelId of nonChatIds) {
      const report = evaluateModelTierPreflight(modelId, {});
      expect(report.defaultWarnings, modelId).toEqual(['non_chat_model']);
    }

    const noToolNoVisionIds = [
      'o1-mini',
      'o1-mini-2024-09-12',
      'OPENROUTER/OPENAI/O1-PREVIEW',
      'claude-2',
      'claude-2.1',
      'anthropic/claude-instant-1.2',
    ];
    for (const modelId of noToolNoVisionIds) {
      const report = evaluateModelTierPreflight(modelId, {});
      expect(report.defaultWarnings, modelId).toEqual([
        'missing_tool_use',
        'missing_vision',
      ]);
    }

    const noToolOnlyIds = [
      'gpt-3.5-turbo-instruct',
      'openai/gpt-3.5-turbo-instruct-0914',
    ];
    for (const modelId of noToolOnlyIds) {
      const report = evaluateModelTierPreflight(modelId, {});
      expect(report.defaultWarnings, modelId).toEqual(['missing_tool_use']);
    }

    const noVisionOnlyIds = [
      'deepseek-chat',
      'deepseek-reasoner',
      'openrouter/deepseek/deepseek-r1-0528',
      'o3-mini',
      'qwen-coder-plus',
      'qwen2.5-coder-32b-instruct',
      'mistral/codestral-latest',
    ];
    for (const modelId of noVisionOnlyIds) {
      const report = evaluateModelTierPreflight(modelId, {});
      expect(report.defaultWarnings, modelId).toEqual(['missing_vision']);
    }

    // Compatible, unknown, and denylisted-prefix-only proxy IDs emit zero capability warnings
    const compatibleIds = [
      'claude-sonnet-4-6',
      'claude-haiku-4-5',
      'claude-opus-4-6',
      'agy-cli/claude-sonnet-5-5',
      'whisper-proxy/claude-sonnet-4-6',
      'codestral-gateway/my-custom-chat-v1',
      'unknown-vendor/custom-alias',
      'o1',
      'o3',
    ];
    for (const modelId of compatibleIds) {
      const report = evaluateModelTierPreflight(modelId, {});
      expect(report.defaultWarnings, modelId).toEqual([]);
    }
  });

  it('classifies colon-tagged proxy and local model IDs consistently and leaves healthy colon-tagged models unwarned', () => {
    const colonNonChatIds = [
      'nomic-embed-text:latest',
      'text-embedding:latest',
      'whisper:large-v3',
      'tts:latest',
      'dall-e:latest',
      'moderation:latest',
      'rerank:v2',
    ];
    for (const modelId of colonNonChatIds) {
      const report = evaluateModelTierPreflight(modelId, {});
      expect(report.defaultWarnings, modelId).toEqual(['non_chat_model']);
    }

    const colonNoToolNoVisionIds = [
      'o1-mini:2024-09-12',
      'openrouter/openai/o1-preview:beta',
      'claude-2:latest',
      'claude-instant:latest',
    ];
    for (const modelId of colonNoToolNoVisionIds) {
      const report = evaluateModelTierPreflight(modelId, {});
      expect(report.defaultWarnings, modelId).toEqual([
        'missing_tool_use',
        'missing_vision',
      ]);
    }

    const colonNoToolOnlyIds = ['gpt-3.5-turbo-instruct:latest'];
    for (const modelId of colonNoToolOnlyIds) {
      const report = evaluateModelTierPreflight(modelId, {});
      expect(report.defaultWarnings, modelId).toEqual(['missing_tool_use']);
    }

    const colonNoVisionOnlyIds = [
      'openrouter/deepseek/deepseek-r1:free',
      'deepseek-chat:latest',
      'deepseek-reasoner:latest',
      'o3-mini:high',
      'qwen-coder:latest',
      'qwen2.5-coder:32b',
      'codestral:latest',
    ];
    for (const modelId of colonNoVisionOnlyIds) {
      const report = evaluateModelTierPreflight(modelId, {});
      expect(report.defaultWarnings, modelId).toEqual(['missing_vision']);
    }

    const colonCompatibleIds = [
      'openrouter/anthropic/claude-sonnet-4-6:beta',
      'llama3.3:70b',
      'custom-proxy/my-chat-model:free',
      'o1:high',
      'o3:latest',
    ];
    for (const modelId of colonCompatibleIds) {
      const report = evaluateModelTierPreflight(modelId, {});
      expect(report.defaultWarnings, modelId).toEqual([]);
    }
  });

  it('writes startup warnings line-by-line to a stream and stays silent when empty', () => {
    const write = vi.fn();
    writeModelTierStartupWarnings([], { write });
    expect(write).not.toHaveBeenCalled();

    writeModelTierStartupWarnings(['warning one', 'warning two'], { write });
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenNthCalledWith(1, 'warning one\n');
    expect(write).toHaveBeenNthCalledWith(2, 'warning two\n');
  });

  it('formats MCP selection warnings with and without preflight while preserving not configured phrasing', () => {
    expect(formatModelTierSelectionWarning(null, {})).toBe('');
    expect(formatModelTierSelectionWarning(undefined, {})).toBe('');

    // Legacy direct-dispatcher path (preflight omitted)
    const legacyTiers: ModelTierMap = {
      fast: 'claude-haiku-fast',
      balanced: 'deepseek-chat',
      deep: 'text-embedding-3-small',
    };
    expect(formatModelTierSelectionWarning('fast', legacyTiers)).toBe('');
    const legacyVision = formatModelTierSelectionWarning('balanced', legacyTiers);
    expect(legacyVision).toContain('missing_vision');
    expect(legacyVision).not.toContain('not configured');
    expect(legacyVision).not.toContain('deepseek-chat');

    const legacyNonChat = formatModelTierSelectionWarning('deep', legacyTiers);
    expect(legacyNonChat).toContain('non_chat_model');

    const legacyUnmapped = formatModelTierSelectionWarning('deep', {
      fast: 'claude-haiku-fast',
    });
    expect(legacyUnmapped).toContain('not configured');

    // Preflight-backed path: unmapped tier inherits defaultWarnings; mapped tier reports its own
    const preflightWithWarnedDefault = evaluateModelTierPreflight(
      'deepseek-reasoner',
      {
        fast: 'claude-haiku-4-5',
        deep: 'o1-mini',
      },
    );
    expect(
      formatModelTierSelectionWarning(
        'fast',
        preflightWithWarnedDefault.tiers,
        preflightWithWarnedDefault,
      ),
    ).toBe('');

    const unmappedWithWarnedDefault = formatModelTierSelectionWarning(
      'balanced',
      preflightWithWarnedDefault.tiers,
      preflightWithWarnedDefault,
    );
    expect(unmappedWithWarnedDefault).toContain('not configured');
    expect(unmappedWithWarnedDefault).toContain('missing_vision');
    expect(unmappedWithWarnedDefault).not.toContain('deepseek-reasoner');

    const mappedWithWarnings = formatModelTierSelectionWarning(
      'deep',
      preflightWithWarnedDefault.tiers,
      preflightWithWarnedDefault,
    );
    expect(mappedWithWarnings).not.toContain('not configured');
    expect(mappedWithWarnings).toContain('missing_tool_use');
    expect(mappedWithWarnings).toContain('missing_vision');
    expect(mappedWithWarnings).not.toContain('o1-mini');

    // Preflight-backed unmapped tier with compatible default
    const preflightHealthyDefault = evaluateModelTierPreflight(
      'claude-sonnet-4-6',
      {},
    );
    const unmappedHealthy = formatModelTierSelectionWarning(
      'fast',
      preflightHealthyDefault.tiers,
      preflightHealthyDefault,
    );
    expect(unmappedHealthy).toContain('not configured');
    expect(unmappedHealthy).not.toContain('missing_vision');
    expect(unmappedHealthy).not.toContain('missing_tool_use');
  });
});
