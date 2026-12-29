import { describe, expect, it } from 'vitest';
import {
  ExportPreviewResultSchema,
  ImportApplyResultSchema,
  ImportModeSchema,
  ImportPreviewResultSchema,
  MAX_SKILLS_PER_BOT,
  MAX_SKILLS_PER_USER,
  PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS,
  PORTABILITY_MAX_BUNDLE_BYTES,
  PORTABILITY_ROUTES,
  PORTABILITY_SCHEMA_VERSION,
  PortabilityExportQuerySchema,
  PortabilityImportRequestSchema,
  PortabilityLimitErrorSchema,
  PortabilitySafetyFindingSchema,
  PortableBundleV1Schema,
  SKILL_CONTENT_MAX_BYTES,
  type PortableBundleV1,
} from '../src/index.js';

function makeValidBundle(
  overrides: Partial<PortableBundleV1> = {},
): PortableBundleV1 {
  return {
    schemaVersion: PORTABILITY_SCHEMA_VERSION,
    scope: 'workspace',
    bots: [
      {
        key: 'default',
        name: 'Bots',
        description: 'Default workspace assistant',
        avatar: 'bot',
        systemPrompt: 'You are a helpful assistant.',
        isDefault: true,
        executionEnabled: true,
        webSearchEnabled: true,
        targetPreference: 'auto',
        modelTier: 'balanced',
        maxSteps: 40,
        maxSpendUsd: 2.5,
        skillSlugs: ['release-notes'],
        connectorSlugs: ['github'],
        secretNames: ['DEPLOY_TOKEN'],
      },
      {
        key: 'reviewer',
        name: 'Code Reviewer',
        description: 'Reviews pull requests',
        avatar: 'search',
        systemPrompt: 'Review diffs carefully.',
        isDefault: false,
        executionEnabled: false,
        webSearchEnabled: false,
        targetPreference: 'cloud_only',
        modelTier: null,
        maxSteps: null,
        maxSpendUsd: null,
        skillSlugs: [],
        connectorSlugs: [],
        secretNames: [],
      },
    ],
    skills: [
      {
        slug: 'release-notes',
        name: 'Release Notes',
        description: 'Draft release notes',
        content: '# Release Notes\nSummarize merged PRs.',
      },
    ],
    groups: [
      {
        key: 'engineering',
        name: 'Engineering',
        description: 'Core engineering team',
        memberBots: ['default', 'reviewer'],
      },
    ],
    routines: [
      {
        name: 'Weekly Digest',
        prompt: 'Summarize this week.',
        target: {
          type: 'group',
          key: 'engineering',
          mentionBotKeys: ['reviewer'],
        },
        trigger: {
          kind: 'schedule',
          scheduleKind: 'cron',
          cron: '0 9 * * 1',
          timezone: 'UTC',
        },
        modelTier: 'fast',
        maxSteps: 10,
        maxSpendUsd: 1,
      },
      {
        name: 'PR Webhook',
        prompt: 'Inspect incoming webhook payload.',
        target: {
          type: 'bot',
          key: 'reviewer',
        },
        trigger: {
          kind: 'webhook',
        },
      },
    ],
    connectors: [
      {
        slug: 'github',
        name: 'GitHub',
        transport: 'http',
        authType: 'oauth2',
        url: 'https://api.github.com/mcp',
        approvalMode: 'write_only',
      },
    ],
    secrets: [
      {
        name: 'DEPLOY_TOKEN',
        description: 'Deployment API token',
        targetScope: 'cloud_sandbox',
      },
    ],
    ...overrides,
  };
}

describe('Portability protocol constants and wire contracts', () => {
  it('exports pinned constants and route paths', () => {
    expect(PORTABILITY_SCHEMA_VERSION).toBe(1);
    expect(PORTABILITY_MAX_BUNDLE_BYTES).toBe(6 * 1024 * 1024);
    expect(PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS).toBe(16_000);
    expect(PORTABILITY_ROUTES).toEqual({
      exportPreview: '/api/portability/export/preview',
      exportDownload: '/api/portability/export',
      importPreview: '/api/portability/import/preview',
      importApply: '/api/portability/import/apply',
    });
  });

  it('validates PortabilityExportQuerySchema for workspace and bot scopes', () => {
    expect(
      PortabilityExportQuerySchema.safeParse({ scope: 'workspace' }).success,
    ).toBe(true);
    expect(
      PortabilityExportQuerySchema.safeParse({
        scope: 'bot',
        botId: 'bot-123',
      }).success,
    ).toBe(true);
    // Missing botId when scope is bot
    expect(
      PortabilityExportQuerySchema.safeParse({ scope: 'bot' }).success,
    ).toBe(false);
    // Unexpected botId when scope is workspace
    expect(
      PortabilityExportQuerySchema.safeParse({
        scope: 'workspace',
        botId: 'bot-123',
      }).success,
    ).toBe(false);
  });

  it('enforces exact PORTABILITY_MAX_BUNDLE_BYTES UTF-8 boundary on PortabilityImportRequestSchema', () => {
    expect(ImportModeSchema.safeParse('clone').success).toBe(true);
    expect(ImportModeSchema.safeParse('merge').success).toBe(true);
    expect(ImportModeSchema.safeParse('replace').success).toBe(false);

    const exactLimitAscii = 'a'.repeat(PORTABILITY_MAX_BUNDLE_BYTES);
    expect(
      PortabilityImportRequestSchema.safeParse({
        content: exactLimitAscii,
        mode: 'merge',
      }).success,
    ).toBe(true);

    const overByOneAscii = 'a'.repeat(PORTABILITY_MAX_BUNDLE_BYTES + 1);
    expect(
      PortabilityImportRequestSchema.safeParse({
        content: overByOneAscii,
        mode: 'merge',
      }).success,
    ).toBe(false);

    // Multi-byte UTF-8 boundary: 'é' is 2 bytes
    const exactLimitUtf8 = 'é'.repeat(PORTABILITY_MAX_BUNDLE_BYTES / 2);
    expect(
      PortabilityImportRequestSchema.safeParse({ content: exactLimitUtf8 })
        .success,
    ).toBe(true);

    const overByTwoUtf8 = exactLimitUtf8 + 'é';
    expect(
      PortabilityImportRequestSchema.safeParse({ content: overByTwoUtf8 })
        .success,
    ).toBe(false);

    expect(
      PortabilityImportRequestSchema.safeParse({ content: '' }).success,
    ).toBe(false);
  });

  it('round-trips a valid PortableBundleV1 and rejects malformed or cross-reference errors', () => {
    const valid = makeValidBundle();
    const parsed = PortableBundleV1Schema.safeParse(valid);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual(valid);
    }

    // Wrong schemaVersion
    expect(
      PortableBundleV1Schema.safeParse({
        ...valid,
        schemaVersion: 2,
      }).success,
    ).toBe(false);

    // Unknown/private field smuggling rejected by strict schema
    expect(
      PortableBundleV1Schema.safeParse({
        ...valid,
        bots: [
          {
            ...valid.bots[0]!,
            memoryNotes: 'private notes',
          },
        ],
      }).success,
    ).toBe(false);

    // Single-bot scope must contain exactly 1 bot and 0 groups
    expect(
      PortableBundleV1Schema.safeParse({
        ...valid,
        scope: 'bot',
      }).success,
    ).toBe(false);

    // Oversized Bot.systemPrompt (> 16,000 chars)
    expect(
      PortableBundleV1Schema.safeParse(
        makeValidBundle({
          bots: [
            {
              ...valid.bots[0]!,
              systemPrompt: 'x'.repeat(PORTABILITY_MAX_BOT_SYSTEM_PROMPT_CHARS + 1),
            },
          ],
          groups: [],
          routines: [],
        }),
      ).success,
    ).toBe(false);

    // Oversized skill content (> SKILL_CONTENT_MAX_BYTES)
    expect(
      PortableBundleV1Schema.safeParse(
        makeValidBundle({
          skills: [
            {
              slug: 'big',
              name: 'Big Skill',
              description: '',
              content: 'x'.repeat(SKILL_CONTENT_MAX_BYTES + 1),
            },
          ],
          bots: [{ ...valid.bots[0]!, skillSlugs: ['big'] }],
          groups: [],
          routines: [],
        }),
      ).success,
    ).toBe(false);

    // Exceeding MAX_SKILLS_PER_USER
    const tooManySkills = Array.from({ length: MAX_SKILLS_PER_USER + 1 }, (_, i) => ({
      slug: `skill-${i}`,
      name: `Skill ${i}`,
      description: '',
      content: 'body',
    }));
    expect(
      PortableBundleV1Schema.safeParse(
        makeValidBundle({
          skills: tooManySkills,
          bots: [{ ...valid.bots[0]!, skillSlugs: [] }],
          groups: [],
          routines: [],
        }),
      ).success,
    ).toBe(false);

    // Exceeding MAX_SKILLS_PER_BOT
    const twentyOneSkills = Array.from({ length: MAX_SKILLS_PER_BOT + 1 }, (_, i) => ({
      slug: `s-${i}`,
      name: `S ${i}`,
      description: '',
      content: 'body',
    }));
    expect(
      PortableBundleV1Schema.safeParse(
        makeValidBundle({
          skills: twentyOneSkills,
          bots: [
            {
              ...valid.bots[0]!,
              skillSlugs: twentyOneSkills.map((s) => s.slug),
            },
          ],
          groups: [],
          routines: [],
        }),
      ).success,
    ).toBe(false);

    // Dangling skill reference on bot
    expect(
      PortableBundleV1Schema.safeParse(
        makeValidBundle({
          bots: [{ ...valid.bots[0]!, skillSlugs: ['missing-skill'] }],
          groups: [],
          routines: [],
        }),
      ).success,
    ).toBe(false);

    // Dangling routine target
    expect(
      PortableBundleV1Schema.safeParse(
        makeValidBundle({
          routines: [
            {
              name: 'Orphan Routine',
              prompt: 'Do work',
              target: { type: 'bot', key: 'non-existent' },
              trigger: { kind: 'webhook' },
            },
          ],
        }),
      ).success,
    ).toBe(false);

    // Group with 0 members rejected
    expect(
      PortableBundleV1Schema.safeParse(
        makeValidBundle({
          groups: [
            {
              key: 'empty',
              name: 'Empty',
              description: '',
              memberBots: [],
            },
          ],
          routines: [],
        }),
      ).success,
    ).toBe(false);

    // Zero artificial per-user count cap for Bots (e.g. 120 bots allowed)
    const manyBots = Array.from({ length: 120 }, (_, i) => ({
      key: `bot-${i}`,
      name: `Bot ${i}`,
      description: '',
      avatar: 'bot',
      systemPrompt: 'Hello',
      isDefault: i === 0,
      executionEnabled: false,
      webSearchEnabled: false,
      targetPreference: 'auto' as const,
      skillSlugs: [],
      connectorSlugs: [],
      secretNames: [],
    }));
    expect(
      PortableBundleV1Schema.safeParse({
        schemaVersion: 1,
        scope: 'workspace',
        bots: manyBots,
        skills: [],
        groups: [],
        routines: [],
        connectors: [],
        secrets: [],
      }).success,
    ).toBe(true);
  });

  it('validates safety finding, limit error, export preview, import preview, and import apply schemas', () => {
    const safetyFinding = {
      kind: 'api_key',
      severity: 'block',
      entityType: 'bot',
      entityKey: 'default',
      entityName: 'Bots',
      field: 'systemPrompt',
      count: 1,
      hint: 'Provider API key or token',
    };
    expect(PortabilitySafetyFindingSchema.safeParse(safetyFinding).success).toBe(
      true,
    );

    const limitError = {
      code: 'bundle_too_large',
      message: 'Bundle exceeds 6 MiB limit',
      actual: PORTABILITY_MAX_BUNDLE_BYTES + 10,
      limit: PORTABILITY_MAX_BUNDLE_BYTES,
      unit: 'bytes',
      guidance: 'Export individual Bots instead of the full workspace.',
    };
    expect(PortabilityLimitErrorSchema.safeParse(limitError).success).toBe(true);

    const exportPreview = {
      schemaVersion: 1,
      scope: 'workspace',
      filename: 'bots-workspace.yaml',
      byteSize: 1024,
      maxBytes: PORTABILITY_MAX_BUNDLE_BYTES,
      blocked: false,
      counts: {
        bots: 2,
        skills: 1,
        groups: 1,
        routines: 2,
        connectors: 1,
        secrets: 1,
      },
      omitted: {
        archivedBots: 1,
        archivedGroups: 0,
        archivedGroupMembers: 1,
        emptyGroups: 0,
        emptyGroupRoutines: 0,
      },
      safetyFindings: [],
      limitErrors: [],
      warnings: [],
    };
    expect(ExportPreviewResultSchema.safeParse(exportPreview).success).toBe(
      true,
    );

    const importPreview = {
      schemaVersion: 1,
      scope: 'workspace',
      mode: 'merge',
      recommendedMode: 'merge',
      byteSize: 1024,
      blocked: false,
      counts: {
        botsCreated: 1,
        botsUpdated: 1,
        skillsCreated: 0,
        skillsUpdated: 1,
        groupsCreated: 0,
        groupsUpdated: 1,
        routinesCreated: 1,
        routinesUpdated: 1,
      },
      skills: [
        {
          action: 'update',
          sourceSlug: 'release-notes',
          targetSlug: 'release-notes',
          name: 'Release Notes',
          existingSkillId: 'skill-1',
          renamed: false,
        },
      ],
      bots: [
        {
          action: 'update',
          bundleKey: 'default',
          sourceName: 'Bots',
          targetName: 'Bots',
          existingBotId: 'bot-1',
          isDefault: true,
          renamed: false,
          ambiguousFallback: false,
          addedSkills: ['release-notes'],
          unmountedSkills: ['old-skill'],
          keptSkills: [],
          preservedConnectorsCount: 1,
          preservedSecretsCount: 1,
        },
      ],
      groups: [
        {
          action: 'update',
          bundleKey: 'engineering',
          sourceName: 'Engineering',
          targetName: 'Engineering',
          existingGroupId: 'group-1',
          renamed: false,
          ambiguousFallback: false,
          addedMembers: ['Code Reviewer'],
          removedMembers: ['Legacy Bot'],
        },
      ],
      routines: [
        {
          action: 'create',
          name: 'PR Webhook',
          targetType: 'bot',
          targetName: 'Code Reviewer',
          triggerKind: 'webhook',
          resultingEnabled: false,
          ambiguousFallback: false,
          disabledReason: 'new_routine',
          requiresWebhookRotation: true,
        },
      ],
      connectors: [
        {
          slug: 'github',
          name: 'GitHub',
          transport: 'http',
          authType: 'oauth2',
          url: 'https://api.github.com/mcp',
          status: 'missing',
          referencedByBots: ['Bots'],
        },
      ],
      secrets: [
        {
          name: 'DEPLOY_TOKEN',
          description: 'Deployment API token',
          targetScope: 'cloud_sandbox',
          status: 'existing',
          referencedByBots: ['Bots'],
        },
      ],
      webhookChecklist: [
        {
          routineName: 'PR Webhook',
          targetName: 'Code Reviewer',
          reason: 'new_webhook_routine',
        },
      ],
      safetyFindings: [],
      limitErrors: [],
      validationErrors: [],
      warnings: [],
    };
    expect(ImportPreviewResultSchema.safeParse(importPreview).success).toBe(
      true,
    );

    const importApply = {
      schemaVersion: 1,
      scope: 'workspace',
      mode: 'merge',
      counts: importPreview.counts,
      skills: importPreview.skills,
      bots: importPreview.bots,
      groups: importPreview.groups,
      routines: importPreview.routines,
      connectors: importPreview.connectors,
      secrets: importPreview.secrets,
      webhookChecklist: [
        {
          routineName: 'PR Webhook',
          routineId: 'routine-new-1',
          targetName: 'Code Reviewer',
          reason: 'new_webhook_routine',
        },
      ],
      warnings: [],
    };
    expect(ImportApplyResultSchema.safeParse(importApply).success).toBe(true);
  });
});
