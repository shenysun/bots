import {
  MAX_SKILLS_PER_BOT,
  MAX_SKILLS_PER_USER,
  PORTABILITY_SCHEMA_VERSION,
  PortableBundleV1Schema,
  SKILL_SLUG_MAX_LENGTH,
  type BotDto,
  type ExecutionSecretDto,
  type GroupDto,
  type McpConnectorDto,
  type PortableBundleV1,
  type SkillDto,
} from '@bots/protocol';
import { describe, expect, it } from 'vitest';
import type { RoutineRecord } from '../src/repositories/routine-types.js';
import type { PortabilityWorkspaceSnapshot } from '../src/portability/types.js';
import { buildPortableBundle } from '../src/portability/bundle-builder.js';
import { buildImportPlan } from '../src/portability/import-planner.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');

function makeBot(overrides: Partial<BotDto> & { id: string; name: string }): BotDto {
  return {
    userId: 'user-1',
    description: '',
    avatar: 'bot',
    systemPrompt: 'Helpful assistant.',
    memoryNotes: 'private-note',
    executionEnabled: false,
    webSearchEnabled: false,
    targetPreference: 'auto',
    preferredMachineId: null,
    modelTier: null,
    maxSteps: null,
    maxSpendUsd: null,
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

function makeSkill(
  overrides: Partial<SkillDto> & { id: string; slug: string; name: string },
): SkillDto {
  return {
    description: '',
    content: '# Skill\nInstructions.',
    mountedBotIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeGroup(
  overrides: Partial<GroupDto> & {
    id: string;
    name: string;
    memberBotIds: string[];
  },
): GroupDto {
  return {
    userId: 'user-1',
    description: '',
    archivedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRoutine(
  overrides: Partial<RoutineRecord> & {
    id: string;
    name: string;
    target: RoutineRecord['target'];
    trigger: RoutineRecord['trigger'];
  },
): RoutineRecord {
  return {
    userId: 'user-1',
    prompt: 'Run task.',
    modelTier: null,
    maxSteps: null,
    maxSpendUsd: null,
    webhookTokenHash: null,
    enabled: true,
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: null,
    lastError: null,
    consecutiveFailures: 0,
    deletedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeConnector(slug: string, name: string): McpConnectorDto {
  return {
    id: `conn-${slug}`,
    userId: 'user-1',
    name,
    slug,
    transport: 'http',
    url: 'https://example.com/mcp',
    authType: 'headers',
    oauthStatus: 'none',
    headerKeys: [],
    approvalMode: 'write_only',
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeSecret(name: string): ExecutionSecretDto {
  return {
    id: `sec-${name}`,
    name,
    description: 'Secret desc',
    targetScope: 'both',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function emptySnapshot(
  overrides: Partial<PortabilityWorkspaceSnapshot> = {},
): PortabilityWorkspaceSnapshot {
  return {
    bots: [],
    skills: [],
    groups: [],
    routines: [],
    connectors: [],
    secrets: [],
    ...overrides,
  };
}

describe('Portable bundle pure import planner and archived-group export filtering', () => {
  it('plans clone mode with deterministic (Copy)/(Copy N) clamping <= 100 chars, deduplicated <= 63-char skill slugs, disabled routines, and zero auto-mounted credentials', () => {
    const longBotName = 'A'.repeat(98);
    const maxSlug = 's'.repeat(SKILL_SLUG_MAX_LENGTH);

    const snapshot = emptySnapshot({
      bots: [
        makeBot({ id: 'b-default', name: 'Bots', isDefault: true }),
        makeBot({ id: 'b-long-1', name: longBotName }),
        makeBot({
          id: 'b-long-2',
          name: `${'A'.repeat(93)} (Copy)`,
        }),
        makeBot({
          id: 'b-archived',
          name: 'Archived Helper',
          archivedAt: '2026-02-01T00:00:00.000Z',
        }),
      ],
      skills: [
        makeSkill({ id: 'sk-1', slug: maxSlug, name: 'Long Skill' }),
      ],
      groups: [
        makeGroup({
          id: 'g-1',
          name: 'Core Team',
          memberBotIds: ['b-default'],
        }),
      ],
      connectors: [makeConnector('github', 'GitHub')],
      secrets: [makeSecret('DEPLOY_KEY')],
    });

    const bundle: PortableBundleV1 = {
      schemaVersion: PORTABILITY_SCHEMA_VERSION,
      scope: 'workspace',
      bots: [
        {
          key: 'default',
          name: 'Bots',
          description: '',
          avatar: 'bot',
          systemPrompt: 'Default clone',
          isDefault: true,
          executionEnabled: true,
          webSearchEnabled: false,
          targetPreference: 'auto',
          skillSlugs: [maxSlug],
          connectorSlugs: ['github', 'slack'],
          secretNames: ['DEPLOY_KEY', 'MISSING_SECRET'],
        },
        {
          key: 'long-bot',
          name: longBotName,
          description: '',
          avatar: 'bot',
          systemPrompt: 'Long name clone',
          isDefault: false,
          executionEnabled: false,
          webSearchEnabled: false,
          targetPreference: 'auto',
          skillSlugs: [],
          connectorSlugs: [],
          secretNames: [],
        },
        {
          key: 'archived-reuse',
          name: 'Archived Helper',
          description: '',
          avatar: 'bot',
          systemPrompt: 'Does not collide with archived bot',
          isDefault: false,
          executionEnabled: false,
          webSearchEnabled: false,
          targetPreference: 'auto',
          skillSlugs: [],
          connectorSlugs: [],
          secretNames: [],
        },
      ],
      skills: [
        {
          slug: maxSlug,
          name: 'Long Skill',
          description: 'Desc',
          content: '# Content',
        },
      ],
      groups: [
        {
          key: 'core',
          name: 'Core Team',
          description: '',
          memberBots: ['default', 'long-bot'],
        },
      ],
      routines: [
        {
          name: 'Daily Sync',
          prompt: 'Sync now',
          target: { type: 'group', key: 'core', mentionBotKeys: ['default'] },
          trigger: {
            kind: 'schedule',
            scheduleKind: 'cron',
            cron: '0 9 * * *',
            timezone: 'UTC',
          },
        },
        {
          name: 'Incoming Hook',
          prompt: 'Handle hook',
          target: { type: 'bot', key: 'default' },
          trigger: { kind: 'webhook' },
        },
      ],
      connectors: [
        {
          slug: 'github',
          name: 'GitHub',
          transport: 'http',
          authType: 'headers',
          url: 'https://api.github.com/mcp',
        },
        {
          slug: 'slack',
          name: 'Slack',
          transport: 'sse',
          authType: 'oauth2',
          url: 'https://slack.example.com/mcp',
        },
      ],
      secrets: [
        { name: 'DEPLOY_KEY', description: '', targetScope: 'both' },
        { name: 'MISSING_SECRET', description: '', targetScope: 'cloud_sandbox' },
      ],
    };

    const plan = buildImportPlan(snapshot, bundle, 'clone', NOW);
    expect(plan.preview.blocked).toBe(false);
    expect(plan.preview.recommendedMode).toBe('merge');
    expect(plan.preview.mode).toBe('clone');

    // Default bot in clone creates derived bot with (Copy)
    const clonedDefault = plan.preview.bots.find((b) => b.bundleKey === 'default')!;
    expect(clonedDefault.action).toBe('create');
    expect(clonedDefault.isDefault).toBe(false);
    expect(clonedDefault.targetName).toBe('Bots (Copy)');
    expect(clonedDefault.renamed).toBe(true);
    expect(clonedDefault.preservedConnectorsCount).toBe(0);
    expect(clonedDefault.preservedSecretsCount).toBe(0);

    // 98-char bot collides with base AND (Copy), so gets (Copy 2) clamped <= 100 chars
    const clonedLong = plan.preview.bots.find((b) => b.bundleKey === 'long-bot')!;
    expect(clonedLong.targetName.endsWith(' (Copy 2)')).toBe(true);
    expect(clonedLong.targetName.length).toBeLessThanOrEqual(100);

    // Archived name is NOT considered active collision
    const clonedArchivedReuse = plan.preview.bots.find(
      (b) => b.bundleKey === 'archived-reuse',
    )!;
    expect(clonedArchivedReuse.targetName).toBe('Archived Helper');
    expect(clonedArchivedReuse.renamed).toBe(false);

    // Skill slug deduplicated within 63 chars
    const clonedSkill = plan.preview.skills[0]!;
    expect(clonedSkill.action).toBe('create');
    expect(clonedSkill.renamed).toBe(true);
    expect(clonedSkill.targetSlug).not.toBe(maxSlug);
    expect(clonedSkill.targetSlug.length).toBeLessThanOrEqual(
      SKILL_SLUG_MAX_LENGTH,
    );
    expect(clonedSkill.targetSlug.endsWith('-2')).toBe(true);
    expect(clonedDefault.addedSkills).toEqual([clonedSkill.targetSlug]);

    // Group collides with active 'Core Team' -> 'Core Team (Copy)'
    expect(plan.preview.groups[0]!.targetName).toBe('Core Team (Copy)');
    expect(plan.preview.groups[0]!.renamed).toBe(true);

    // Routines created disabled; webhook routine appears in webhookChecklist
    for (const r of plan.preview.routines) {
      expect(r.action).toBe('create');
      expect(r.resultingEnabled).toBe(false);
      expect(r.disabledReason).toBe('new_routine');
    }
    expect(plan.preview.webhookChecklist).toEqual([
      {
        routineName: 'Incoming Hook',
        targetName: 'Bots (Copy)',
        reason: 'new_webhook_routine',
      },
    ]);

    // Connector and secret checklists report existing vs missing
    expect(plan.preview.connectors.find((c) => c.slug === 'github')?.status).toBe(
      'existing',
    );
    expect(plan.preview.connectors.find((c) => c.slug === 'slack')?.status).toBe(
      'missing',
    );
    expect(plan.preview.secrets.find((s) => s.name === 'DEPLOY_KEY')?.status).toBe(
      'existing',
    );
    expect(
      plan.preview.secrets.find((s) => s.name === 'MISSING_SECRET')?.status,
    ).toBe('missing');
    expect(plan.affectedBotIdsForLeaseRelease).toEqual([]);
  });

  it('plans merge mode: default/name matching, explicit skill unmount & group member diffs, ambiguous fallback, past-once, schedule->webhook, and indirect skill lease release', () => {
    const snapshot = emptySnapshot({
      bots: [
        makeBot({
          id: 'b-default',
          name: 'My Renamed Default',
          isDefault: true,
          skillIds: ['sk-keep', 'sk-unmount'],
          connectorIds: ['conn-github'],
          secretIds: ['sec-DEPLOY_KEY'],
        }),
        makeBot({
          id: 'b-rev',
          name: 'Code Reviewer',
          skillIds: ['sk-keep'],
        }),
        // Two active bots sharing the same normalized name -> ambiguous!
        makeBot({ id: 'b-dup-1', name: 'Analyst' }),
        makeBot({ id: 'b-dup-2', name: '  analyst  ' }),
        // Unlisted active bot mounting a skill that will be updated in-place
        makeBot({
          id: 'b-unlisted-active',
          name: 'Unlisted Active',
          skillIds: ['sk-shared'],
        }),
        // Unlisted archived bot mounting the same skill (must NOT be in lease release)
        makeBot({
          id: 'b-unlisted-archived',
          name: 'Unlisted Archived',
          skillIds: ['sk-shared'],
          archivedAt: '2026-03-01T00:00:00.000Z',
        }),
      ],
      skills: [
        makeSkill({
          id: 'sk-keep',
          slug: 'keep-skill',
          name: 'Keep',
          content: 'Same content',
        }),
        makeSkill({
          id: 'sk-unmount',
          slug: 'old-skill',
          name: 'Old',
          content: 'Old content',
        }),
        makeSkill({
          id: 'sk-shared',
          slug: 'shared-skill',
          name: 'Shared',
          content: 'Original shared content',
        }),
      ],
      groups: [
        makeGroup({
          id: 'g-eng',
          name: 'Engineering',
          memberBotIds: ['b-default', 'b-dup-1'],
        }),
      ],
      routines: [
        makeRoutine({
          id: 'r-sched-to-hook',
          name: 'Deploy Trigger',
          target: { type: 'bot', id: 'b-default' },
          trigger: {
            kind: 'schedule',
            scheduleKind: 'cron',
            cron: '0 9 * * *',
            timezone: 'UTC',
          },
          enabled: true,
        }),
        makeRoutine({
          id: 'r-hook-keep',
          name: 'Existing Hook',
          target: { type: 'bot', id: 'b-default' },
          trigger: {
            kind: 'webhook',
            tokenPrefix: 'rtk_existing',
          },
          webhookTokenHash: 'preserved-hash-123',
          enabled: true,
        }),
        makeRoutine({
          id: 'r-past-once',
          name: 'Launch Once',
          target: { type: 'bot', id: 'b-rev' },
          trigger: {
            kind: 'schedule',
            scheduleKind: 'once',
            runAt: '2026-07-01T00:00:00.000Z',
            timezone: 'UTC',
          },
          enabled: true,
        }),
      ],
    });

    const bundle: PortableBundleV1 = {
      schemaVersion: PORTABILITY_SCHEMA_VERSION,
      scope: 'workspace',
      bots: [
        {
          key: 'default',
          name: 'Bots',
          description: 'Updated default',
          avatar: 'bot',
          systemPrompt: 'Updated prompt',
          isDefault: true,
          executionEnabled: true,
          webSearchEnabled: true,
          targetPreference: 'auto',
          skillSlugs: ['keep-skill', 'new-skill'],
          connectorSlugs: [],
          secretNames: [],
        },
        {
          key: 'reviewer',
          name: '  code reviewer ',
          description: 'Case-insensitive match',
          avatar: 'bot',
          systemPrompt: 'Review carefully',
          isDefault: false,
          executionEnabled: false,
          webSearchEnabled: false,
          targetPreference: 'auto',
          skillSlugs: ['keep-skill'],
          connectorSlugs: [],
          secretNames: [],
        },
        {
          key: 'analyst',
          name: 'Analyst',
          description: 'Ambiguous match fallback',
          avatar: 'bot',
          systemPrompt: 'Analyze data',
          isDefault: false,
          executionEnabled: false,
          webSearchEnabled: false,
          targetPreference: 'auto',
          skillSlugs: [],
          connectorSlugs: [],
          secretNames: [],
        },
      ],
      skills: [
        {
          slug: 'keep-skill',
          name: 'Keep',
          description: '',
          content: 'Same content',
        },
        {
          slug: 'new-skill',
          name: 'New Skill',
          description: '',
          content: 'Brand new',
        },
        {
          slug: 'shared-skill',
          name: 'Shared',
          description: 'Updated description',
          content: 'Updated shared content!',
        },
      ],
      groups: [
        {
          key: 'eng',
          name: '  engineering  ',
          description: 'Updated group',
          memberBots: ['default', 'reviewer'],
        },
      ],
      routines: [
        {
          name: 'Deploy Trigger',
          prompt: 'Now webhook triggered',
          target: { type: 'bot', key: 'default' },
          trigger: { kind: 'webhook' },
        },
        {
          name: 'Existing Hook',
          prompt: 'Still webhook triggered',
          target: { type: 'bot', key: 'default' },
          trigger: { kind: 'webhook' },
        },
        {
          name: 'Launch Once',
          prompt: 'One-shot in the past',
          target: { type: 'bot', key: 'reviewer' },
          trigger: {
            kind: 'schedule',
            scheduleKind: 'once',
            runAt: '2026-01-15T00:00:00.000Z',
            timezone: 'UTC',
          },
        },
      ],
      connectors: [],
      secrets: [],
    };

    const plan = buildImportPlan(snapshot, bundle, 'merge', NOW);
    expect(plan.preview.blocked).toBe(false);

    // Default bot matched by isDefault, explicit unmount diff, connectors/secrets preserved
    const defaultPlan = plan.preview.bots.find((b) => b.bundleKey === 'default')!;
    expect(defaultPlan.action).toBe('update');
    expect(defaultPlan.existingBotId).toBe('b-default');
    expect(defaultPlan.addedSkills).toEqual(['new-skill']);
    expect(defaultPlan.unmountedSkills).toEqual(['old-skill']);
    expect(defaultPlan.keptSkills).toEqual(['keep-skill']);
    expect(defaultPlan.preservedConnectorsCount).toBe(1);
    expect(defaultPlan.preservedSecretsCount).toBe(1);

    // Derived bot matched by trimmed case-insensitive name
    const revPlan = plan.preview.bots.find((b) => b.bundleKey === 'reviewer')!;
    expect(revPlan.action).toBe('update');
    expect(revPlan.existingBotId).toBe('b-rev');

    // Ambiguous derived bot falls back to create with warning
    const analystPlan = plan.preview.bots.find((b) => b.bundleKey === 'analyst')!;
    expect(analystPlan.action).toBe('create');
    expect(analystPlan.ambiguousFallback).toBe(true);
    expect(
      plan.preview.warnings.some(
        (w) => w.code === 'ambiguous_match' && w.entityKey === 'analyst',
      ),
    ).toBe(true);

    // Group matched by case-insensitive name with explicit member diff
    const engPlan = plan.preview.groups[0]!;
    expect(engPlan.action).toBe('update');
    expect(engPlan.existingGroupId).toBe('g-eng');
    expect(engPlan.addedMembers).toContain('  code reviewer '.trim());
    expect(engPlan.removedMembers).toEqual(['Analyst']);

    // Schedule -> webhook routine: disabled, fresh hash, warning, checklist
    const schedToHookOp = plan.routineOps.find(
      (r) => r.planItem.name === 'Deploy Trigger',
    )!;
    expect(schedToHookOp.planItem.action).toBe('update');
    expect(schedToHookOp.enabled).toBe(false);
    expect(schedToHookOp.planItem.disabledReason).toBe('schedule_to_webhook');
    expect(schedToHookOp.planItem.requiresWebhookRotation).toBe(true);
    expect(schedToHookOp.triggerPlan).toEqual({
      kind: 'webhook',
      webhookTokenStrategy: 'generate_fresh',
    });
    expect(
      plan.preview.webhookChecklist.some(
        (w) =>
          w.routineName === 'Deploy Trigger' &&
          w.reason === 'schedule_to_webhook',
      ),
    ).toBe(true);

    // Webhook -> webhook routine: preserves enabled & hash
    const hookKeepOp = plan.routineOps.find(
      (r) => r.planItem.name === 'Existing Hook',
    )!;
    expect(hookKeepOp.planItem.action).toBe('update');
    expect(hookKeepOp.enabled).toBe(true);
    expect(hookKeepOp.planItem.requiresWebhookRotation).toBe(false);
    expect(hookKeepOp.triggerPlan).toEqual({
      kind: 'webhook',
      webhookTokenStrategy: 'preserve_existing',
      preservedTokenPrefix: 'rtk_existing',
      preservedTokenHash: 'preserved-hash-123',
    });

    // Past once routine: disabled with warning, does NOT block import
    const pastOnceOp = plan.routineOps.find(
      (r) => r.planItem.name === 'Launch Once',
    )!;
    expect(pastOnceOp.enabled).toBe(false);
    expect(pastOnceOp.planItem.disabledReason).toBe('past_once');
    expect(
      plan.preview.warnings.some(
        (w) => w.code === 'past_once_disabled' && w.entityName === 'Launch Once',
      ),
    ).toBe(true);

    // affectedBotIdsForLeaseRelease includes updated bots AND unlisted active bot mounting updated skill, but NOT archived bot
    expect(plan.affectedBotIdsForLeaseRelease).toEqual([
      'b-default',
      'b-rev',
      'b-unlisted-active',
    ]);
  });

  it('filters archived group members and skips zero-member groups and their routines on export', () => {
    const snapshot = emptySnapshot({
      bots: [
        makeBot({ id: 'b-active', name: 'Active', isDefault: true }),
        makeBot({
          id: 'b-arch-1',
          name: 'Archived 1',
          archivedAt: '2026-01-02T00:00:00.000Z',
        }),
      ],
      groups: [
        makeGroup({
          id: 'g-partial',
          name: 'Partial Group',
          memberBotIds: ['b-active', 'b-arch-1'],
        }),
        makeGroup({
          id: 'g-empty',
          name: 'All Archived Group',
          memberBotIds: ['b-arch-1'],
        }),
      ],
      routines: [
        makeRoutine({
          id: 'r-empty-group',
          name: 'Dead Group Routine',
          target: { type: 'group', id: 'g-empty' },
          trigger: { kind: 'webhook', tokenPrefix: 'rtk_emptygrp' },
        }),
        makeRoutine({
          id: 'r-partial-group',
          name: 'Live Group Routine',
          target: {
            type: 'group',
            id: 'g-partial',
            mentionBotIds: ['b-active', 'b-arch-1'],
          },
          trigger: { kind: 'webhook', tokenPrefix: 'rtk_livegrup' },
        }),
      ],
    });

    const exported = buildPortableBundle(snapshot, { scope: 'workspace' });
    expect(exported.preview.blocked).toBe(false);
    expect(exported.preview.omitted.archivedBots).toBe(1);
    expect(exported.preview.omitted.archivedGroupMembers).toBe(2);
    expect(exported.preview.omitted.emptyGroups).toBe(1);
    expect(exported.preview.omitted.emptyGroupRoutines).toBe(1);

    // Exported bundle is strictly schema-valid (no 0-member groups, no archived mention keys)
    expect(PortableBundleV1Schema.safeParse(exported.bundle).success).toBe(true);
    expect(exported.bundle.groups).toHaveLength(1);
    expect(exported.bundle.groups[0]!.memberBots).toEqual(['default']);
    expect(exported.bundle.routines).toHaveLength(1);
    expect(exported.bundle.routines[0]!.name).toBe('Live Group Routine');
    if (exported.bundle.routines[0]!.target.type === 'group') {
      expect(exported.bundle.routines[0]!.target.mentionBotKeys).toEqual([
        'default',
      ]);
    }
  });

  it('blocks import on MAX_SKILLS_PER_USER overflow, MAX_SKILLS_PER_BOT overflow, and invalid cron/timezone', () => {
    const existingSkills = Array.from({ length: MAX_SKILLS_PER_USER }, (_, i) =>
      makeSkill({ id: `sk-${i}`, slug: `existing-${i}`, name: `Existing ${i}` }),
    );
    const snapshot = emptySnapshot({
      bots: [makeBot({ id: 'b-default', name: 'Bots', isDefault: true })],
      skills: existingSkills,
    });

    const bundle: PortableBundleV1 = {
      schemaVersion: PORTABILITY_SCHEMA_VERSION,
      scope: 'workspace',
      bots: [
        {
          key: 'default',
          name: 'Bots',
          description: '',
          avatar: 'bot',
          systemPrompt: 'Hello',
          isDefault: true,
          executionEnabled: false,
          webSearchEnabled: false,
          targetPreference: 'auto',
          skillSlugs: Array.from(
            { length: MAX_SKILLS_PER_BOT + 1 },
            (_, i) => `new-sk-${i}`,
          ),
          connectorSlugs: [],
          secretNames: [],
        },
      ],
      skills: Array.from({ length: MAX_SKILLS_PER_BOT + 1 }, (_, i) => ({
        slug: `new-sk-${i}`,
        name: `New ${i}`,
        description: '',
        content: 'Body',
      })),
      groups: [],
      routines: [
        {
          name: 'Bad Cron',
          prompt: 'Too fast',
          target: { type: 'bot', key: 'default' },
          trigger: {
            kind: 'schedule',
            scheduleKind: 'cron',
            cron: '* * * * *',
            timezone: 'UTC',
          },
        },
        {
          name: 'Bad TZ',
          prompt: 'Invalid timezone',
          target: { type: 'bot', key: 'default' },
          trigger: {
            kind: 'schedule',
            scheduleKind: 'cron',
            cron: '0 9 * * *',
            timezone: 'Mars/Olympus',
          },
        },
      ],
      connectors: [],
      secrets: [],
    };

    const plan = buildImportPlan(snapshot, bundle, 'merge', NOW);
    expect(plan.preview.blocked).toBe(true);
    expect(
      plan.preview.limitErrors.some((e) => e.code === 'max_skills_per_user'),
    ).toBe(true);
    expect(
      plan.preview.limitErrors.some((e) => e.code === 'max_skills_per_bot'),
    ).toBe(true);
    expect(
      plan.preview.validationErrors.some((e) => e.code === 'invalid_cron'),
    ).toBe(true);
    expect(
      plan.preview.validationErrors.some((e) => e.code === 'invalid_timezone'),
    ).toBe(true);
  });
});
