import type { BotDto, TargetPreference, ThreadDto } from '@bots/protocol';

export const DEFAULT_PRIME_BOT_CONFIG = {
  name: 'Prime',
  description:
    'Your personal main Bot. Ask me anything or tell me how to evolve.',
  avatar: 'sparkles',
  systemPrompt:
    'You are Prime, the user’s default personal Bot. Be concise, helpful, and collaborative.',
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: true,
  targetPreference: 'auto' as TargetPreference,
} as const;

export const DEFAULT_BOT_CAPABILITIES = {
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: true,
  targetPreference: 'auto' as TargetPreference,
} as const;

export interface BotUpdatePatch {
  name?: string;
  description?: string;
  avatar?: string;
  systemPrompt?: string;
  memoryNotes?: string;
  executionEnabled?: boolean;
  webSearchEnabled?: boolean;
  targetPreference?: TargetPreference;
}

export interface CreateDerivedBotInput {
  userId: string;
  name: string;
  description?: string;
  avatar?: string;
  systemPrompt: string;
  memoryNotes?: string;
  executionEnabled?: boolean;
  webSearchEnabled?: boolean;
  targetPreference?: TargetPreference;
  initialThreadTitle?: string;
}

export interface CreateDerivedBotResult {
  bot: BotDto;
  initialThread: ThreadDto;
}

export function buildResetBotValues(isDefault: boolean): {
  name?: string;
  description?: string;
  avatar?: string;
  systemPrompt: string;
  memoryNotes: string;
  executionEnabled: boolean;
  webSearchEnabled: boolean;
  targetPreference: TargetPreference;
} {
  if (isDefault) {
    return { ...DEFAULT_PRIME_BOT_CONFIG };
  }
  return {
    systemPrompt: 'You are a helpful personal Bot. Be concise and collaborative.',
    ...DEFAULT_BOT_CAPABILITIES,
  };
}
