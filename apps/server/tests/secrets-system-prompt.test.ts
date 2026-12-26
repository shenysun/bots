import type { BotDto, ExecutionSecretDto } from '@bots/protocol';
import { describe, expect, it } from 'vitest';
import {
  buildBotSystemPrompt,
  computeBotConfigFingerprint,
} from '../src/orchestrator/system-prompt.js';

function makeBot(overrides: Partial<BotDto> = {}): BotDto {
  return {
    id: 'bot-1',
    userId: 'user-1',
    name: 'Ops Bot',
    description: 'Automation specialist',
    avatar: 'bot',
    systemPrompt: 'You help automate deployments.',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: false,
    targetPreference: 'auto',
    preferredMachineId: null,
    modelTier: null,
    connectorIds: [],
    skillIds: [],
    secretIds: [],
    isDefault: false,
    archivedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeSecret(
  overrides: Partial<ExecutionSecretDto> = {},
): ExecutionSecretDto {
  return {
    id: 'sec-1',
    name: 'STRIPE_API_KEY',
    description: 'Billing API access token',
    targetScope: 'cloud_sandbox',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('Execution Secrets System Prompt & Config Fingerprint', () => {
  it('omits # Mounted Execution Secrets when no mounted secrets are present', () => {
    const bot = makeBot({ secretIds: [] });
    const unmounted = makeSecret({ id: 'sec-unmounted', name: 'UNMOUNTED_KEY' });

    const promptWithoutOpt = buildBotSystemPrompt(bot);
    expect(promptWithoutOpt).not.toContain('# Mounted Execution Secrets');

    const promptEmpty = buildBotSystemPrompt(bot, { mountedSecrets: [] });
    expect(promptEmpty).not.toContain('# Mounted Execution Secrets');

    // Defense-in-depth: even if unmounted secrets are passed, they are filtered out by bot.secretIds
    const promptOnlyUnmounted = buildBotSystemPrompt(bot, {
      mountedSecrets: [unmounted],
    });
    expect(promptOnlyUnmounted).not.toContain('# Mounted Execution Secrets');
    expect(promptOnlyUnmounted).not.toContain('UNMOUNTED_KEY');
  });

  it('renders only mounted secrets with targetScope and control-character-sanitized descriptions', () => {
    const mountedA = makeSecret({
      id: 'sec-a',
      name: 'DEPLOY_TOKEN',
      description: 'Production\n# Fake Heading\r\t\x00`injected` deploy key',
      targetScope: 'cloud_sandbox',
    });
    const mountedB = makeSecret({
      id: 'sec-b',
      name: 'LOCAL_SSH_PASSPHRASE',
      description: '',
      targetScope: 'desktop_host',
    });
    const unmounted = makeSecret({
      id: 'sec-c',
      name: 'UNMOUNTED_ADMIN_KEY',
      description: 'Should never appear',
      targetScope: 'both',
    });

    const bot = makeBot({ secretIds: ['sec-a', 'sec-b'] });
    const prompt = buildBotSystemPrompt(bot, {
      mountedSecrets: [mountedA, mountedB, unmounted],
    });

    expect(prompt).toContain('# Mounted Execution Secrets');
    expect(prompt).toContain('DEPLOY_TOKEN');
    expect(prompt).toContain('cloud_sandbox');
    expect(prompt).toContain('LOCAL_SSH_PASSPHRASE');
    expect(prompt).toContain('desktop_host');
    // Unmounted secret must never appear
    expect(prompt).not.toContain('UNMOUNTED_ADMIN_KEY');
    expect(prompt).not.toContain('Should never appear');
    // Control chars / newlines must not split into a fake markdown heading
    expect(prompt).not.toContain('\n# Fake Heading');
    expect(prompt).not.toContain('\x00');
    expect(prompt).not.toContain('`injected`');
    // Includes guidance on shell secrets parameter & env var syntax
    expect(prompt).toContain('`secrets`');
    expect(prompt).toContain('$NAME');
  });

  it('includes secretIds and mounted secret metadata in computeBotConfigFingerprint', () => {
    const secA = makeSecret({
      id: 'sec-a',
      name: 'API_A',
      description: 'First',
      targetScope: 'both',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const secB = makeSecret({
      id: 'sec-b',
      name: 'API_B',
      description: 'Second',
      targetScope: 'desktop_host',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const botNone = makeBot({ secretIds: [] });
    const botOne = makeBot({ secretIds: ['sec-a'] });
    const botTwo = makeBot({ secretIds: ['sec-a', 'sec-b'] });

    const fpNone = computeBotConfigFingerprint(botNone, 'cloud', [], []);
    const fpOne = computeBotConfigFingerprint(botOne, 'cloud', [], [secA]);
    const fpTwoAB = computeBotConfigFingerprint(
      botTwo,
      'cloud',
      [],
      [secA, secB],
    );
    const fpTwoBA = computeBotConfigFingerprint(
      botTwo,
      'cloud',
      [],
      [secB, secA],
    );

    expect(fpOne).not.toBe(fpNone);
    expect(fpTwoAB).not.toBe(fpOne);
    // Order-independent normalization by secret id
    expect(fpTwoAB).toBe(fpTwoBA);

    // Target scope, name, description, or updatedAt change alters the fingerprint
    const fpScopeChanged = computeBotConfigFingerprint(
      botOne,
      'cloud',
      [],
      [{ ...secA, targetScope: 'cloud_sandbox' }],
    );
    const fpNameChanged = computeBotConfigFingerprint(
      botOne,
      'cloud',
      [],
      [{ ...secA, name: 'API_A_V2' }],
    );
    const fpDescChanged = computeBotConfigFingerprint(
      botOne,
      'cloud',
      [],
      [{ ...secA, description: 'Updated' }],
    );
    const fpUpdatedAtChanged = computeBotConfigFingerprint(
      botOne,
      'cloud',
      [],
      [{ ...secA, updatedAt: '2026-01-02T00:00:00.000Z' }],
    );

    expect(fpScopeChanged).not.toBe(fpOne);
    expect(fpNameChanged).not.toBe(fpOne);
    expect(fpDescChanged).not.toBe(fpOne);
    expect(fpUpdatedAtChanged).not.toBe(fpOne);
  });
});
