import { describe, expect, it } from 'vitest';
import {
  BotListingConnectorDeclarationSchema,
  BotListingDetailDtoSchema,
  BotListingSkillSnapshotSchema,
  BotListingSummaryDtoSchema,
  ErrorCodeSchema,
  ListingSafetyFindingSchema,
  ListingSecretBlockedDetailsSchema,
  ListingsInstallResultSchema,
  ListingsPreviewResultSchema,
  ListingsPublishParamsSchema,
  ListingsUnpublishResultSchema,
  MAX_LISTINGS_PER_USER,
  SKILL_SLUG_MAX_LENGTH,
  type WsMethodMap,
} from '../src/index.js';

describe('Bot Listing protocol schemas', () => {
  it('includes SERVICE_UNAVAILABLE and LISTING_LIMIT_EXCEEDED in ErrorCodeSchema', () => {
    expect(ErrorCodeSchema.safeParse('SERVICE_UNAVAILABLE').success).toBe(true);
    expect(ErrorCodeSchema.safeParse('LISTING_LIMIT_EXCEEDED').success).toBe(true);
  });

  it('defines MAX_LISTINGS_PER_USER as 50', () => {
    expect(MAX_LISTINGS_PER_USER).toBe(50);
  });

  it('validates skill snapshots against SkillSlugSchema and SkillContentSchema', () => {
    expect(
      BotListingSkillSnapshotSchema.safeParse({
        name: 'Code Review',
        slug: 'code-review',
        description: 'Checks types and tests',
        content: '# Code Review\nVerify tests.',
      }).success,
    ).toBe(true);

    expect(
      BotListingSkillSnapshotSchema.safeParse({
        name: 'Bad Slug',
        slug: 'a'.repeat(SKILL_SLUG_MAX_LENGTH + 1),
        description: '',
        content: '# Content',
      }).success,
    ).toBe(false);

    expect(
      BotListingSkillSnapshotSchema.safeParse({
        name: 'Empty Content',
        slug: 'empty-content',
        description: '',
        content: '   ',
      }).success,
    ).toBe(false);
  });

  it('validates connector declarations with public URL or empty redacted URL', () => {
    expect(
      BotListingConnectorDeclarationSchema.safeParse({
        name: 'GitHub',
        slug: 'github',
        transport: 'http',
        authType: 'oauth2',
        url: 'https://api.github.com/mcp',
      }).success,
    ).toBe(true);

    expect(
      BotListingConnectorDeclarationSchema.safeParse({
        name: 'Local DB',
        slug: 'local_db',
        transport: 'sse',
        authType: 'headers',
        url: '',
      }).success,
    ).toBe(true);

    expect(
      BotListingConnectorDeclarationSchema.safeParse({
        name: 'Bad',
        slug: 'bad',
        transport: 'stdio',
        authType: 'headers',
        url: '',
      }).success,
    ).toBe(false);
  });

  it('validates listing summary, detail, and RPC schemas', () => {
    const now = new Date().toISOString();
    const summary = {
      id: 'listing-1',
      authorUserId: 'user-1',
      authorDisplayName: 'Alice',
      sourceBotId: 'bot-1',
      name: 'PR Reviewer',
      description: 'Reviews pull requests',
      avatar: 'bot',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'auto' as const,
      skillCount: 1,
      connectorCount: 1,
      createdAt: now,
      updatedAt: now,
    };
    expect(BotListingSummaryDtoSchema.safeParse(summary).success).toBe(true);

    const detail = {
      ...summary,
      systemPrompt: 'You are a careful PR reviewer.',
      bundledSkills: [
        {
          name: 'Review Checklist',
          slug: 'review-checklist',
          description: 'Checklist',
          content: '# Checklist',
        },
      ],
      connectorDeclarations: [
        {
          name: 'GitHub',
          slug: 'github',
          transport: 'http' as const,
          authType: 'oauth2' as const,
          url: 'https://api.github.com/mcp',
        },
      ],
    };
    expect(BotListingDetailDtoSchema.safeParse(detail).success).toBe(true);

    expect(
      ListingsPreviewResultSchema.safeParse({
        snapshot: {
          name: detail.name,
          description: detail.description,
          avatar: detail.avatar,
          systemPrompt: detail.systemPrompt,
          executionEnabled: detail.executionEnabled,
          webSearchEnabled: detail.webSearchEnabled,
          targetPreference: detail.targetPreference,
          bundledSkills: detail.bundledSkills,
          connectorDeclarations: detail.connectorDeclarations,
        },
      }).success,
    ).toBe(true);

    expect(ListingsPublishParamsSchema.safeParse({ botId: 'bot-1' }).success).toBe(true);
    expect(
      ListingsUnpublishResultSchema.safeParse({
        deleted: true,
        listingId: 'listing-1',
      }).success,
    ).toBe(true);

    expect(
      ListingsInstallResultSchema.safeParse({
        bot: {
          id: 'bot-2',
          userId: 'user-2',
          name: 'PR Reviewer',
          description: 'Reviews pull requests',
          avatar: 'bot',
          systemPrompt: 'You are a careful PR reviewer.',
          memoryNotes: '',
          executionEnabled: true,
          webSearchEnabled: false,
          targetPreference: 'auto',
          preferredMachineId: null,
          skillIds: ['skill-2'],
          isDefault: false,
          createdAt: now,
          updatedAt: now,
        },
        clonedSkills: [
          {
            id: 'skill-2',
            name: 'Review Checklist',
            slug: 'review-checklist-2',
            description: 'Checklist',
            content: '# Checklist',
            mountedBotIds: ['bot-2'],
            createdAt: now,
            updatedAt: now,
          },
        ],
        recommendedConnectors: detail.connectorDeclarations,
      }).success,
    ).toBe(true);

    // Compile-time check that WsMethodMap includes all 6 listings RPC methods
    type ListingMethods = Pick<
      WsMethodMap,
      | 'listings.list'
      | 'listings.get'
      | 'listings.preview'
      | 'listings.publish'
      | 'listings.unpublish'
      | 'listings.install'
    >;
    const methodKeys: Array<keyof ListingMethods> = [
      'listings.list',
      'listings.get',
      'listings.preview',
      'listings.publish',
      'listings.unpublish',
      'listings.install',
    ];
    expect(methodKeys).toHaveLength(6);
  });

  it('validates ListingSafetyFindingSchema, ListingSecretBlockedDetailsSchema, and optional safetyFindings on preview', () => {
    const promptFinding = {
      kind: 'api_key',
      severity: 'block',
      location: 'systemPrompt',
      count: 1,
      hint: 'Provider API key or token',
    };
    const bundledSkillFinding = {
      kind: 'email',
      severity: 'warn',
      location: 'bundledSkill',
      skillSlug: 'release-checklist',
      field: 'content',
      count: 2,
      hint: 'Email address',
    };

    expect(ListingSafetyFindingSchema.safeParse(promptFinding).success).toBe(
      true,
    );
    expect(
      ListingSafetyFindingSchema.safeParse(bundledSkillFinding).success,
    ).toBe(true);

    // Reject malformed findings
    expect(
      ListingSafetyFindingSchema.safeParse({
        ...promptFinding,
        severity: 'error',
      }).success,
    ).toBe(false);
    expect(
      ListingSafetyFindingSchema.safeParse({
        ...promptFinding,
        location: 'avatar',
      }).success,
    ).toBe(false);
    expect(
      ListingSafetyFindingSchema.safeParse({
        ...bundledSkillFinding,
        field: 'slug',
      }).success,
    ).toBe(false);
    expect(
      ListingSafetyFindingSchema.safeParse({
        ...promptFinding,
        count: 0,
      }).success,
    ).toBe(false);

    expect(
      ListingSecretBlockedDetailsSchema.safeParse({
        findings: [promptFinding],
      }).success,
    ).toBe(true);
    expect(
      ListingSecretBlockedDetailsSchema.safeParse({
        findings: [],
      }).success,
    ).toBe(false);

    const snapshot = {
      name: 'PR Reviewer',
      description: 'Reviews pull requests',
      avatar: 'bot',
      systemPrompt: 'You are a careful PR reviewer.',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'auto' as const,
      bundledSkills: [],
      connectorDeclarations: [],
    };
    expect(
      ListingsPreviewResultSchema.safeParse({
        snapshot,
        safetyFindings: [promptFinding, bundledSkillFinding],
      }).success,
    ).toBe(true);
  });
});
