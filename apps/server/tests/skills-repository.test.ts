import { randomUUID } from 'node:crypto';
import {
  MAX_SKILLS_PER_BOT,
  MAX_SKILLS_PER_USER,
  SKILL_CONTENT_MAX_BYTES,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import {
  DuplicateSkillSlugError,
  SkillLimitExceededError,
  SkillValidationError,
  type BotsRepository,
} from '../src/repositories/types.js';

const mysqlTestUrl = process.env.BOTS_TEST_MYSQL_URL;
const repoBackends: Array<{
  label: string;
  createRepo: () => BotsRepository;
}> = [
  { label: 'InMemoryBotsRepository', createRepo: () => new InMemoryBotsRepository() },
  ...(mysqlTestUrl
    ? [
        {
          label: 'MySqlBotsRepository',
          createRepo: () => new MySqlBotsRepository(mysqlTestUrl),
        },
      ]
    : []),
];

describe.each(repoBackends)('Skills Repository Parity ($label)', ({ createRepo }) => {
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

  it('supports CRUD, cross-user isolation, active slug uniqueness, and slug reuse after soft-delete', async () => {
    const repo = makeRepo();
    const { user: alice, defaultBot: aliceBot } =
      await repo.createUserWithDefaultBot({
        email: `alice-${randomUUID()}@bots.local`,
        passwordHash: 'hash',
        displayName: 'Alice',
      });
    const { user: bob, defaultBot: bobBot } =
      await repo.createUserWithDefaultBot({
        email: `bob-${randomUUID()}@bots.local`,
        passwordHash: 'hash',
        displayName: 'Bob',
      });

    expect(aliceBot.skillIds).toEqual([]);

    // Create & mount onto Alice's default bot
    const created = await repo.createSkill({
      userId: alice.id,
      name: 'Code Review',
      slug: 'code-review',
      description: 'Review pull requests carefully',
      content: '# Code Review\n1. Check tests\n2. Check types',
      mountBotIds: [aliceBot.id],
    });
    expect(created.slug).toBe('code-review');
    expect(created.mountedBotIds).toEqual([aliceBot.id]);

    // Same slug allowed for another user (Bob)
    const bobSkill = await repo.createSkill({
      userId: bob.id,
      name: 'Bob Code Review',
      slug: 'code-review',
      description: 'Bob review checklist',
      content: '# Bob Checklist',
    });
    expect(bobSkill.slug).toBe('code-review');
    expect(bobSkill.mountedBotIds).toEqual([]);

    // Cross-user isolation
    expect(await repo.findSkillByIdForUser(created.id, bob.id)).toBeNull();
    expect(await repo.updateSkill(created.id, bob.id, { name: 'Hijack' })).toBeNull();
    expect(await repo.deleteSkill(created.id, bob.id)).toEqual({
      deleted: false,
      affectedBotIds: [],
    });
    const bobMountForeign = await repo.setBotSkills(bobBot.id, bob.id, [created.id]);
    expect(bobMountForeign?.skillIds).toEqual([]);

    // Duplicate active slug rejected on create and update
    await expect(
      repo.createSkill({
        userId: alice.id,
        name: 'Dup Review',
        slug: 'code-review',
        description: 'Duplicate',
        content: '# Dup',
      }),
    ).rejects.toThrow(DuplicateSkillSlugError);

    const second = await repo.createSkill({
      userId: alice.id,
      name: 'Release Notes',
      slug: 'release-notes',
      description: 'Draft release notes',
      content: '# Release Notes',
    });
    await expect(
      repo.updateSkill(second.id, alice.id, { slug: 'code-review' }),
    ).rejects.toThrow(DuplicateSkillSlugError);

    // Update advances updatedAt and persists fields
    const updated = await repo.updateSkill(created.id, alice.id, {
      name: 'Code Review v2',
      description: 'Updated description',
      content: '# Code Review v2\nCheck edge cases',
    });
    expect(updated?.name).toBe('Code Review v2');
    expect(updated?.mountedBotIds).toEqual([aliceBot.id]);
    expect(updated!.updatedAt > created.updatedAt).toBe(true);

    // Lookup by id, slug, and listByIds
    expect((await repo.findSkillBySlugForUser('code-review', alice.id))?.id).toBe(
      created.id,
    );
    expect((await repo.listSkillsByIds(alice.id, [created.id, bobSkill.id])).map((s) => s.id)).toEqual([
      created.id,
    ]);

    // Soft-delete cascades unmount & returns affectedBotIds
    const delResult = await repo.deleteSkill(created.id, alice.id);
    expect(delResult).toEqual({
      deleted: true,
      affectedBotIds: [aliceBot.id],
    });
    expect(await repo.findSkillByIdForUser(created.id, alice.id)).toBeNull();
    expect((await repo.findBotByIdForUser(aliceBot.id, alice.id))?.skillIds).toEqual([]);

    // Slug can be reused after soft-delete
    const recreated = await repo.createSkill({
      userId: alice.id,
      name: 'Code Review Reborn',
      slug: 'code-review',
      description: 'Fresh playbook',
      content: '# Fresh',
    });
    expect(recreated.id).not.toBe(created.id);
    expect(recreated.slug).toBe('code-review');
  });

  it('enforces field validation guardrails (slug, name, description, 32 KB UTF-8 content)', async () => {
    const repo = makeRepo();
    const { user } = await repo.createUserWithDefaultBot({
      email: `val-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Validator',
    });

    await expect(
      repo.createSkill({
        userId: user.id,
        name: 'Bad Slug',
        slug: '../escape',
        description: 'ok',
        content: '# ok',
      }),
    ).rejects.toThrow(SkillValidationError);

    await expect(
      repo.createSkill({
        userId: user.id,
        name: 'x'.repeat(101),
        slug: 'long-name',
        description: 'ok',
        content: '# ok',
      }),
    ).rejects.toThrow(SkillValidationError);

    await expect(
      repo.createSkill({
        userId: user.id,
        name: 'Long Desc',
        slug: 'long-desc',
        description: 'd'.repeat(501),
        content: '# ok',
      }),
    ).rejects.toThrow(SkillValidationError);

    const oversizedUtf8 = '技'.repeat(Math.floor(SKILL_CONTENT_MAX_BYTES / 3) + 1);
    await expect(
      repo.createSkill({
        userId: user.id,
        name: 'Huge Content',
        slug: 'huge-content',
        description: 'ok',
        content: oversizedUtf8,
      }),
    ).rejects.toThrow(SkillValidationError);

    await expect(
      repo.createSkill({
        userId: user.id,
        name: 'Empty Content',
        slug: 'empty-content',
        description: 'ok',
        content: '   ',
      }),
    ).rejects.toThrow(SkillValidationError);
  });

  it('enforces 100 active skills per user and 20 mounted skills per Bot', async () => {
    const repo = makeRepo();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: `limits-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Limiter',
    });

    const createdIds: string[] = [];
    for (let i = 0; i < MAX_SKILLS_PER_USER; i += 1) {
      const skill = await repo.createSkill({
        userId: user.id,
        name: `Skill ${i}`,
        slug: `skill-${i}`,
        description: `Desc ${i}`,
        content: `# Skill ${i}`,
      });
      createdIds.push(skill.id);
    }

    // 101st active skill rejected
    await expect(
      repo.createSkill({
        userId: user.id,
        name: 'Skill 100',
        slug: 'skill-100',
        description: 'Over limit',
        content: '# Over limit',
      }),
    ).rejects.toThrow(SkillLimitExceededError);

    // 20 mounted skills allowed; 21st rejected
    const first20 = createdIds.slice(0, MAX_SKILLS_PER_BOT);
    const mountedBot = await repo.setBotSkills(defaultBot.id, user.id, first20);
    expect(mountedBot?.skillIds).toHaveLength(MAX_SKILLS_PER_BOT);

    await expect(
      repo.setBotSkills(defaultBot.id, user.id, createdIds.slice(0, MAX_SKILLS_PER_BOT + 1)),
    ).rejects.toThrow(SkillLimitExceededError);

    // Deleting one active skill frees capacity for a new skill, but mounting onto full bot still fails
    await repo.deleteSkill(createdIds[99]!, user.id);
    await expect(
      repo.createSkill({
        userId: user.id,
        name: 'Mount On Full Bot',
        slug: 'mount-full-bot',
        description: 'Should fail bot mount limit',
        content: '# Full',
        mountBotIds: [defaultBot.id],
      }),
    ).rejects.toThrow(SkillLimitExceededError);

    const replacement = await repo.createSkill({
      userId: user.id,
      name: 'Replacement Skill',
      slug: 'replacement-skill',
      description: 'Fits after delete',
      content: '# Fits',
    });
    expect(replacement.slug).toBe('replacement-skill');
  });

  it('unmounts skills on Bot delete and resetBotToDefaults while keeping user-owned Skill records intact', async () => {
    const repo = makeRepo();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: `lifecycle-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Lifecycle',
    });
    const { bot: specialist } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Specialist',
      systemPrompt: 'Help with reviews',
    });

    const skill = await repo.createSkill({
      userId: user.id,
      name: 'PR Checklist',
      slug: 'pr-checklist',
      description: 'Verify PRs',
      content: '# PR Checklist',
      mountBotIds: [defaultBot.id, specialist.id],
    });
    expect(skill.mountedBotIds.sort()).toEqual([defaultBot.id, specialist.id].sort());

    // Mutating returned arrays must not corrupt repository state (CODING_STANDARDS §3)
    skill.mountedBotIds.push('mutated-id');
    const reread = await repo.findSkillByIdForUser(skill.id, user.id);
    expect(reread?.mountedBotIds).not.toContain('mutated-id');

    // Deleting derived Bot removes its join row but keeps Skill intact
    expect(await repo.deleteBot(specialist.id, user.id)).toBe(true);
    const afterBotDelete = await repo.findSkillByIdForUser(skill.id, user.id);
    expect(afterBotDelete).not.toBeNull();
    expect(afterBotDelete?.mountedBotIds).toEqual([defaultBot.id]);

    // Resetting default Bot unmounts all its skills without deleting the Skill record
    const resetBot = await repo.resetBotToDefaults(defaultBot.id, user.id);
    expect(resetBot?.skillIds).toEqual([]);
    const afterReset = await repo.findSkillByIdForUser(skill.id, user.id);
    expect(afterReset).not.toBeNull();
    expect(afterReset?.mountedBotIds).toEqual([]);
  });
});
