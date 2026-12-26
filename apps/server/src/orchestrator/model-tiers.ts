import type {
  ModelTier,
  ModelTierStatuses,
  ModelTierWarningCode,
} from '@bots/protocol';

export type ModelTierMap = Partial<Record<ModelTier, string>>;

export interface ModelTierEnvFields {
  readonly BOTS_LLM_TIER_FAST?: string;
  readonly BOTS_LLM_TIER_BALANCED?: string;
  readonly BOTS_LLM_TIER_DEEP?: string;
}

export interface ModelTierPreflightEnvFields extends ModelTierEnvFields {
  readonly BOTS_LLM_MODEL: string;
}

export interface ModelTierPreflight {
  readonly defaultModel: string;
  readonly tiers: ModelTierMap;
  readonly defaultWarnings: readonly ModelTierWarningCode[];
  readonly tierWarnings: Readonly<
    Record<ModelTier, readonly ModelTierWarningCode[]>
  >;
  readonly clientStatus: ModelTierStatuses;
  readonly startupWarnings: readonly string[];
}

export interface StartupWarningStream {
  write(chunk: string): unknown;
}

const MODEL_TIERS: readonly ModelTier[] = ['fast', 'balanced', 'deep'];

const NON_CHAT_MODEL_PATTERNS: readonly RegExp[] = [
  /(?:^|[-_.])embed(?:dings?)?(?:$|[-_.:0-9])/,
  /(?:^|[-_.])whisper(?:$|[-_.:0-9])/,
  /(?:^|[-_.])tts(?:$|[-_.:0-9])/,
  /(?:^|[-_.])dall-e(?:$|[-_.:0-9])/,
  /(?:^|[-_.])moderation(?:$|[-_.:0-9])/,
  /(?:^|[-_.])rerank(?:er)?(?:$|[-_.:0-9])/,
];

const MISSING_TOOL_USE_PATTERNS: readonly RegExp[] = [
  /^o1-mini(?:$|[._:-])/,
  /^o1-preview(?:$|[._:-])/,
  /^claude-2(?:$|[._:-])/,
  /^claude-instant(?:$|[._:-])/,
  /^gpt-3\.5-turbo-instruct(?:$|[._:-])/,
];

const MISSING_VISION_PATTERNS: readonly RegExp[] = [
  /^deepseek-chat(?:$|[._:-])/,
  /^deepseek-reasoner(?:$|[._:-])/,
  /^deepseek-r1(?:$|[._:-])/,
  /^o1-mini(?:$|[._:-])/,
  /^o1-preview(?:$|[._:-])/,
  /^o3-mini(?:$|[._:-])/,
  /^claude-2(?:$|[._:-])/,
  /^claude-instant(?:$|[._:-])/,
  /^qwen-coder(?:$|[._:-])/,
  /^qwen2\.5-coder(?:$|[._:-])/,
  /^codestral(?:$|[._:-])/,
];

const CAPABILITY_WARNING_DESCRIPTIONS: Readonly<
  Record<Exclude<ModelTierWarningCode, 'unmapped_tier'>, string>
> = {
  non_chat_model: 'is not a chat model (non_chat_model)',
  missing_tool_use:
    'may lack tool use required by Bots MCP tools (missing_tool_use)',
  missing_vision:
    'may lack image vision required for image attachments (missing_vision)',
};

function normalizeModelId(modelId: string): string {
  const lower = modelId.trim().toLowerCase();
  const lastSlash = lower.lastIndexOf('/');
  return lastSlash >= 0 ? lower.slice(lastSlash + 1) : lower;
}

function classifyModelCapabilities(
  modelId: string,
): readonly ModelTierWarningCode[] {
  const normalized = normalizeModelId(modelId);
  if (!normalized) return [];

  if (NON_CHAT_MODEL_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return ['non_chat_model'];
  }

  const warnings: ModelTierWarningCode[] = [];
  if (MISSING_TOOL_USE_PATTERNS.some((pattern) => pattern.test(normalized))) {
    warnings.push('missing_tool_use');
  }
  if (MISSING_VISION_PATTERNS.some((pattern) => pattern.test(normalized))) {
    warnings.push('missing_vision');
  }
  return warnings;
}

function formatCapabilityIssues(
  warnings: readonly ModelTierWarningCode[],
): string {
  const parts: string[] = [];
  for (const code of warnings) {
    if (code !== 'unmapped_tier') {
      parts.push(CAPABILITY_WARNING_DESCRIPTIONS[code]);
    }
  }
  return parts.join(' and ');
}

export function resolveEffectiveModel(
  defaultModel: string,
  tiers: ModelTierMap,
  botTier: ModelTier | null | undefined,
  routineTier: ModelTier | null | undefined,
  turnModelTier?: ModelTier | null,
): string {
  if (turnModelTier === null) {
    return defaultModel;
  }
  const selectedTier = turnModelTier ?? routineTier ?? botTier;
  return (selectedTier ? tiers[selectedTier] : undefined) ?? defaultModel;
}

export function extractModelTiersFromEnv(
  env: ModelTierEnvFields,
): ModelTierMap {
  return {
    ...(env.BOTS_LLM_TIER_FAST ? { fast: env.BOTS_LLM_TIER_FAST } : {}),
    ...(env.BOTS_LLM_TIER_BALANCED
      ? { balanced: env.BOTS_LLM_TIER_BALANCED }
      : {}),
    ...(env.BOTS_LLM_TIER_DEEP ? { deep: env.BOTS_LLM_TIER_DEEP } : {}),
  };
}

export function evaluateModelTierPreflight(
  defaultModel: string,
  tiers: ModelTierMap,
): ModelTierPreflight {
  const normalizedTiers: ModelTierMap = {};
  const defaultWarnings = classifyModelCapabilities(defaultModel);
  const startupWarnings: string[] = [];

  if (defaultWarnings.length > 0) {
    startupWarnings.push(
      `[bots] Model tier preflight warning: default model "${defaultModel}" ${formatCapabilityIssues(defaultWarnings)}.`,
    );
  }

  const configuredTiers: ModelTier[] = [];
  const unmappedTiers: ModelTier[] = [];
  const tierWarnings: Record<ModelTier, readonly ModelTierWarningCode[]> = {
    fast: ['unmapped_tier'],
    balanced: ['unmapped_tier'],
    deep: ['unmapped_tier'],
  };

  for (const tier of MODEL_TIERS) {
    const mappedModel = tiers[tier]?.trim();
    if (mappedModel) {
      normalizedTiers[tier] = mappedModel;
      configuredTiers.push(tier);
      const warnings = classifyModelCapabilities(mappedModel);
      tierWarnings[tier] = warnings;
      if (warnings.length > 0) {
        startupWarnings.push(
          `[bots] Model tier preflight warning: tier "${tier}" model "${mappedModel}" ${formatCapabilityIssues(warnings)}.`,
        );
      }
    } else {
      unmappedTiers.push(tier);
    }
  }

  if (configuredTiers.length > 0 && unmappedTiers.length > 0) {
    startupWarnings.push(
      `[bots] Model tier preflight warning: unmapped tier(s) ${unmappedTiers.join(', ')} will fall back to default model "${defaultModel}".`,
    );
  }

  const clientStatus: ModelTierStatuses = {
    default: {
      configured: true,
      warnings: [...defaultWarnings],
    },
    fast: {
      configured: Boolean(normalizedTiers.fast),
      warnings: [...tierWarnings.fast],
    },
    balanced: {
      configured: Boolean(normalizedTiers.balanced),
      warnings: [...tierWarnings.balanced],
    },
    deep: {
      configured: Boolean(normalizedTiers.deep),
      warnings: [...tierWarnings.deep],
    },
  };

  return {
    defaultModel,
    tiers: normalizedTiers,
    defaultWarnings,
    tierWarnings,
    clientStatus,
    startupWarnings,
  };
}

export function evaluateModelTierPreflightFromEnv(
  env: ModelTierPreflightEnvFields,
): ModelTierPreflight {
  return evaluateModelTierPreflight(
    env.BOTS_LLM_MODEL,
    extractModelTiersFromEnv(env),
  );
}

export function writeModelTierStartupWarnings(
  warnings: readonly string[],
  stream: StartupWarningStream = process.stderr,
): void {
  for (const warning of warnings) {
    stream.write(`${warning}\n`);
  }
}

export function formatModelTierSelectionWarning(
  tier: ModelTier | null | undefined,
  modelTiers: ModelTierMap | undefined,
  preflight?: ModelTierPreflight,
): string {
  if (!tier) return '';

  const mappedModel = preflight ? preflight.tiers[tier] : modelTiers?.[tier];
  if (!mappedModel) {
    const fallbackWarnings = preflight?.defaultWarnings ?? [];
    if (fallbackWarnings.length > 0) {
      return ` Note: modelTier "${tier}" is not configured on this server; turns will fall back to the default model, which ${formatCapabilityIssues(fallbackWarnings)}.`;
    }
    return ` Note: modelTier "${tier}" is not configured on this server; turns will fall back to the default model.`;
  }

  const capabilityWarnings = preflight
    ? preflight.tierWarnings[tier].filter((code) => code !== 'unmapped_tier')
    : classifyModelCapabilities(mappedModel);
  if (capabilityWarnings.length === 0) return '';

  return ` Note: modelTier "${tier}" is mapped to a model that ${formatCapabilityIssues(capabilityWarnings)}.`;
}
