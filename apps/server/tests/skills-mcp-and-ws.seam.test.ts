import { describe, expect, it, vi } from 'vitest';
import {
  SELF_CONFIG_ALLOWED_MCP_TOOLS,
  createSelfConfigToolDispatcher,
} from '../src/mcp/self-config-mcp.js';
import { buildBotSystemPrompt } from '../src/orchestrator/system-prompt.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';

describe('Skill Self-Configuration MCP tools', () => {
  async function setup() {
    const repository = new InMemoryBotsRepository();
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: 'skill-owner@example.com',
      passwordHash: 'hash',
      displayName: 'Skill Owner',
    });
    const derived = await repository.createDerivedBot({
      userId: user.id,
      name: 'Reviewer',
      systemPrompt: 'Review code carefully.',
    });
    const other = await repository.createUserWithDefaultBot({
      email: 'other-user@example.com',
      passwordHash: 'hash',
      displayName: 'Other User',
    });

    const registry = new WsConnectionRegistry();
    const broadcasts: Array<{ userId: string; event: string; payload: unknown }> =
      [];
    vi.spyOn(registry, 'broadcastToUser').mockImplementation(
      (userId, event, payload) => {
        broadcasts.push({ userId, event, payload });
        return 1;
      },
    );
    const mutatedBotIds: string[] = [];
    let continuationRequested = 0;

    const dispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository,
      registry,
      onBotMutated: (botId) => {
        mutatedBotIds.push(botId);
      },
      onContinuationRequested: () => {
        continuationRequested += 1;
      },
    });

    return {
      repository,
      user,
      defaultBot,
      derivedBot: derived.bot,
      otherUser: other.user,
      otherBot: other.defaultBot,
      registry,
      broadcasts,
      mutatedBotIds,
      getContinuationCount: () => continuationRequested,
      dispatcher,
    };
  }

  it('registers all 5 skill management tools in SELF_CONFIG_ALLOWED_MCP_TOOLS', () => {
    for (const toolName of [
      'list_skills',
      'create_skill',
      'update_skill',
      'delete_skill',
      'set_bot_skills',
    ]) {
      expect(SELF_CONFIG_ALLOWED_MCP_TOOLS).toContain(
        `mcp__self_config__${toolName}`,
      );
    }
  });

  it('create_skill auto-generates kebab-case slug, defaults mount to current Bot, supports explicit [] unmounted, enforces ownership, and lists with/without content', async () => {
    const {
      user,
      defaultBot,
      otherBot,
      broadcasts,
      mutatedBotIds,
      getContinuationCount,
      dispatcher,
    } = await setup();

    // 1. Auto-slug from ASCII name + default mount to [currentBotId] + continueAfterApply
    const created1 = await dispatcher.invoke('create_skill', {
      name: 'PR Code Review!',
      description: 'Structured pull request review checklist',
      content: '# PR Review\n\n1. Check correctness\n2. Check tests',
      continueAfterApply: true,
    });
    expect(created1.ok).toBe(true);
    expect(created1.code).toBe('SKILL_CREATED');
    const skill1 = (created1.data as { skill: { id: string; slug: string; mountedBotIds: string[] } }).skill;
    expect(skill1.slug).toBe('pr-code-review');
    expect(skill1.mountedBotIds).toEqual([defaultBot.id]);
    expect(mutatedBotIds).toEqual([defaultBot.id]);
    expect(getContinuationCount()).toBe(1);
    expect(broadcasts.map((b) => b.event)).toEqual([
      'skills.updated',
      'bots.updated',
    ]);
    expect(broadcasts[0]!.userId).toBe(user.id);

    // 2. Auto-slug handles non-ASCII name + explicit mountBotIds: [] creates unmounted without bots.updated
    broadcasts.length = 0;
    mutatedBotIds.length = 0;
    const created2 = await dispatcher.invoke('create_skill', {
      name: '周报整理流程',
      description: '整理每周进展并提炼风险',
      content: '# 周报\n\n- 汇总提交',
      mountBotIds: [],
    });
    expect(created2.ok).toBe(true);
    const skill2 = (created2.data as { skill: { id: string; slug: string; mountedBotIds: string[] } }).skill;
    expect(skill2.slug).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
    expect(skill2.mountedBotIds).toEqual([]);
    expect(mutatedBotIds).toEqual([]);
    expect(broadcasts.map((b) => b.event)).toEqual(['skills.updated']);

    // 3. Auto-slug collision avoidance when slug omitted vs conflict when explicit slug duplicates
    const createdAutoCollision = await dispatcher.invoke('create_skill', {
      name: 'PR Code Review!',
      description: 'Second variant',
      content: '# Variant 2',
      mountBotIds: [],
    });
    expect(createdAutoCollision.ok).toBe(true);
    const skill3 = (createdAutoCollision.data as { skill: { slug: string } }).skill;
    expect(skill3.slug).not.toBe('pr-code-review');
    expect(skill3.slug).toMatch(/^pr-code-review-[a-z0-9-]+$/);

    const dupExplicit = await dispatcher.invoke('create_skill', {
      name: 'Another Name',
      slug: 'pr-code-review',
      description: 'Duplicate explicit slug',
      content: '# Dup',
    });
    expect(dupExplicit.ok).toBe(false);
    expect(dupExplicit.code).toBe('CONFLICT');

    // 4. Rejects foreign mountBotIds (ownership check)
    const foreignMount = await dispatcher.invoke('create_skill', {
      name: 'Hijack Attempt',
      description: 'Should fail',
      content: '# Nope',
      mountBotIds: [otherBot.id],
    });
    expect(foreignMount.ok).toBe(false);
    expect(foreignMount.code).toBe('BOT_NOT_FOUND');

    // 5. list_skills: metadata-only by default, includeContent: true returns full Markdown, supports skillId and slug filter
    const listedAll = await dispatcher.invoke('list_skills', {});
    expect(listedAll.ok).toBe(true);
    expect(listedAll.code).toBe('SKILLS_LISTED');
    const allSkills = (listedAll.data as { skills: Array<Record<string, unknown>> }).skills;
    expect(allSkills).toHaveLength(3);
    expect(allSkills[0]).toMatchObject({
      id: skill1.id,
      slug: 'pr-code-review',
      name: 'PR Code Review!',
      description: 'Structured pull request review checklist',
      mountedBotIds: [defaultBot.id],
    });
    expect(allSkills[0]!.updatedAt).toBeTypeOf('string');
    expect('content' in allSkills[0]!).toBe(false);

    const bySlugWithContent = await dispatcher.invoke('list_skills', {
      slug: skill2.slug,
      includeContent: true,
    });
    expect(bySlugWithContent.ok).toBe(true);
    const slugSkills = (bySlugWithContent.data as { skills: Array<Record<string, unknown>> }).skills;
    expect(slugSkills).toHaveLength(1);
    expect(slugSkills[0]!.id).toBe(skill2.id);
    expect(slugSkills[0]!.content).toBe('# 周报\n\n- 汇总提交');

    const byIdWithContent = await dispatcher.invoke('list_skills', {
      skillId: skill1.id,
      includeContent: true,
    });
    expect(byIdWithContent.ok).toBe(true);
    const idSkills = (byIdWithContent.data as { skills: Array<Record<string, unknown>> }).skills;
    expect(idSkills).toHaveLength(1);
    expect(idSkills[0]!.content).toContain('Check correctness');

    const missingSkill = await dispatcher.invoke('list_skills', {
      skillId: 'does-not-exist',
    });
    expect(missingSkill.ok).toBe(false);
    expect(missingSkill.code).toBe('SKILL_NOT_FOUND');
  });

  it('update_skill validates patches, handles slug conflicts & ownership, and notifies all mounted Bots before broadcasting', async () => {
    const {
      repository,
      user,
      defaultBot,
      derivedBot,
      otherUser,
      registry,
      dispatcher,
    } = await setup();

    const s1 = await repository.createSkill({
      userId: user.id,
      name: 'Release Checklist',
      slug: 'release-checklist',
      description: 'Original desc',
      content: '# Original',
      mountBotIds: [defaultBot.id, derivedBot.id],
    });
    await repository.createSkill({
      userId: user.id,
      name: 'Other Skill',
      slug: 'other-skill',
      description: 'Other',
      content: '# Other',
      mountBotIds: [],
    });
    const foreignSkill = await repository.createSkill({
      userId: otherUser.id,
      name: 'Foreign Skill',
      slug: 'foreign-skill',
      description: 'Foreign',
      content: '# Foreign',
    });

    // Empty patch rejected
    const emptyPatch = await dispatcher.invoke('update_skill', {
      skillId: s1.id,
    });
    expect(emptyPatch.ok).toBe(false);
    expect(emptyPatch.code).toBe('VALIDATION_ERROR');

    // Duplicate slug conflict rejected
    const conflict = await dispatcher.invoke('update_skill', {
      skillId: s1.id,
      slug: 'other-skill',
    });
    expect(conflict.ok).toBe(false);
    expect(conflict.code).toBe('CONFLICT');

    // Foreign skill rejected
    const foreignUpdate = await dispatcher.invoke('update_skill', {
      skillId: foreignSkill.id,
      name: 'Hijacked',
    });
    expect(foreignUpdate.ok).toBe(false);
    expect(foreignUpdate.code).toBe('SKILL_NOT_FOUND');

    // Verify State-before-Broadcast ordering: onBotMutated runs before skills.updated
    const eventsOrder: string[] = [];
    vi.spyOn(registry, 'broadcastToUser').mockImplementation((_u, event) => {
      eventsOrder.push(`broadcast:${event}`);
      return 1;
    });
    let continued = false;
    const orderedDispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository,
      registry,
      onBotMutated: async (botId) => {
        eventsOrder.push(`mutated:${botId}`);
      },
      onContinuationRequested: () => {
        continued = true;
      },
    });

    const updated = await orderedDispatcher.invoke('update_skill', {
      skillId: s1.id,
      description: 'Updated desc',
      content: '# Updated v2',
      continueAfterApply: true,
    });
    expect(updated.ok).toBe(true);
    expect(updated.code).toBe('SKILL_UPDATED');
    expect(continued).toBe(true);
    expect(eventsOrder).toEqual([
      `mutated:${defaultBot.id}`,
      `mutated:${derivedBot.id}`,
      'broadcast:skills.updated',
    ]);
    const persisted = await repository.findSkillByIdForUser(s1.id, user.id);
    expect(persisted?.description).toBe('Updated desc');
    expect(persisted?.content).toBe('# Updated v2');
  });

  it('set_bot_skills supports cross-Bot mounting, continueAfterApply, ownership validation, and dual broadcast', async () => {
    const {
      repository,
      user,
      defaultBot,
      derivedBot,
      otherUser,
      otherBot,
      broadcasts,
      mutatedBotIds,
      getContinuationCount,
      dispatcher,
    } = await setup();

    const s1 = await repository.createSkill({
      userId: user.id,
      name: 'Lint Flow',
      slug: 'lint-flow',
      description: 'Linting steps',
      content: '# Lint',
      mountBotIds: [],
    });
    const foreignSkill = await repository.createSkill({
      userId: otherUser.id,
      name: 'Foreign',
      slug: 'foreign',
      description: 'Not ours',
      content: '# Foreign',
    });

    // Reject foreign botId
    const badBot = await dispatcher.invoke('set_bot_skills', {
      botId: otherBot.id,
      skillIds: [s1.id],
    });
    expect(badBot.ok).toBe(false);
    expect(badBot.code).toBe('BOT_NOT_FOUND');

    // Reject foreign skillId
    const badSkill = await dispatcher.invoke('set_bot_skills', {
      botId: derivedBot.id,
      skillIds: [foreignSkill.id],
    });
    expect(badSkill.ok).toBe(false);
    expect(badSkill.code).toBe('SKILL_NOT_FOUND');

    // Cross-Bot mount with continueAfterApply
    const mounted = await dispatcher.invoke('set_bot_skills', {
      botId: derivedBot.id,
      skillIds: [s1.id],
      continueAfterApply: true,
    });
    expect(mounted.ok).toBe(true);
    expect(mounted.code).toBe('BOT_SKILLS_UPDATED');
    expect(mutatedBotIds).toEqual([derivedBot.id]);
    expect(getContinuationCount()).toBe(1);
    expect(broadcasts.map((b) => b.event)).toEqual([
      'bots.updated',
      'skills.updated',
    ]);
    const refreshedDerived = await repository.findBotByIdForUser(
      derivedBot.id,
      user.id,
    );
    expect(refreshedDerived?.skillIds).toEqual([s1.id]);
    expect(
      (await repository.findBotByIdForUser(defaultBot.id, user.id))?.skillIds,
    ).toEqual([]);
  });

  it('delete_skill enforces userConfirmed guard, ownership, cascade unmount, and state-before-broadcast ordering', async () => {
    const {
      repository,
      user,
      defaultBot,
      derivedBot,
      otherUser,
      registry,
      dispatcher,
    } = await setup();

    const s1 = await repository.createSkill({
      userId: user.id,
      name: 'Deploy Flow',
      slug: 'deploy-flow',
      description: 'Deploy',
      content: '# Deploy',
      mountBotIds: [defaultBot.id, derivedBot.id],
    });
    const foreignSkill = await repository.createSkill({
      userId: otherUser.id,
      name: 'Other Deploy',
      slug: 'other-deploy',
      description: 'Other',
      content: '# Other',
    });

    const unconfirmed = await dispatcher.invoke('delete_skill', {
      skillId: s1.id,
      userConfirmed: false,
    });
    expect(unconfirmed.ok).toBe(false);
    expect(unconfirmed.code).toBe('USER_CONFIRMATION_REQUIRED');

    const foreignDelete = await dispatcher.invoke('delete_skill', {
      skillId: foreignSkill.id,
      userConfirmed: true,
    });
    expect(foreignDelete.ok).toBe(false);
    expect(foreignDelete.code).toBe('SKILL_NOT_FOUND');

    const order: string[] = [];
    vi.spyOn(registry, 'broadcastToUser').mockImplementation((_u, event) => {
      order.push(`broadcast:${event}`);
      return 1;
    });
    const orderedDispatcher = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository,
      registry,
      onBotMutated: async (botId) => {
        // Confirm DB already deleted/unmounted before lease drop & broadcast
        expect(await repository.findSkillByIdForUser(s1.id, user.id)).toBeNull();
        order.push(`mutated:${botId}`);
      },
    });

    const deleted = await orderedDispatcher.invoke('delete_skill', {
      skillId: s1.id,
      userConfirmed: true,
    });
    expect(deleted.ok).toBe(true);
    expect(deleted.code).toBe('SKILL_DELETED');
    expect(order).toEqual([
      `mutated:${defaultBot.id}`,
      `mutated:${derivedBot.id}`,
      'broadcast:skills.updated',
      'broadcast:bots.updated',
    ]);
    expect(
      (await repository.findBotByIdForUser(defaultBot.id, user.id))?.skillIds,
    ).toEqual([]);
    expect(
      (await repository.findBotByIdForUser(derivedBot.id, user.id))?.skillIds,
    ).toEqual([]);
  });

  it('reset_self_bot and delete_bot unmount skills, emit skills.updated, and preserve user-owned Skill records', async () => {
    const {
      repository,
      user,
      defaultBot,
      derivedBot,
      broadcasts,
      dispatcher,
    } = await setup();

    const sharedSkill = await repository.createSkill({
      userId: user.id,
      name: 'Shared Playbook',
      slug: 'shared-playbook',
      description: 'Shared across bots',
      content: '# Shared',
      mountBotIds: [defaultBot.id, derivedBot.id],
    });

    // 1. reset_self_bot on defaultBot unmounts skill and emits skills.updated
    const resetRes = await dispatcher.invoke('reset_self_bot', {
      confirmReset: true,
    });
    expect(resetRes.ok).toBe(true);
    expect(broadcasts.some((b) => b.event === 'skills.updated')).toBe(true);
    const afterResetSkill = await repository.findSkillByIdForUser(
      sharedSkill.id,
      user.id,
    );
    expect(afterResetSkill).not.toBeNull();
    expect(afterResetSkill?.mountedBotIds).toEqual([derivedBot.id]);

    // 2. delete_bot on derivedBot unmounts skill, emits skills.updated, and preserves Skill record
    broadcasts.length = 0;
    const delBotRes = await dispatcher.invoke('delete_bot', {
      botId: derivedBot.id,
      userConfirmed: true,
    });
    expect(delBotRes.ok).toBe(true);
    expect(broadcasts.some((b) => b.event === 'skills.updated')).toBe(true);
    const afterDeleteSkill = await repository.findSkillByIdForUser(
      sharedSkill.id,
      user.id,
    );
    expect(afterDeleteSkill).not.toBeNull();
    expect(afterDeleteSkill?.mountedBotIds).toEqual([]);
  });

  it('documents the 5 Skill management tools, verbal delete confirmation, and no-secrets rule in Self-Configuration Guidelines without injecting a skill index', async () => {
    const { defaultBot } = await setup();
    const prompt = buildBotSystemPrompt({
      ...defaultBot,
      skillIds: ['skill-mounted-1'],
    });

    for (const toolName of [
      'list_skills',
      'create_skill',
      'update_skill',
      'delete_skill',
      'set_bot_skills',
    ]) {
      expect(prompt).toContain(toolName);
    }
    expect(prompt).toMatch(/delete_skill[\s\S]*userConfirmed|verbal confirmation[\s\S]*delete_skill/i);
    expect(prompt).toMatch(/API keys|secrets/i);
    expect(prompt).not.toContain('skill-mounted-1');
  });
});
