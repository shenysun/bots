import { describe, expect, it } from 'vitest';
import {
  SKILL_CONTENT_MAX_BYTES,
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_NAME_MAX_LENGTH,
  SKILL_SLUG_MAX_LENGTH,
  SkillDraftDtoSchema,
  SkillSafetyFindingSchema,
  SkillSafetyKindSchema,
  SkillSecretBlockedDetailsSchema,
  SkillsCreateParamsSchema,
  SkillsCreateResultSchema,
  SkillsDraftFromSessionParamsSchema,
  SkillsDraftFromSessionResultSchema,
  type WsMethodMap,
} from '../src/index.js';

describe('Skill Workshop protocol schemas', () => {
  it('validates all 8 SkillSafetyKind values and rejects unknown kinds', () => {
    const validKinds = [
      'private_key',
      'api_key',
      'bearer_token',
      'url_credentials',
      'credential_assignment',
      'email',
      'phone',
      'private_url',
    ] as const;

    for (const kind of validKinds) {
      expect(SkillSafetyKindSchema.safeParse(kind).success).toBe(true);
    }

    expect(SkillSafetyKindSchema.safeParse('credit_card').success).toBe(false);
    expect(SkillSafetyKindSchema.safeParse('').success).toBe(false);
  });

  it('validates SkillSafetyFindingSchema and SkillSecretBlockedDetailsSchema', () => {
    const validFinding = {
      kind: 'api_key',
      target: 'content',
      count: 2,
      hint: 'Provider API key or token',
    };
    expect(SkillSafetyFindingSchema.safeParse(validFinding).success).toBe(true);

    for (const target of ['transcript', 'name', 'description', 'content'] as const) {
      expect(
        SkillSafetyFindingSchema.safeParse({ ...validFinding, target }).success,
      ).toBe(true);
    }

    expect(
      SkillSafetyFindingSchema.safeParse({ ...validFinding, target: 'slug' })
        .success,
    ).toBe(false);
    expect(
      SkillSafetyFindingSchema.safeParse({ ...validFinding, count: 0 }).success,
    ).toBe(false);
    expect(
      SkillSafetyFindingSchema.safeParse({ ...validFinding, hint: '   ' })
        .success,
    ).toBe(false);

    expect(
      SkillSecretBlockedDetailsSchema.safeParse({ findings: [validFinding] })
        .success,
    ).toBe(true);
    expect(
      SkillSecretBlockedDetailsSchema.safeParse({ findings: [] }).success,
    ).toBe(false);
  });

  it('validates SkillDraftDtoSchema against existing Skill constraints', () => {
    const validDraft = {
      name: 'Release Checklist',
      slug: 'release-checklist',
      description: 'Run verification before tagging a release',
      content: '# Release Checklist\n\n1. Run `pnpm check`.',
    };
    expect(SkillDraftDtoSchema.safeParse(validDraft).success).toBe(true);

    expect(
      SkillDraftDtoSchema.safeParse({
        ...validDraft,
        name: 'a'.repeat(SKILL_NAME_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);

    expect(
      SkillDraftDtoSchema.safeParse({
        ...validDraft,
        slug: 'a'.repeat(SKILL_SLUG_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);

    expect(
      SkillDraftDtoSchema.safeParse({
        ...validDraft,
        slug: 'Invalid_Slug',
      }).success,
    ).toBe(false);

    expect(
      SkillDraftDtoSchema.safeParse({
        ...validDraft,
        description: 'd'.repeat(SKILL_DESCRIPTION_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);

    expect(
      SkillDraftDtoSchema.safeParse({
        ...validDraft,
        content: '   ',
      }).success,
    ).toBe(false);

    expect(
      SkillDraftDtoSchema.safeParse({
        ...validDraft,
        content: 'x'.repeat(SKILL_CONTENT_MAX_BYTES + 1),
      }).success,
    ).toBe(false);
  });

  it('validates skills.draftFromSession params and result schemas', () => {
    expect(
      SkillsDraftFromSessionParamsSchema.safeParse({
        sessionId: 'bot-1',
      }).success,
    ).toBe(true);

    expect(
      SkillsDraftFromSessionParamsSchema.safeParse({
        sessionId: 'group-1',
        focusHint: 'Focus on the deployment rollback steps',
      }).success,
    ).toBe(true);

    expect(
      SkillsDraftFromSessionParamsSchema.safeParse({
        sessionId: '   ',
      }).success,
    ).toBe(false);

    const validResult = {
      draft: {
        name: 'Deploy Rollback',
        slug: 'deploy-rollback',
        description: 'Safely roll back a failed production deploy',
        content: '# Deploy Rollback\n\n## Steps\n1. Check health.',
      },
      redactions: [
        {
          kind: 'api_key',
          target: 'transcript',
          count: 1,
          hint: 'Provider API key or token',
        },
      ],
      warnings: [
        {
          kind: 'private_url',
          target: 'content',
          count: 1,
          hint: 'Private network or loopback URL',
        },
      ],
      sourceMessageCount: 12,
      truncated: false,
    };
    expect(SkillsDraftFromSessionResultSchema.safeParse(validResult).success).toBe(
      true,
    );

    expect(
      SkillsDraftFromSessionResultSchema.safeParse({
        ...validResult,
        sourceMessageCount: -1,
      }).success,
    ).toBe(false);
  });

  it('validates skills.create params and result schemas and registers WsMethodMap entries', () => {
    expect(
      SkillsCreateParamsSchema.safeParse({
        name: 'PR Review',
        description: 'Standard pull request review checklist',
        content: '# PR Review\n\nVerify tests.',
      }).success,
    ).toBe(true);

    expect(
      SkillsCreateParamsSchema.safeParse({
        name: 'PR Review',
        slug: 'pr-review',
        description: '',
        content: '# PR Review\n\nVerify tests.',
        mountBotIds: ['bot-1', 'bot-2'],
      }).success,
    ).toBe(true);

    expect(
      SkillsCreateParamsSchema.safeParse({
        name: 'Too Many Bots',
        description: '',
        content: '# Skill',
        mountBotIds: Array.from({ length: 51 }, (_, i) => `bot-${i}`),
      }).success,
    ).toBe(false);

    expect(
      SkillsCreateParamsSchema.safeParse({
        name: 'Bad Bot Entry',
        description: '',
        content: '# Skill',
        mountBotIds: [''],
      }).success,
    ).toBe(false);

    const now = new Date().toISOString();
    expect(
      SkillsCreateResultSchema.safeParse({
        skill: {
          id: 'skill-1',
          name: 'PR Review',
          slug: 'pr-review',
          description: 'Checklist',
          content: '# PR Review\n\nVerify tests.',
          mountedBotIds: ['bot-1'],
          createdAt: now,
          updatedAt: now,
        },
      }).success,
    ).toBe(true);

    type SkillMethods = Pick<
      WsMethodMap,
      | 'skills.list'
      | 'skills.delete'
      | 'skills.draftFromSession'
      | 'skills.create'
    >;
    const methodKeys: Array<keyof SkillMethods> = [
      'skills.list',
      'skills.delete',
      'skills.draftFromSession',
      'skills.create',
    ];
    expect(methodKeys).toHaveLength(4);
  });
});
