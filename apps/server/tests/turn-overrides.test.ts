import { describe, expect, it } from 'vitest';
import type { BotDto, GroupDto } from '@bots/protocol';
import { InvalidTurnOverrideError } from '../src/orchestrator/session-errors.js';
import type { SessionScope } from '../src/orchestrator/session-scope.js';
import {
  resolveEffectiveTargetPrefs,
  validateTurnOverridesForScope,
} from '../src/orchestrator/turn-overrides.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';

describe('resolveEffectiveTargetPrefs', () => {
  const baseBot: Pick<BotDto, 'targetPreference' | 'preferredMachineId'> = {
    targetPreference: 'auto',
    preferredMachineId: 'mac-stored',
  };

  it('inherits Bot stored settings when targetOverride is omitted', () => {
    expect(resolveEffectiveTargetPrefs(baseBot)).toEqual({
      targetPreference: 'auto',
      preferredMachineId: 'mac-stored',
      strictPreferredMachine: false,
    });
  });

  it('inherits stored preferredMachineId when undefined, clears when null, and enables strict pin for explicit machineId + prefer_desktop', () => {
    expect(
      resolveEffectiveTargetPrefs(baseBot, { targetPreference: 'prefer_desktop' }),
    ).toEqual({
      targetPreference: 'prefer_desktop',
      preferredMachineId: 'mac-stored',
      strictPreferredMachine: false,
    });

    expect(
      resolveEffectiveTargetPrefs(baseBot, {
        targetPreference: 'prefer_desktop',
        preferredMachineId: null,
      }),
    ).toEqual({
      targetPreference: 'prefer_desktop',
      preferredMachineId: null,
      strictPreferredMachine: false,
    });

    expect(
      resolveEffectiveTargetPrefs(baseBot, {
        targetPreference: 'prefer_desktop',
        preferredMachineId: 'mac-explicit',
      }),
    ).toEqual({
      targetPreference: 'prefer_desktop',
      preferredMachineId: 'mac-explicit',
      strictPreferredMachine: true,
    });

    expect(
      resolveEffectiveTargetPrefs(baseBot, {
        targetPreference: 'auto',
        preferredMachineId: 'mac-explicit',
      }),
    ).toEqual({
      targetPreference: 'auto',
      preferredMachineId: 'mac-explicit',
      strictPreferredMachine: false,
    });

    expect(
      resolveEffectiveTargetPrefs(baseBot, { targetPreference: 'cloud_only' }),
    ).toEqual({
      targetPreference: 'cloud_only',
      preferredMachineId: null,
      strictPreferredMachine: false,
    });
  });
});

describe('validateTurnOverridesForScope (1v1 Bot and Group scopes)', () => {
  async function setupGroupFixture() {
    const repository = new InMemoryBotsRepository();
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: 'group-scope@bots.local',
      passwordHash: 'hash',
      displayName: 'Group Owner',
    });
    const { bot: reviewer } = await repository.createDerivedBot({
      userId: user.id,
      name: 'Reviewer',
      systemPrompt: 'Review code.',
    });
    const skill = await repository.createSkill({
      userId: user.id,
      name: 'Release Checklist',
      slug: 'release-checklist',
      description: 'Pre-release checks',
      content: '# Release Checklist\n- Run tests',
      mountBotIds: [defaultBot.id],
    });
    const unmountedSkill = await repository.createSkill({
      userId: user.id,
      name: 'Incident Drill',
      slug: 'incident-drill',
      description: 'Incident response',
      content: '# Incident Drill',
      mountBotIds: [],
    });
    const refreshedDefault = (await repository.findBotByIdForUser(
      defaultBot.id,
      user.id,
    ))!;
    const refreshedReviewer = (await repository.findBotByIdForUser(
      reviewer.id,
      user.id,
    ))!;
    const group: GroupDto = await repository.createGroup({
      userId: user.id,
      name: 'Release Team',
      memberBotIds: [refreshedDefault.id, refreshedReviewer.id],
    });
    const groupScope: SessionScope = {
      kind: 'group',
      group,
      members: [refreshedDefault, refreshedReviewer],
    };
    return {
      repository,
      user,
      defaultBot: refreshedDefault,
      reviewer: refreshedReviewer,
      skill,
      unmountedSkill,
      groupScope,
    };
  }

  it('validates Group /skill rules for auto-routing, explicit @mention, inline @Name, and @all', async () => {
    const { repository, user, defaultBot, reviewer, groupScope } =
      await setupGroupFixture();

    // Auto-routing (no explicit mention): passes when at least one member mounts the skill
    await expect(
      validateTurnOverridesForScope({
        repository,
        userId: user.id,
        scope: groupScope,
        turnOverrides: { skillSlug: 'release-checklist' },
        content: 'Run release checks',
      }),
    ).resolves.toBeUndefined();

    // Explicit mentionBotIds pointing only to mounted Bot: passes
    await expect(
      validateTurnOverridesForScope({
        repository,
        userId: user.id,
        scope: groupScope,
        turnOverrides: { skillSlug: 'release-checklist' },
        content: 'Check release',
        mentionBotIds: [defaultBot.id],
      }),
    ).resolves.toBeUndefined();

    // Explicit mentionBotIds including unmounted Bot: rejects
    await expect(
      validateTurnOverridesForScope({
        repository,
        userId: user.id,
        scope: groupScope,
        turnOverrides: { skillSlug: 'release-checklist' },
        content: 'Check release',
        mentionBotIds: [reviewer.id],
      }),
    ).rejects.toThrow(InvalidTurnOverrideError);

    // Inline @Reviewer mention lacking the skill: rejects
    await expect(
      validateTurnOverridesForScope({
        repository,
        userId: user.id,
        scope: groupScope,
        turnOverrides: { skillSlug: 'release-checklist' },
        content: '@Reviewer please check',
      }),
    ).rejects.toThrow(InvalidTurnOverrideError);

    // mentionAll when any member lacks the skill: rejects (no silent no-op)
    await expect(
      validateTurnOverridesForScope({
        repository,
        userId: user.id,
        scope: groupScope,
        turnOverrides: { skillSlug: 'release-checklist' },
        content: 'Everyone check',
        mentionAll: true,
      }),
    ).rejects.toThrow(InvalidTurnOverrideError);

    // Skill mounted on zero Group members: rejects
    await expect(
      validateTurnOverridesForScope({
        repository,
        userId: user.id,
        scope: groupScope,
        turnOverrides: { skillSlug: 'incident-drill' },
        content: 'Run drill',
      }),
    ).rejects.toThrow(InvalidTurnOverrideError);
  });
});
