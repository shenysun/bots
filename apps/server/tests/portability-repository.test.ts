import { randomUUID } from 'node:crypto';
import {
  ImportApplyResultSchema,
  MAX_SKILLS_PER_BOT,
  MAX_SKILLS_PER_USER,
  PORTABILITY_SCHEMA_VERSION,
  SKILL_SLUG_MAX_LENGTH,
  SkillSlugSchema,
  type PortableBot,
  type PortableBundleV1,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { buildPortableBundle } from '../src/portability/bundle-builder.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import {
  PortabilityArchivedBotError,
  PortabilityImportBlockedError,
  PortabilitySecretBlockedError,
  PortabilitySourceBotNotFoundError,
  type BotsRepository,
} from '../src/repositories/types.js';

const mysqlTestUrl = process.env.BOTS_TEST_MYSQL_URL;
const repoBackends: Array<{ label: string; createRepo: () => BotsRepository }> =
  [
    {
      label: 'InMemoryBotsRepository',
      createRepo: () => new InMemoryBotsRepository(),
    },
    ...(mysqlTestUrl
      ? [
          {
            label: 'MySqlBotsRepository',
            createRepo: () => new MySqlBotsRepository(mysqlTestUrl),
          },
        ]
      : []),
  ];

function makePortableBot(
  overrides: Partial<PortableBot> & Pick<PortableBot, 'key' | 'name'>,
): PortableBot {
  return {
    description: '',
    avatar: 'bot',
    systemPrompt: 'Helpful assistant.',
    isDefault: false,
    executionEnabled: false,
    webSearchEnabled: false,
    targetPreference: 'auto',
    skillSlugs: [],
    connectorSlugs: [],
    secretNames: [],
    ...overrides,
  };
}

function makeBundle(
  overrides: Partial<PortableBundleV1> & Pick<PortableBundleV1, 'bots'>,
): PortableBundleV1 {
  return {
    schemaVersion: PORTABILITY_SCHEMA_VERSION,
    scope: 'workspace',
    skills: [],
    groups: [],
    routines: [],
    connectors: [],
    secrets: [],
    ...overrides,
  };
}

function createUser(repo: BotsRepository, prefix: string, displayName: string) {
  return repo.createUserWithDefaultBot({
    email: `${prefix}-${randomUUID()}@bots.local`,
    passwordHash: 'hash',
    displayName,
  });
}

function createHttpConnector(
  repo: BotsRepository,
  userId: string,
  slug: string,
  name: string,
  url: string,
) {
  return repo.createConnector({
    userId,
    name,
    slug,
    transport: 'http',
    url,
    authType: 'headers',
    encryptedHeaders: `enc-${slug}`,
    headerKeys: ['Authorization'],
    approvalMode: 'write_only',
    enabled: true,
  });
}

describe.each(repoBackends)(
  'PortabilityStore Parity ($label)',
  ({ createRepo }) => {
    const repos: BotsRepository[] = [];

    function makeRepo(): BotsRepository {
      const repo = createRepo();
      repos.push(repo);
      return repo;
    }

    afterEach(async () => {
      while (repos.length > 0) {
        await repos.pop()?.close();
      }
    });

    it('loads single-Bot and full-workspace snapshots with archived exclusion, active member filtering, and unowned Bot rejection', async () => {
      const repo = makeRepo();
      const { user: alice, defaultBot } = await createUser(repo, 'alice', 'Alice');
      const { user: bob } = await createUser(repo, 'bob', 'Bob');

      const { bot: activeBot } = await repo.createDerivedBot({
        userId: alice.id,
        name: 'Researcher',
        description: 'Finds papers',
        avatar: 'sparkles',
        systemPrompt: 'Research thoroughly.',
        executionEnabled: true,
        webSearchEnabled: true,
        targetPreference: 'cloud_only',
        modelTier: 'deep',
        maxSteps: 40,
        maxSpendUsd: 2.5,
      });
      const { bot: archivedBot } = await repo.createDerivedBot({
        userId: alice.id,
        name: 'Old Helper',
        systemPrompt: 'Legacy.',
      });

      const mountedSkill = await repo.createSkill({
        userId: alice.id,
        name: 'Literature Review',
        slug: 'lit-review',
        description: 'Review papers',
        content: '# Lit Review\nSummarize findings.',
        mountBotIds: [activeBot.id],
      });
      await repo.createSkill({
        userId: alice.id,
        name: 'Unmounted Skill',
        slug: 'unmounted-skill',
        description: 'Not on activeBot',
        content: '# Unmounted\nOnly in workspace scope.',
      });

      const conn = await createHttpConnector(
        repo,
        alice.id,
        'arxiv',
        'ArXiv MCP',
        'https://arxiv.example.com/mcp?secret=1',
      );
      await createHttpConnector(
        repo,
        alice.id,
        'unused-mcp',
        'Unused MCP',
        'https://unused.example.com/mcp',
      );
      await repo.setBotConnectors(activeBot.id, alice.id, [conn.id]);

      const sec = await repo.createSecret({
        userId: alice.id,
        name: 'ARXIV_TOKEN',
        description: 'Token for ArXiv',
        encryptedValue: 'enc-secret',
        targetScope: 'cloud_sandbox',
      });
      await repo.createSecret({
        userId: alice.id,
        name: 'OTHER_TOKEN',
        description: 'Not mounted',
        encryptedValue: 'enc-other',
        targetScope: 'both',
      });
      await repo.setBotSecrets(activeBot.id, alice.id, [sec.id]);

      await repo.createGroup({
        userId: alice.id,
        name: 'Mixed Squad',
        description: 'One active and one archived member',
        memberBotIds: [activeBot.id, archivedBot.id],
      });
      const onlyArchivedGroup = await repo.createGroup({
        userId: alice.id,
        name: 'Ghost Squad',
        description: 'All members archived',
        memberBotIds: [archivedBot.id],
      });
      const archivedGroup = await repo.createGroup({
        userId: alice.id,
        name: 'Archived Squad',
        description: 'Group itself archived',
        memberBotIds: [defaultBot.id],
      });
      await repo.setBotArchived(archivedBot.id, alice.id, true);
      await repo.setGroupArchived(archivedGroup.id, alice.id, true);

      await repo.createRoutine({
        userId: alice.id,
        name: 'Research Digest',
        prompt: 'Check new papers.',
        target: { type: 'bot', id: activeBot.id },
        trigger: { kind: 'schedule', scheduleKind: 'cron', cron: '0 9 * * *', timezone: 'UTC' },
        enabled: false,
        nextRunAt: null,
      });
      await repo.createRoutine({
        userId: alice.id,
        name: 'Ghost Routine',
        prompt: 'Omitted with Ghost Squad.',
        target: { type: 'group', id: onlyArchivedGroup.id },
        trigger: { kind: 'schedule', scheduleKind: 'cron', cron: '0 10 * * *', timezone: 'UTC' },
        enabled: false,
        nextRunAt: null,
      });

      await expect(
        repo.getPortabilitySnapshot(bob.id, 'bot', activeBot.id),
      ).rejects.toThrow(PortabilitySourceBotNotFoundError);
      await expect(
        repo.getPortabilitySnapshot(alice.id, 'bot', 'nonexistent-bot'),
      ).rejects.toThrow(PortabilitySourceBotNotFoundError);
      await expect(
        repo.getPortabilitySnapshot(alice.id, 'bot', archivedBot.id),
      ).rejects.toThrow(PortabilityArchivedBotError);

      const singleSnap = await repo.getPortabilitySnapshot(alice.id, 'bot', activeBot.id);
      expect(singleSnap.bots.map((b) => b.id)).toEqual([activeBot.id]);
      expect(singleSnap.groups).toEqual([]);
      expect(singleSnap.skills.map((s) => s.id)).toEqual([mountedSkill.id]);
      expect(singleSnap.connectors.map((c) => c.id)).toEqual([conn.id]);
      expect(singleSnap.secrets.map((s) => s.id)).toEqual([sec.id]);
      expect(singleSnap.routines.map((r) => r.name)).toEqual(['Research Digest']);

      const singleBuilt = buildPortableBundle(singleSnap, { scope: 'bot', botId: activeBot.id });
      expect(singleBuilt.bundle.bots).toHaveLength(1);
      expect(singleBuilt.bundle.skills.map((s) => s.slug)).toEqual(['lit-review']);
      expect(singleBuilt.bundle.connectors.map((c) => c.slug)).toEqual(['arxiv']);
      expect(singleBuilt.bundle.secrets.map((s) => s.name)).toEqual(['ARXIV_TOKEN']);

      const wsSnap = await repo.getPortabilitySnapshot(alice.id, 'workspace');
      const wsBuilt = buildPortableBundle(wsSnap, { scope: 'workspace' });
      expect(wsBuilt.bundle.bots.map((b) => b.name)).toEqual([defaultBot.name, 'Researcher']);
      expect(wsBuilt.bundle.groups.map((g) => g.name)).toEqual(['Mixed Squad']);
      expect(wsBuilt.bundle.groups[0]?.memberBots).toEqual(['researcher']);
      expect(wsBuilt.bundle.routines.map((r) => r.name)).toEqual(['Research Digest']);
      expect(wsBuilt.preview.omitted).toEqual({
        archivedBots: 1,
        archivedGroups: 1,
        archivedGroupMembers: 2,
        emptyGroups: 1,
        emptyGroupRoutines: 1,
      });
    });

    it('applies atomic clone with derived Bots, collision-suffixed names, deduplicated Skill slugs, disabled Routines, and zero auto-mounted credentials', async () => {
      const repo = makeRepo();
      const { user, defaultBot } = await createUser(repo, 'clone', 'Cloner');

      const maxSlug = 'k'.repeat(SKILL_SLUG_MAX_LENGTH);
      await repo.createSkill({
        userId: user.id,
        name: 'Existing Long Skill',
        slug: maxSlug,
        description: 'Already present',
        content: '# Original',
      });
      await repo.createGroup({
        userId: user.id,
        name: 'Ops Team',
        description: 'Existing group',
        memberBotIds: [defaultBot.id],
      });
      await createHttpConnector(repo, user.id, 'github', 'GitHub', 'https://api.github.com/mcp');
      await repo.createSecret({
        userId: user.id,
        name: 'DEPLOY_TOKEN',
        description: 'Existing secret',
        encryptedValue: 'enc-sec',
        targetScope: 'both',
      });

      const bundle = makeBundle({
        bots: [
          makePortableBot({
            key: 'default',
            name: defaultBot.name,
            description: 'Cloned from default',
            avatar: 'rocket',
            systemPrompt: 'Cloned prompt.',
            isDefault: true,
            executionEnabled: true,
            webSearchEnabled: true,
            targetPreference: 'prefer_desktop',
            modelTier: 'deep',
            maxSteps: 50,
            maxSpendUsd: 5.25,
            skillSlugs: [maxSlug],
            connectorSlugs: ['github', 'missing-conn'],
            secretNames: ['DEPLOY_TOKEN', 'MISSING_KEY'],
          }),
        ],
        skills: [
          { slug: maxSlug, name: 'Cloned Skill', description: 'Desc', content: '# Cloned Playbook' },
        ],
        groups: [
          { key: 'ops', name: 'Ops Team', description: 'Cloned ops group', memberBots: ['default'] },
        ],
        routines: [
          {
            name: 'Morning Check',
            prompt: 'Run morning check.',
            target: { type: 'group', key: 'ops', mentionBotKeys: ['default'] },
            trigger: { kind: 'schedule', scheduleKind: 'cron', cron: '0 9 * * *', timezone: 'UTC' },
            modelTier: 'fast',
            maxSteps: 10,
            maxSpendUsd: 0.5,
          },
          {
            name: 'Deploy Hook',
            prompt: 'Handle deploy webhook.',
            target: { type: 'bot', key: 'default' },
            trigger: { kind: 'webhook' },
          },
        ],
        connectors: [
          { slug: 'github', name: 'GitHub', transport: 'http', authType: 'headers', url: 'https://api.github.com/mcp' },
          { slug: 'missing-conn', name: 'Missing Conn', transport: 'sse', authType: 'oauth2', url: 'https://missing.example.com/sse' },
        ],
        secrets: [
          { name: 'DEPLOY_TOKEN', description: 'Deploy token', targetScope: 'both' },
          { name: 'MISSING_KEY', description: 'Not present', targetScope: 'cloud_sandbox' },
        ],
      });

      const applied = await repo.applyWorkspaceBundle(user.id, {
        bundle,
        mode: 'clone',
        now: new Date('2026-06-01T12:00:00.000Z'),
      });

      expect(ImportApplyResultSchema.safeParse(applied.result).success).toBe(true);
      expect(applied.affectedBotIdsForLeaseRelease).toEqual([]);
      expect(applied.createdBotIds).toHaveLength(1);
      expect(applied.createdSkillIds).toHaveLength(1);
      expect(applied.createdGroupIds).toHaveLength(1);
      expect(applied.createdRoutineIds).toHaveLength(2);

      const clonedBot = await repo.findBotByIdForUser(applied.createdBotIds[0]!, user.id);
      expect(clonedBot?.isDefault).toBe(false);
      expect(clonedBot?.name).toBe(`${defaultBot.name} (Copy)`);
      expect(clonedBot?.modelTier).toBe('deep');
      expect(clonedBot?.maxSteps).toBe(50);
      expect(clonedBot?.maxSpendUsd).toBe(5.25);
      expect(clonedBot?.memoryNotes).toBe('');
      expect(clonedBot?.preferredMachineId).toBeNull();
      expect(clonedBot?.connectorIds).toEqual([]);
      expect(clonedBot?.secretIds).toEqual([]);

      const clonedSkill = await repo.findSkillByIdForUser(applied.createdSkillIds[0]!, user.id);
      expect(clonedSkill?.slug).not.toBe(maxSlug);
      expect(clonedSkill!.slug.length).toBeLessThanOrEqual(SKILL_SLUG_MAX_LENGTH);
      expect(SkillSlugSchema.safeParse(clonedSkill!.slug).success).toBe(true);
      expect(clonedBot?.skillIds).toEqual([clonedSkill!.id]);

      const clonedGroup = await repo.findGroupByIdForUser(applied.createdGroupIds[0]!, user.id);
      expect(clonedGroup?.name).toBe('Ops Team (Copy)');
      expect(clonedGroup?.memberBotIds).toEqual([clonedBot!.id]);

      const routines = await repo.listRoutinesByUserId(user.id);
      const cronRoutine = routines.find((r) => r.name === 'Morning Check');
      const webhookRoutine = routines.find((r) => r.name === 'Deploy Hook');
      expect(cronRoutine?.enabled).toBe(false);
      expect(cronRoutine?.nextRunAt).toBeNull();
      expect(cronRoutine?.target).toEqual({
        type: 'group',
        id: clonedGroup!.id,
        mentionBotIds: [clonedBot!.id],
      });
      expect(cronRoutine?.modelTier).toBe('fast');
      expect(cronRoutine?.maxSteps).toBe(10);
      expect(cronRoutine?.maxSpendUsd).toBe(0.5);

      expect(webhookRoutine?.enabled).toBe(false);
      expect(webhookRoutine?.nextRunAt).toBeNull();
      expect(webhookRoutine?.webhookTokenHash).toMatch(/^[a-f0-9]{64}$/);
      expect(applied.result.webhookChecklist).toEqual([
        {
          routineName: 'Deploy Hook',
          routineId: webhookRoutine!.id,
          targetName: `${defaultBot.name} (Copy)`,
          reason: 'new_webhook_routine',
        },
      ]);
      expect(applied.result.connectors.map((c) => [c.slug, c.status])).toEqual([
        ['github', 'existing'],
        ['missing-conn', 'missing'],
      ]);
      expect(applied.result.secrets.map((s) => [s.name, s.status])).toEqual([
        ['DEPLOY_TOKEN', 'existing'],
        ['MISSING_KEY', 'missing'],
      ]);
    });

    it('applies atomic merge with default/unique updates, ambiguous fallback, declarative skill mounts, preserved private fields, routine transitions, and unlisted lease release', async () => {
      const repo = makeRepo();
      const { user, defaultBot } = await createUser(repo, 'merge', 'Merger');

      await repo.updateBot(defaultBot.id, user.id, {
        memoryNotes: 'PRIVATE DEFAULT MEMORY',
        preferredMachineId: 'machine-default-01',
      });
      await repo.updateBotSdkSessionId(defaultBot.id, user.id, 'sdk-default-preserve');

      const { bot: uniqueBot } = await repo.createDerivedBot({
        userId: user.id,
        name: 'Analyst',
        description: 'Old desc',
        systemPrompt: 'Old prompt',
        memoryNotes: 'PRIVATE ANALYST MEMORY',
        preferredMachineId: 'machine-analyst-02',
      });
      await repo.updateBotSdkSessionId(uniqueBot.id, user.id, 'sdk-analyst-preserve');

      await repo.createDerivedBot({ userId: user.id, name: 'Helper', systemPrompt: 'Helper 1' });
      await repo.createDerivedBot({ userId: user.id, name: 'Helper', systemPrompt: 'Helper 2' });

      const { bot: unlistedActiveBot } = await repo.createDerivedBot({
        userId: user.id,
        name: 'Unlisted Observer',
        systemPrompt: 'Not in bundle.',
      });
      const { bot: unlistedArchivedBot } = await repo.createDerivedBot({
        userId: user.id,
        name: 'Archived Observer',
        systemPrompt: 'Archived.',
      });

      const sharedSkill = await repo.createSkill({
        userId: user.id,
        name: 'Shared Playbook',
        slug: 'shared-playbook',
        description: 'v1',
        content: '# v1 content',
        mountBotIds: [uniqueBot.id, unlistedActiveBot.id, unlistedArchivedBot.id],
      });
      const oldOnlySkill = await repo.createSkill({
        userId: user.id,
        name: 'Old Skill',
        slug: 'old-skill',
        description: 'Will be unmounted',
        content: '# Old',
        mountBotIds: [uniqueBot.id],
      });
      await repo.setBotArchived(unlistedArchivedBot.id, user.id, true);

      const conn = await createHttpConnector(
        repo,
        user.id,
        'linear',
        'Linear',
        'https://linear.example.com/mcp',
      );
      const sec = await repo.createSecret({
        userId: user.id,
        name: 'LINEAR_KEY',
        description: 'Linear secret',
        encryptedValue: 'enc-sec',
        targetScope: 'both',
      });
      await repo.setBotConnectors(uniqueBot.id, user.id, [conn.id]);
      await repo.setBotSecrets(uniqueBot.id, user.id, [sec.id]);

      const squad = await repo.createGroup({
        userId: user.id,
        name: 'Core Squad',
        description: 'Old group desc',
        memberBotIds: [defaultBot.id],
      });

      const preservedHash = 'a'.repeat(64);
      const webhookRoutine = await repo.createRoutine({
        userId: user.id,
        name: 'Alert Hook',
        prompt: 'Old webhook prompt',
        target: { type: 'bot', id: uniqueBot.id },
        trigger: { kind: 'webhook', tokenPrefix: 'rtk_orig1234' },
        webhookTokenHash: preservedHash,
        enabled: true,
        nextRunAt: null,
      });
      const transitionRoutine = await repo.createRoutine({
        userId: user.id,
        name: 'Release Trigger',
        prompt: 'Old cron prompt',
        target: { type: 'bot', id: uniqueBot.id },
        trigger: { kind: 'schedule', scheduleKind: 'cron', cron: '0 8 * * *', timezone: 'UTC' },
        enabled: true,
        nextRunAt: new Date('2026-06-02T08:00:00.000Z'),
      });
      const pastOnceRoutine = await repo.createRoutine({
        userId: user.id,
        name: 'Retro Reminder',
        prompt: 'Old once prompt',
        target: { type: 'bot', id: uniqueBot.id },
        trigger: { kind: 'schedule', scheduleKind: 'once', runAt: '2026-07-01T10:00:00.000Z', timezone: 'UTC' },
        enabled: true,
        nextRunAt: new Date('2026-07-01T10:00:00.000Z'),
      });

      const bundle = makeBundle({
        bots: [
          makePortableBot({
            key: 'default',
            name: 'Prime Renamed',
            description: 'Updated default',
            avatar: 'sparkles',
            systemPrompt: 'New default prompt.',
            isDefault: true,
            executionEnabled: true,
            webSearchEnabled: true,
            targetPreference: 'cloud_only',
            modelTier: 'balanced',
            maxSteps: 30,
            maxSpendUsd: 1.5,
          }),
          makePortableBot({
            key: 'analyst',
            name: 'analyst',
            description: 'Updated analyst',
            avatar: 'cpu',
            systemPrompt: 'Updated analyst prompt.',
            webSearchEnabled: true,
            modelTier: 'deep',
            maxSteps: 60,
            maxSpendUsd: 3.0,
            skillSlugs: ['shared-playbook', 'new-skill'],
          }),
          makePortableBot({
            key: 'helper',
            name: 'Helper',
            description: 'Fallback create',
            systemPrompt: 'Ambiguous fallback.',
          }),
        ],
        skills: [
          { slug: 'shared-playbook', name: 'Shared Playbook v2', description: 'v2', content: '# v2 updated content' },
          { slug: 'new-skill', name: 'New Skill', description: 'Added in merge', content: '# New skill body' },
        ],
        groups: [
          { key: 'core', name: 'Core Squad', description: 'Updated group desc', memberBots: ['default', 'analyst'] },
        ],
        routines: [
          { name: 'Alert Hook', prompt: 'Updated webhook prompt', target: { type: 'bot', key: 'analyst' }, trigger: { kind: 'webhook' } },
          { name: 'Release Trigger', prompt: 'Switched to webhook', target: { type: 'bot', key: 'analyst' }, trigger: { kind: 'webhook' } },
          {
            name: 'Retro Reminder',
            prompt: 'Past once timestamp',
            target: { type: 'bot', key: 'analyst' },
            trigger: { kind: 'schedule', scheduleKind: 'once', runAt: '2026-05-01T10:00:00.000Z', timezone: 'UTC' },
          },
        ],
      });

      const applied = await repo.applyWorkspaceBundle(user.id, {
        bundle,
        mode: 'merge',
        now: new Date('2026-06-01T12:00:00.000Z'),
      });

      expect(ImportApplyResultSchema.safeParse(applied.result).success).toBe(true);
      expect(applied.updatedBotIds).toEqual([defaultBot.id, uniqueBot.id]);
      expect(applied.createdBotIds).toHaveLength(1);
      expect(applied.updatedSkillIds).toEqual([sharedSkill.id]);
      expect(applied.createdSkillIds).toHaveLength(1);
      expect(applied.updatedGroupIds).toEqual([squad.id]);
      expect(applied.updatedRoutineIds).toEqual([
        webhookRoutine.id,
        transitionRoutine.id,
        pastOnceRoutine.id,
      ]);

      // Includes active Bot mounting in-place modified Skill even though unlisted; excludes archived Bot
      expect(applied.affectedBotIdsForLeaseRelease).toEqual(
        [defaultBot.id, uniqueBot.id, unlistedActiveBot.id].sort(),
      );

      const updatedDefault = await repo.findBotRecordByIdForUser(defaultBot.id, user.id);
      expect(updatedDefault?.isDefault).toBe(true);
      expect(updatedDefault?.name).toBe('Prime Renamed');
      expect(updatedDefault?.memoryNotes).toBe('PRIVATE DEFAULT MEMORY');
      expect(updatedDefault?.preferredMachineId).toBe('machine-default-01');
      expect(updatedDefault?.sdkSessionId).toBe('sdk-default-preserve');

      const updatedAnalyst = await repo.findBotRecordByIdForUser(uniqueBot.id, user.id);
      expect(updatedAnalyst?.systemPrompt).toBe('Updated analyst prompt.');
      expect(updatedAnalyst?.memoryNotes).toBe('PRIVATE ANALYST MEMORY');
      expect(updatedAnalyst?.preferredMachineId).toBe('machine-analyst-02');
      expect(updatedAnalyst?.sdkSessionId).toBe('sdk-analyst-preserve');
      expect(updatedAnalyst?.connectorIds).toEqual([conn.id]);
      expect(updatedAnalyst?.secretIds).toEqual([sec.id]);
      expect(updatedAnalyst?.skillIds.sort()).toEqual(
        [sharedSkill.id, applied.createdSkillIds[0]!].sort(),
      );
      expect(updatedAnalyst?.skillIds).not.toContain(oldOnlySkill.id);

      const fallbackBot = await repo.findBotByIdForUser(applied.createdBotIds[0]!, user.id);
      expect(fallbackBot?.name).toBe('Helper (Copy)');
      expect(applied.result.warnings.some((w) => w.code === 'ambiguous_match')).toBe(true);

      const updatedGroup = await repo.findGroupByIdForUser(squad.id, user.id);
      expect(updatedGroup?.description).toBe('Updated group desc');
      expect(updatedGroup?.memberBotIds).toEqual([defaultBot.id, uniqueBot.id]);

      const r1 = await repo.findRoutineByIdForUser(webhookRoutine.id, user.id);
      expect(r1?.prompt).toBe('Updated webhook prompt');
      expect(r1?.enabled).toBe(true);
      expect(r1?.webhookTokenHash).toBe(preservedHash);
      expect(r1?.trigger).toEqual({ kind: 'webhook', tokenPrefix: 'rtk_orig1234' });

      const r2 = await repo.findRoutineByIdForUser(transitionRoutine.id, user.id);
      expect(r2?.enabled).toBe(false);
      expect(r2?.nextRunAt).toBeNull();
      expect(r2?.trigger.kind).toBe('webhook');
      expect(r2?.webhookTokenHash).toMatch(/^[a-f0-9]{64}$/);
      expect(applied.result.webhookChecklist).toEqual([
        {
          routineName: 'Release Trigger',
          routineId: transitionRoutine.id,
          targetName: 'analyst',
          reason: 'schedule_to_webhook',
        },
      ]);

      const r3 = await repo.findRoutineByIdForUser(pastOnceRoutine.id, user.id);
      expect(r3?.enabled).toBe(false);
      expect(r3?.nextRunAt).toBeNull();
      expect(applied.result.warnings.some((w) => w.code === 'past_once_disabled')).toBe(true);
    });

    it('rolls back all-or-nothing on MAX_SKILLS_PER_USER, MAX_SKILLS_PER_BOT, secret-guard failure, and invalid routine schedule', async () => {
      const repo = makeRepo();
      const { user } = await createUser(repo, 'rollback', 'Atomic');

      // 1) Secret-guard failure leaves zero partial rows
      const syntheticApiKey = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz1234567890'].join('-');
      const secretBundle = makeBundle({
        bots: [makePortableBot({ key: 'clean-bot', name: 'Clean Bot', skillSlugs: ['leaky-skill'] })],
        skills: [{ slug: 'leaky-skill', name: 'Leaky Skill', description: '', content: `Use token ${syntheticApiKey}` }],
        groups: [{ key: 'g1', name: 'Rollback Group', description: '', memberBots: ['clean-bot'] }],
      });
      await expect(
        repo.applyWorkspaceBundle(user.id, { bundle: secretBundle, mode: 'clone' }),
      ).rejects.toThrow(PortabilitySecretBlockedError);
      expect(await repo.listBotsByUserId(user.id)).toHaveLength(1);
      expect(await repo.listSkillsByUserId(user.id)).toHaveLength(0);
      expect(await repo.listGroupsByUserId(user.id)).toHaveLength(0);

      // 2) MAX_SKILLS_PER_BOT exceeded leaves zero partial writes
      const overBotSlugs = Array.from({ length: MAX_SKILLS_PER_BOT + 1 }, (_, i) => `bot-skill-${i}`);
      const overBotBundle = makeBundle({
        bots: [makePortableBot({ key: 'greedy-bot', name: 'Greedy Bot', skillSlugs: overBotSlugs })],
        skills: overBotSlugs.map((slug) => ({ slug, name: slug, description: '', content: `# ${slug}` })),
      });
      await expect(
        repo.applyWorkspaceBundle(user.id, { bundle: overBotBundle, mode: 'clone' }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PortabilityImportBlockedError &&
          err.limitErrors.some((e) => e.code === 'max_skills_per_bot'),
      );
      expect(await repo.listBotsByUserId(user.id)).toHaveLength(1);
      expect(await repo.listSkillsByUserId(user.id)).toHaveLength(0);

      // 3) Invalid routine cron leaves zero partial writes
      const badCronBundle = makeBundle({
        bots: [makePortableBot({ key: 'b1', name: 'Cron Bot' })],
        routines: [
          {
            name: 'Too Frequent',
            prompt: 'Run every minute.',
            target: { type: 'bot', key: 'b1' },
            trigger: { kind: 'schedule', scheduleKind: 'cron', cron: '* * * * *', timezone: 'UTC' },
          },
        ],
      });
      await expect(
        repo.applyWorkspaceBundle(user.id, { bundle: badCronBundle, mode: 'clone' }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PortabilityImportBlockedError &&
          err.validationErrors.some((e) => e.code === 'invalid_cron'),
      );
      expect(await repo.listBotsByUserId(user.id)).toHaveLength(1);
      expect(await repo.listRoutinesByUserId(user.id)).toHaveLength(0);

      // 4) MAX_SKILLS_PER_USER exceeded leaves zero partial writes
      for (let i = 0; i < MAX_SKILLS_PER_USER - 1; i += 1) {
        await repo.createSkill({
          userId: user.id,
          name: `Preexisting ${i}`,
          slug: `preexisting-${i}`,
          description: '',
          content: `# ${i}`,
        });
      }
      const overUserBundle = makeBundle({
        bots: [makePortableBot({ key: 'overflow-bot', name: 'Overflow Bot', skillSlugs: ['extra-1', 'extra-2'] })],
        skills: [
          { slug: 'extra-1', name: 'Extra 1', description: '', content: '# 1' },
          { slug: 'extra-2', name: 'Extra 2', description: '', content: '# 2' },
        ],
      });
      await expect(
        repo.applyWorkspaceBundle(user.id, { bundle: overUserBundle, mode: 'clone' }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PortabilityImportBlockedError &&
          err.limitErrors.some((e) => e.code === 'max_skills_per_user'),
      );
      expect(await repo.listBotsByUserId(user.id)).toHaveLength(1);
      expect(await repo.listSkillsByUserId(user.id)).toHaveLength(MAX_SKILLS_PER_USER - 1);
    });

    it('serializes concurrent clone imports with distinct collision-safe names and skill slugs', async () => {
      const repo = makeRepo();
      const { user } = await createUser(repo, 'concurrent', 'Concurrent');

      const bundle = makeBundle({
        scope: 'bot',
        bots: [makePortableBot({ key: 'writer', name: 'Writer', skillSlugs: ['style-guide'] })],
        skills: [{ slug: 'style-guide', name: 'Style Guide', description: '', content: '# Style Guide\nBe concise.' }],
      });

      const [first, second] = await Promise.all([
        repo.applyWorkspaceBundle(user.id, { bundle, mode: 'clone' }),
        repo.applyWorkspaceBundle(user.id, { bundle, mode: 'clone' }),
      ]);

      expect([first.result.bots[0]!.targetName, second.result.bots[0]!.targetName].sort()).toEqual([
        'Writer',
        'Writer (Copy)',
      ]);
      expect([first.result.skills[0]!.targetSlug, second.result.skills[0]!.targetSlug].sort()).toEqual([
        'style-guide',
        'style-guide-2',
      ]);
      expect(await repo.listBotsByUserId(user.id)).toHaveLength(3);
      expect(await repo.listSkillsByUserId(user.id)).toHaveLength(2);
    });
  },
);
