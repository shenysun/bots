import {
  PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS,
  PORTABILITY_MAX_BUNDLE_BYTES,
  type BotDto,
  type ExecutionSecretDto,
  type GroupDto,
  type McpConnectorDto,
  type SkillDto,
} from '@bots/protocol';
import { describe, expect, it } from 'vitest';
import type { RoutineRecord } from '../src/repositories/routine-types.js';
import type { PortabilityWorkspaceSnapshot } from '../src/portability/types.js';
import {
  PortabilityArchivedBotError,
  PortabilitySourceBotNotFoundError,
  buildPortableBundle,
} from '../src/portability/bundle-builder.js';
import {
  PortabilitySecretBlockedError,
  assertPortableBundleSafe,
  hasBlockingPortabilityFindings,
  scanPortableBundle,
} from '../src/portability/bundle-safety.js';

function makeSnapshot(
  overrides: Partial<PortabilityWorkspaceSnapshot> = {},
): PortabilityWorkspaceSnapshot {
  const botDefault: BotDto = {
    id: 'bot-uuid-default-999',
    userId: 'user-uuid-111',
    name: 'Bots',
    description: 'Default assistant',
    avatar: 'bot',
    systemPrompt: 'You are helpful.',
    memoryNotes: 'SUPER_PRIVATE_MEMORY_NOTES_DO_NOT_EXPORT',
    executionEnabled: true,
    webSearchEnabled: true,
    targetPreference: 'prefer_desktop',
    preferredMachineId: 'machine-uuid-secret-host',
    modelTier: 'balanced',
    maxSteps: 50,
    maxSpendUsd: 3.5,
    connectorIds: ['conn-public', 'conn-private'],
    skillIds: ['skill-1'],
    secretIds: ['secret-1'],
    isDefault: true,
    archivedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };

  const archivedBot: BotDto = {
    ...botDefault,
    id: 'bot-uuid-archived-222',
    name: 'Old Bot',
    isDefault: false,
    archivedAt: '2026-01-05T00:00:00.000Z',
    connectorIds: [],
    skillIds: [],
    secretIds: [],
  };

  const skill: SkillDto = {
    id: 'skill-1',
    name: 'Deploy Check',
    slug: 'deploy-check',
    description: 'Checks deploy health',
    content: '# Deploy Check\nRun smoke tests.',
    mountedBotIds: ['bot-uuid-default-999'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };

  const group: GroupDto = {
    id: 'group-uuid-1',
    userId: 'user-uuid-111',
    name: 'Core Team',
    description: 'Team chat',
    memberBotIds: ['bot-uuid-default-999', 'bot-uuid-archived-222'],
    archivedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };

  const routine: RoutineRecord = {
    id: 'routine-uuid-1',
    userId: 'user-uuid-111',
    name: 'Deploy Webhook',
    prompt: 'Summarize deploy payload.',
    target: { type: 'bot', id: 'bot-uuid-default-999' },
    modelTier: 'fast',
    maxSteps: 10,
    maxSpendUsd: 0.5,
    trigger: {
      kind: 'webhook',
      tokenPrefix: 'rtk_secretpre',
      webhookUrl: 'https://bots.example.com/api/webhooks/routines/routine-uuid-1',
    },
    webhookTokenHash: 'deadbeefcafebabe00112233445566778899aabbccddeeff0011223344556677',
    enabled: true,
    nextRunAt: '2026-02-01T00:00:00.000Z',
    lastRunAt: '2026-01-10T00:00:00.000Z',
    lastRunStatus: 'succeeded',
    lastError: 'INTERNAL_RUNTIME_ERROR_TEXT',
    consecutiveFailures: 2,
    deletedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };

  const publicConnector: McpConnectorDto = {
    id: 'conn-public',
    userId: 'user-uuid-111',
    name: 'GitHub',
    slug: 'github',
    transport: 'http',
    url: 'https://user:superpass@api.github.com/mcp?secret=123#frag',
    authType: 'headers',
    oauthStatus: 'connected',
    oauthExpiresAt: '2026-06-01T00:00:00.000Z',
    headerKeys: ['X-Super-Secret-Header'],
    approvalMode: 'write_only',
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };

  const privateConnector: McpConnectorDto = {
    id: 'conn-private',
    userId: 'user-uuid-111',
    name: 'Internal DB',
    slug: 'internal-db',
    transport: 'sse',
    url: 'http://192.168.1.42:9000/sse',
    authType: 'headers',
    oauthStatus: 'none',
    headerKeys: ['Authorization'],
    approvalMode: 'always_ask',
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };

  const secret: ExecutionSecretDto = {
    id: 'secret-1',
    name: 'DEPLOY_KEY',
    description: 'Used by deployment scripts',
    targetScope: 'cloud_sandbox',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };

  return {
    bots: [botDefault, archivedBot],
    skills: [skill],
    groups: [group],
    routines: [routine],
    connectors: [publicConnector, privateConnector],
    secrets: [secret],
    ...overrides,
  };
}

describe('Portable bundle export allowlist and secret safety scanner', () => {
  it('strips all private, credential, UUID, timestamp, and runtime fields and warns on private connector URLs', () => {
    const result = buildPortableBundle(makeSnapshot(), { scope: 'workspace' });

    expect(result.preview.blocked).toBe(false);
    expect(result.preview.omitted.archivedBots).toBe(1);
    expect(result.preview.omitted.archivedGroupMembers).toBe(1);

    // Ensure ZERO leaked private/runtime values in YAML output
    const forbiddenSubstrings = [
      'bot-uuid-default-999',
      'bot-uuid-archived-222',
      'user-uuid-111',
      'SUPER_PRIVATE_MEMORY_NOTES_DO_NOT_EXPORT',
      'machine-uuid-secret-host',
      'superpass',
      'secret=123',
      '#frag',
      '192.168.1.42',
      'X-Super-Secret-Header',
      'rtk_secretpre',
      'deadbeefcafebabe',
      'INTERNAL_RUNTIME_ERROR_TEXT',
      '2026-01-01T00:00:00.000Z',
      'memoryNotes',
      'preferredMachineId',
      'headerKeys',
      'oauthStatus',
      'webhookTokenHash',
      'consecutiveFailures',
    ];
    for (const needle of forbiddenSubstrings) {
      expect(result.yamlText).not.toContain(needle);
    }

    // Public connector URL sanitized to origin + pathname
    const github = result.bundle.connectors.find((c) => c.slug === 'github');
    expect(github?.url).toBe('https://api.github.com/mcp');

    // Private connector URL blanked with non-blocking warning
    const internal = result.bundle.connectors.find(
      (c) => c.slug === 'internal-db',
    );
    expect(internal?.url).toBe('');
    expect(
      result.preview.warnings.some(
        (w) =>
          w.code === 'private_connector_url_blanked' &&
          w.entityKey === 'internal-db',
      ),
    ).toBe(true);
  });

  it('rejects single-bot export on archived or missing bots', () => {
    const snapshot = makeSnapshot();

    expect(() =>
      buildPortableBundle(snapshot, {
        scope: 'bot',
        botId: 'bot-uuid-archived-222',
      }),
    ).toThrow(PortabilityArchivedBotError);

    expect(() =>
      buildPortableBundle(snapshot, {
        scope: 'bot',
        botId: 'bot-does-not-exist',
      }),
    ).toThrow(PortabilitySourceBotNotFoundError);
  });

  it('fails closed on blocking credentials across Bot, Skill, Group, and Routine with zero raw secret echo', () => {
    const rawApiKey = ['sk-ant', 'api03-SECRETVALUE1234567890ABCDEF'].join('-');
    const rawToken = ['ghp', '1234567890abcdefghij1234567890ab'].join('_');
    const rawPassword = ['db_password', 'UltraSecretPass987654!'].join('=');
    const rawBearer = [
      'Bearer',
      'eyJhbGciOiJIUzI1NiJ9.SuperSecretPayloadToken123456',
    ].join(' ');

    const snapshot = makeSnapshot({
      bots: [
        {
          ...makeSnapshot().bots[0]!,
          systemPrompt: `Use key ${rawApiKey}`,
        },
      ],
      skills: [
        {
          ...makeSnapshot().skills[0]!,
          content: `Clone with ${rawToken}`,
        },
      ],
      groups: [
        {
          ...makeSnapshot().groups[0]!,
          description: `Config: ${rawPassword}`,
          memberBotIds: ['bot-uuid-default-999'],
        },
      ],
      routines: [
        {
          ...makeSnapshot().routines[0]!,
          prompt: `Send header ${rawBearer}`,
        },
      ],
    });

    const result = buildPortableBundle(snapshot, { scope: 'workspace' });
    expect(result.preview.blocked).toBe(true);

    const findings = scanPortableBundle(result.bundle);
    expect(hasBlockingPortabilityFindings(findings)).toBe(true);
    expect(findings.filter((f) => f.severity === 'block').length).toBeGreaterThanOrEqual(4);

    // Check entity types are all covered
    const types = new Set(findings.map((f) => f.entityType));
    expect(types.has('bot')).toBe(true);
    expect(types.has('skill')).toBe(true);
    expect(types.has('group')).toBe(true);
    expect(types.has('routine')).toBe(true);

    // assertPortableBundleSafe throws PortabilitySecretBlockedError with zero raw secret echo
    let caught: unknown;
    try {
      assertPortableBundleSafe(result.bundle);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PortabilitySecretBlockedError);

    const serializedError = JSON.stringify({
      message: (caught as PortabilitySecretBlockedError).message,
      findings: (caught as PortabilitySecretBlockedError).findings,
      preview: result.preview,
    });
    for (const rawSecret of [
      rawApiKey,
      rawToken,
      'UltraSecretPass987654!',
      'SuperSecretPayloadToken123456',
    ]) {
      expect(serializedError).not.toContain(rawSecret);
    }
  });

  it('emits non-blocking warnings for soft PII without blocking export or throwing', () => {
    const snapshot = makeSnapshot({
      bots: [
        {
          ...makeSnapshot().bots[0]!,
          systemPrompt: 'Contact owner at alice@example.com or http://127.0.0.1:8080/health',
        },
      ],
      groups: [],
      routines: [],
    });

    const result = buildPortableBundle(snapshot, { scope: 'workspace' });
    expect(result.preview.blocked).toBe(false);
    expect(
      result.preview.safetyFindings.some(
        (f) => f.severity === 'warn' && f.kind === 'email',
      ),
    ).toBe(true);
    expect(
      result.preview.safetyFindings.some(
        (f) => f.severity === 'warn' && f.kind === 'private_url',
      ),
    ).toBe(true);
    expect(() => assertPortableBundleSafe(result.bundle)).not.toThrow();
  });

  it('blocks export preview on oversized legacy Bot.systemPrompt and oversized > 6 MiB workspace with single-Bot guidance', () => {
    const oversizedPromptSnapshot = makeSnapshot({
      bots: [
        {
          ...makeSnapshot().bots[0]!,
          systemPrompt: 'a'.repeat(PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS + 5),
        },
      ],
      groups: [],
      routines: [],
    });
    const promptResult = buildPortableBundle(oversizedPromptSnapshot, {
      scope: 'workspace',
    });
    expect(promptResult.preview.blocked).toBe(true);
    expect(
      promptResult.preview.limitErrors.some(
        (e) =>
          e.code === 'bot_system_prompt_too_long' &&
          e.actual === PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS + 5 &&
          e.limit === PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS,
      ),
    ).toBe(true);

    // Build a workspace exceeding 6 MiB with 450 bots x 15,000-char prompts (~6.75 MiB)
    const manyLargeBots: BotDto[] = Array.from({ length: 450 }, (_, i) => ({
      ...makeSnapshot().bots[0]!,
      id: `bot-${i}`,
      name: `Worker ${i}`,
      isDefault: i === 0,
      systemPrompt: 'p'.repeat(15_000),
      connectorIds: [],
      skillIds: [],
      secretIds: [],
    }));
    const oversizedWorkspaceResult = buildPortableBundle(
      makeSnapshot({
        bots: manyLargeBots,
        skills: [],
        groups: [],
        routines: [],
        connectors: [],
        secrets: [],
      }),
      { scope: 'workspace' },
    );
    expect(oversizedWorkspaceResult.preview.blocked).toBe(true);
    expect(oversizedWorkspaceResult.preview.byteSize).toBeGreaterThan(
      PORTABILITY_MAX_BUNDLE_BYTES,
    );
    const sizeErr = oversizedWorkspaceResult.preview.limitErrors.find(
      (e) => e.code === 'bundle_too_large',
    );
    expect(sizeErr).toBeDefined();
    expect(sizeErr?.actual).toBe(oversizedWorkspaceResult.preview.byteSize);
    expect(sizeErr?.limit).toBe(PORTABILITY_MAX_BUNDLE_BYTES);
    expect(sizeErr?.guidance).toBeTruthy();
  }, 20_000);
});
