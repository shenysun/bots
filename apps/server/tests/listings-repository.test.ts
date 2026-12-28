import { randomUUID } from 'node:crypto';
import {
  MAX_LISTINGS_PER_USER,
  MAX_SKILLS_PER_BOT,
  MAX_SKILLS_PER_USER,
  SKILL_SLUG_MAX_LENGTH,
  SkillSlugSchema,
  type BotDto,
  type SkillDto,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildListingSnapshot,
  deduplicateSkillSlug,
  sanitizeConnectorUrl,
} from '../src/repositories/listing-types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import {
  ListingForbiddenError,
  ListingLimitExceededError,
  ListingNotFoundError,
  ListingSourceBotNotFoundError,
  SkillLimitExceededError,
  type BotsRepository,
  type McpConnectorRecord,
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

describe('Listing sanitizer & slug deduplicator', () => {
  it('strips userinfo, query strings, fragments, and redacts private/loopback connector URLs', () => {
    expect(
      sanitizeConnectorUrl(
        'https://user:secret@api.example.com:8443/v1/mcp?token=abc#frag',
      ),
    ).toBe('https://api.example.com:8443/v1/mcp');

    expect(sanitizeConnectorUrl('http://localhost:3000/mcp')).toBe('');
    expect(sanitizeConnectorUrl('https://sub.localhost/mcp')).toBe('');
    expect(sanitizeConnectorUrl('https://service.local/mcp')).toBe('');
    expect(sanitizeConnectorUrl('https://db.internal/mcp')).toBe('');
    expect(sanitizeConnectorUrl('http://127.0.0.1:8080/mcp')).toBe('');
    expect(sanitizeConnectorUrl('https://10.0.0.5/mcp')).toBe('');
    expect(sanitizeConnectorUrl('https://172.16.10.2/mcp')).toBe('');
    expect(sanitizeConnectorUrl('https://192.168.1.42/mcp')).toBe('');
    expect(sanitizeConnectorUrl('https://169.254.169.254/latest/meta-data')).toBe('');
    expect(sanitizeConnectorUrl('https://[::1]/mcp')).toBe('');
    expect(sanitizeConnectorUrl('https://[fd00::1]/mcp')).toBe('');
    expect(sanitizeConnectorUrl('ftp://files.example.com/mcp')).toBe('');
    expect(sanitizeConnectorUrl('not-a-valid-url')).toBe('');
  });

  it('deduplicates skill slugs strictly within SKILL_SLUG_MAX_LENGTH (63 chars)', () => {
    const taken = new Set<string>();
    expect(deduplicateSkillSlug('code-review', taken)).toBe('code-review');

    taken.add('code-review');
    expect(deduplicateSkillSlug('code-review', taken)).toBe('code-review-2');

    taken.add('code-review-2');
    expect(deduplicateSkillSlug('code-review', taken)).toBe('code-review-3');

    const longSlug = 'a'.repeat(SKILL_SLUG_MAX_LENGTH);
    taken.add(longSlug);
    const dedupedLong = deduplicateSkillSlug(longSlug, taken);
    expect(dedupedLong.length).toBeLessThanOrEqual(SKILL_SLUG_MAX_LENGTH);
    expect(dedupedLong).toBe(`${'a'.repeat(SKILL_SLUG_MAX_LENGTH - 2)}-2`);
    expect(SkillSlugSchema.safeParse(dedupedLong).success).toBe(true);

    // Normalizes weird casing/punctuation and empty fallback
    const normalized = deduplicateSkillSlug('___My Cool Skill!___', new Set());
    expect(normalized).toBe('my-cool-skill');
    expect(SkillSlugSchema.safeParse(normalized).success).toBe(true);

    const fallback = deduplicateSkillSlug('中文技能', new Set());
    expect(fallback).toBe('skill');
    expect(SkillSlugSchema.safeParse(fallback).success).toBe(true);
  });

  it('builds deterministic snapshots stripping all private bot and connector fields', () => {
    const sourceBot: BotDto = {
      id: 'bot-1',
      userId: 'user-1',
      name: 'Research Bot',
      description: 'Finds papers',
      avatar: 'sparkles',
      systemPrompt: 'Summarize concisely.',
      memoryNotes: 'SECRET USER MEMORY NOTE',
      executionEnabled: false,
      webSearchEnabled: true,
      targetPreference: 'prefer_desktop',
      preferredMachineId: 'macbook-pro-secret-id',
      modelTier: 'deep',
      connectorIds: ['c-1', 'c-2'],
      skillIds: ['s-1'],
      secretIds: [],
      isDefault: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const sourceSkills: SkillDto[] = [
      {
        id: 's-1',
        name: 'Citation Check',
        slug: 'citation-check',
        description: 'Verify citations',
        content: '# Citation Check\nCheck DOI links.',
        mountedBotIds: ['bot-1'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    const sourceConnectors: McpConnectorRecord[] = [
      {
        id: 'c-1',
        userId: 'user-1',
        name: 'Public API',
        slug: 'public_api',
        transport: 'http',
        url: 'https://user:pass@api.github.com/mcp?api_key=xyz#top',
        authType: 'oauth2',
        oauthStatus: 'connected',
        oauthExpiresAt: new Date().toISOString(),
        encryptedOAuthState: 'SUPER_SECRET_OAUTH',
        encryptedHeaders: 'SUPER_SECRET_HEADERS',
        headerKeys: ['Authorization', 'X-Api-Key'],
        approvalMode: 'write_only',
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        id: 'c-2',
        userId: 'user-1',
        name: 'Home NAS',
        slug: 'home_nas',
        transport: 'sse',
        url: 'http://192.168.1.10:9000/sse?token=priv',
        authType: 'headers',
        oauthStatus: 'none',
        encryptedOAuthState: '',
        encryptedHeaders: 'ENCRYPTED_NAS_TOKEN',
        headerKeys: ['X-NAS-Token'],
        approvalMode: 'always_ask',
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ];
    const snapshot = buildListingSnapshot(
      sourceBot,
      sourceSkills,
      sourceConnectors,
    );

    const raw = JSON.stringify(snapshot);
    expect(raw).not.toContain('SECRET USER MEMORY NOTE');
    expect(raw).not.toContain('macbook-pro-secret-id');
    expect(raw).not.toContain('SUPER_SECRET_OAUTH');
    expect(raw).not.toContain('SUPER_SECRET_HEADERS');
    expect(raw).not.toContain('ENCRYPTED_NAS_TOKEN');
    expect(raw).not.toContain('Authorization');
    expect(raw).not.toContain('api_key=xyz');
    expect(raw).not.toContain('user:pass');
    expect(raw).not.toContain('192.168.1.10');
    expect(raw).not.toContain('memoryNotes');
    expect(raw).not.toContain('preferredMachineId');
    expect(raw).not.toContain('modelTier');
    expect(raw).not.toContain('sdkSessionId');

    expect(snapshot.connectorDeclarations).toEqual([
      {
        name: 'Public API',
        slug: 'public_api',
        transport: 'http',
        authType: 'oauth2',
        url: 'https://api.github.com/mcp',
      },
      {
        name: 'Home NAS',
        slug: 'home_nas',
        transport: 'sse',
        authType: 'headers',
        url: '',
      },
    ]);
  });
});

describe.each(repoBackends)('ListingStore Parity ($label)', ({ createRepo }) => {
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

  it('previews, publishes sanitized snapshots, enforces user-scoped auth, and allows cross-user browsing', async () => {
    const repo = makeRepo();
    const { user: alice } = await repo.createUserWithDefaultBot({
      email: `alice-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Alice',
    });
    const { user: bob } = await repo.createUserWithDefaultBot({
      email: `bob-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Bob',
    });

    const { bot: sourceBot } = await repo.createDerivedBot({
      userId: alice.id,
      name: 'Release Helper',
      description: 'Drafts release notes',
      avatar: 'rocket',
      systemPrompt: 'Write clear release notes.',
      memoryNotes: 'ALICE PRIVATE MEMORY',
      executionEnabled: false,
      webSearchEnabled: true,
      targetPreference: 'cloud_only',
      preferredMachineId: 'alice-laptop-123',
    });
    await repo.updateBotSdkSessionId(sourceBot.id, alice.id, 'sdk-session-secret');

    const skill = await repo.createSkill({
      userId: alice.id,
      name: 'Changelog Format',
      slug: 'changelog-format',
      description: 'Keep a Changelog format',
      content: '# Changelog\nGroup by Added/Fixed.',
      mountBotIds: [sourceBot.id],
    });

    const publicConn = await repo.createConnector({
      userId: alice.id,
      name: 'GitHub',
      slug: 'github',
      transport: 'http',
      url: 'https://token:pw@api.github.com/mcp?secret=123#hash',
      authType: 'oauth2',
      oauthStatus: 'connected',
      encryptedOAuthState: 'enc-oauth-state',
      encryptedHeaders: 'enc-headers-secret',
      headerKeys: ['Authorization'],
      approvalMode: 'write_only',
      enabled: true,
    });
    const privateConn = await repo.createConnector({
      userId: alice.id,
      name: 'Intranet',
      slug: 'intranet',
      transport: 'sse',
      url: 'http://10.1.2.3/sse?t=1',
      authType: 'headers',
      encryptedHeaders: 'enc-intranet',
      headerKeys: ['X-Internal'],
      approvalMode: 'always_ask',
      enabled: true,
    });
    await repo.setBotConnectors(sourceBot.id, alice.id, [
      publicConn.id,
      privateConn.id,
    ]);

    // Bob cannot preview or publish Alice's bot
    await expect(repo.previewListing(sourceBot.id, bob.id)).rejects.toThrow(
      ListingSourceBotNotFoundError,
    );
    await expect(repo.publishListing(sourceBot.id, bob.id)).rejects.toThrow(
      ListingSourceBotNotFoundError,
    );

    // Preview matches published snapshot identically
    const preview = await repo.previewListing(sourceBot.id, alice.id);
    const published = await repo.publishListing(sourceBot.id, alice.id);

    expect(published.authorUserId).toBe(alice.id);
    expect(published.authorDisplayName).toBe('Alice');
    expect(published.sourceBotId).toBe(sourceBot.id);
    expect({
      name: published.name,
      description: published.description,
      avatar: published.avatar,
      systemPrompt: published.systemPrompt,
      executionEnabled: published.executionEnabled,
      webSearchEnabled: published.webSearchEnabled,
      targetPreference: published.targetPreference,
      bundledSkills: published.bundledSkills,
      connectorDeclarations: published.connectorDeclarations,
    }).toEqual(preview);

    const serialized = JSON.stringify(published);
    expect(serialized).not.toContain('ALICE PRIVATE MEMORY');
    expect(serialized).not.toContain('alice-laptop-123');
    expect(serialized).not.toContain('sdk-session-secret');
    expect(serialized).not.toContain('enc-oauth-state');
    expect(serialized).not.toContain('enc-headers-secret');
    expect(serialized).not.toContain('enc-intranet');
    expect(serialized).not.toContain('secret=123');
    expect(serialized).not.toContain('10.1.2.3');

    // Editing or deleting source Bot/Skill does NOT mutate immutable snapshot
    await repo.updateBot(sourceBot.id, alice.id, {
      name: 'Renamed Source',
      systemPrompt: 'Changed prompt',
    });
    await repo.updateSkill(skill.id, alice.id, { content: '# Mutated' });
    await repo.deleteBot(sourceBot.id, alice.id);

    const allListings = await repo.listListings();
    expect(allListings.some((l) => l.id === published.id)).toBe(true);
    const detail = await repo.getListingById(published.id);
    expect(detail?.name).toBe('Release Helper');
    expect(detail?.systemPrompt).toBe('Write clear release notes.');
    expect(detail?.bundledSkills[0]?.content).toBe(
      '# Changelog\nGroup by Added/Fixed.',
    );
  });

  it('enforces the 50-listing cap per user under concurrent publishes', async () => {
    const repo = makeRepo();
    const { user: author, defaultBot } = await repo.createUserWithDefaultBot({
      email: `cap-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Prolific',
    });

    for (let i = 0; i < MAX_LISTINGS_PER_USER - 2; i += 1) {
      await repo.publishListing(defaultBot.id, author.id);
    }

    const results = await Promise.allSettled([
      repo.publishListing(defaultBot.id, author.id),
      repo.publishListing(defaultBot.id, author.id),
      repo.publishListing(defaultBot.id, author.id),
      repo.publishListing(defaultBot.id, author.id),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(2);
    expect(rejected).toHaveLength(2);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(ListingLimitExceededError);
    }
  });

  it('installs atomically with collision-safe <=63-char slugs across concurrent installs and survives unpublish', async () => {
    const repo = makeRepo();
    const { user: author } = await repo.createUserWithDefaultBot({
      email: `author-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Author',
    });
    const { user: installer } = await repo.createUserWithDefaultBot({
      email: `installer-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Installer',
    });

    const longSlug = 'z'.repeat(SKILL_SLUG_MAX_LENGTH);
    const { bot: templateBot } = await repo.createDerivedBot({
      userId: author.id,
      name: 'Template Bot',
      description: 'Reusable helper',
      avatar: 'cpu',
      systemPrompt: 'Follow instructions.',
      executionEnabled: false,
      webSearchEnabled: false,
      targetPreference: 'prefer_desktop',
      preferredMachineId: 'author-machine',
      modelTier: 'deep',
    });
    await repo.createSkill({
      userId: author.id,
      name: 'Long Skill',
      slug: longSlug,
      description: 'Max length slug',
      content: '# Long Skill Content',
      mountBotIds: [templateBot.id],
    });
    const conn = await repo.createConnector({
      userId: author.id,
      name: 'Docs MCP',
      slug: 'docs_mcp',
      transport: 'http',
      url: 'https://docs.example.com/mcp',
      authType: 'headers',
      encryptedHeaders: 'enc',
      headerKeys: ['Authorization'],
      approvalMode: 'write_only',
      enabled: true,
    });
    await repo.setBotConnectors(templateBot.id, author.id, [conn.id]);

    const listing = await repo.publishListing(templateBot.id, author.id);

    // Pre-existing skill with same max-length slug on installer account
    const existingSkill = await repo.createSkill({
      userId: installer.id,
      name: 'Existing Installer Skill',
      slug: longSlug,
      description: 'Untouched',
      content: '# Original Installer Content',
    });

    // Concurrent same-listing installs
    const [installA, installB] = await Promise.all([
      repo.installListing(listing.id, installer.id),
      repo.installListing(listing.id, installer.id),
    ]);

    for (const installed of [installA, installB]) {
      expect(installed.bot.isDefault).toBe(false);
      expect(installed.bot.executionEnabled).toBe(false);
      expect(installed.bot.webSearchEnabled).toBe(false);
      expect(installed.bot.targetPreference).toBe('prefer_desktop');
      expect(installed.bot.preferredMachineId).toBeNull();
      expect(installed.bot.modelTier).toBeNull();
      expect(installed.bot.memoryNotes).toBe('');
      expect(installed.clonedSkills).toHaveLength(1);
      expect(installed.bot.skillIds).toEqual([installed.clonedSkills[0]!.id]);
      expect(installed.recommendedConnectors).toEqual(listing.connectorDeclarations);
      expect(installed.clonedSkills[0]!.slug.length).toBeLessThanOrEqual(
        SKILL_SLUG_MAX_LENGTH,
      );
      expect(
        SkillSlugSchema.safeParse(installed.clonedSkills[0]!.slug).success,
      ).toBe(true);
    }

    // Distinct slugs & existing skill untouched
    expect(installA.clonedSkills[0]!.slug).not.toBe(
      installB.clonedSkills[0]!.slug,
    );
    expect(installA.clonedSkills[0]!.slug).not.toBe(longSlug);
    expect(installB.clonedSkills[0]!.slug).not.toBe(longSlug);
    expect(
      (await repo.findSkillByIdForUser(existingSkill.id, installer.id))?.content,
    ).toBe('# Original Installer Content');
    // Connectors are NOT auto-created
    expect(await repo.listConnectorsByUserId(installer.id)).toHaveLength(0);

    // Non-author cannot unpublish; missing throws NOT_FOUND
    await expect(
      repo.unpublishListing(listing.id, installer.id),
    ).rejects.toThrow(ListingForbiddenError);
    await expect(
      repo.unpublishListing('does-not-exist', author.id),
    ).rejects.toThrow(ListingNotFoundError);

    // Author unpublish hard-deletes snapshot
    await repo.unpublishListing(listing.id, author.id);
    expect(await repo.getListingById(listing.id)).toBeNull();
    expect((await repo.listListings()).some((l) => l.id === listing.id)).toBe(false);

    // Cloned Bots and Skills survive unpublish intact
    expect(await repo.findBotByIdForUser(installA.bot.id, installer.id)).not.toBeNull();
    expect(await repo.findBotByIdForUser(installB.bot.id, installer.id)).not.toBeNull();
  });

  it('rolls back atomically leaving zero orphan Bots or Skills on quota exhaustion', async () => {
    const repo = makeRepo();
    const { user: author } = await repo.createUserWithDefaultBot({
      email: `qauthor-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Quota Author',
    });
    const { user: installer } = await repo.createUserWithDefaultBot({
      email: `qinst-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Quota Installer',
    });

    const { bot: templateBot } = await repo.createDerivedBot({
      userId: author.id,
      name: 'Multi Skill Bot',
      systemPrompt: 'Has two skills.',
    });
    await repo.createSkill({
      userId: author.id,
      name: 'Skill One',
      slug: 'skill-one',
      description: 'First',
      content: '# One',
      mountBotIds: [templateBot.id],
    });
    await repo.createSkill({
      userId: author.id,
      name: 'Skill Two',
      slug: 'skill-two',
      description: 'Second',
      content: '# Two',
      mountBotIds: [templateBot.id],
    });
    const listing = await repo.publishListing(templateBot.id, author.id);

    // Fill installer to MAX_SKILLS_PER_USER - 1 so a 2-skill listing cannot fit
    for (let i = 0; i < MAX_SKILLS_PER_USER - 1; i += 1) {
      await repo.createSkill({
        userId: installer.id,
        name: `Existing ${i}`,
        slug: `existing-${i}`,
        description: '',
        content: `# ${i}`,
      });
    }

    const botsBefore = await repo.listBotsByUserId(installer.id);
    const skillsBefore = await repo.listSkillsByUserId(installer.id);

    await expect(
      repo.installListing(listing.id, installer.id),
    ).rejects.toThrow(SkillLimitExceededError);

    expect(await repo.listBotsByUserId(installer.id)).toHaveLength(
      botsBefore.length,
    );
    expect(await repo.listSkillsByUserId(installer.id)).toHaveLength(
      skillsBefore.length,
    );
    expect(MAX_SKILLS_PER_BOT).toBeGreaterThan(0);
  });
});
