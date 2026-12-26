import { randomUUID } from 'node:crypto';
import { WsRpcError } from '@bots/client-core';
import type { ChatMessageDto } from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { appendGroupMessage } from '../src/orchestrator/group-history.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import type { BotsRepository } from '../src/repositories/types.js';
import { wrapPromptWithRoutineMeta } from '../src/routines/routine-prompt.js';
import { searchUserSessions } from '../src/transcript/session-search.js';
import { startChatRig } from './support/chat-rig.js';

const mysqlTestUrl = process.env.BOTS_TEST_MYSQL_URL;

const backends: Array<{
  label: string;
  createRepo: () => BotsRepository;
}> = [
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

function makeEntry(
  role: 'user' | 'assistant' | 'system',
  content: unknown,
  opts: { uuid?: string; timestamp?: string; extra?: Record<string, unknown> } = {},
) {
  const uuid = opts.uuid ?? randomUUID();
  return {
    entryType: role,
    entryKey: uuid,
    entryJson: JSON.stringify({
      type: role,
      uuid,
      timestamp: opts.timestamp ?? '2026-12-26T02:00:00.000Z',
      ...(opts.extra ?? {}),
      message: { role, content },
    }),
  };
}

async function expectWsErrorCode(
  promise: Promise<unknown>,
  code: string,
): Promise<void> {
  try {
    await promise;
    throw new Error(`Expected WsRpcError(${code}), but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(WsRpcError);
    expect((err as WsRpcError).code).toBe(code);
  }
}

describe.each(backends)(
  'Transcript search repository parity ($label)',
  ({ createRepo }) => {
    const reposToClose: BotsRepository[] = [];

    async function seedUser(prefix = 'search') {
      const repo = createRepo();
      reposToClose.push(repo);
      const created = await repo.createUserWithDefaultBot({
        email: `${prefix}-${randomUUID()}@bots.local`,
        passwordHash: await hashPassword('password123'),
        displayName: 'Search Tester',
      });
      return { repo, ...created };
    }

    afterEach(async () => {
      while (reposToClose.length > 0) {
        await reposToClose.pop()?.close();
      }
    });

    it('listBotRecordsByUserId returns sdkSessionId for active and archived bots while excluding deleted and other users bots', async () => {
      const { repo, user, defaultBot } = await seedUser('records');
      const other = await repo.createUserWithDefaultBot({
        email: `other-${randomUUID()}@bots.local`,
        passwordHash: await hashPassword('password123'),
        displayName: 'Other User',
      });
      const { bot: archivedBot } = await repo.createDerivedBot({
        userId: user.id,
        name: 'Archived Researcher',
        systemPrompt: 'Research.',
      });
      const { bot: deletedBot } = await repo.createDerivedBot({
        userId: user.id,
        name: 'Deleted Bot',
        systemPrompt: 'Delete me.',
      });

      const defaultSdkId = `sdk-default-${randomUUID()}`;
      const archivedSdkId = `sdk-archived-${randomUUID()}`;
      await repo.updateBotSdkSessionId(defaultBot.id, user.id, defaultSdkId);
      await repo.updateBotSdkSessionId(archivedBot.id, user.id, archivedSdkId);
      await repo.setBotArchived(archivedBot.id, user.id, true);
      await repo.deleteBot(deletedBot.id, user.id);

      const records = await repo.listBotRecordsByUserId(user.id);
      expect(records.map((r) => r.id)).toEqual([defaultBot.id, archivedBot.id]);
      expect(records[0]?.sdkSessionId).toBe(defaultSdkId);
      expect(records[1]?.sdkSessionId).toBe(archivedSdkId);
      expect(records[1]?.archivedAt).not.toBeNull();
      expect(records.some((r) => r.userId === other.user.id)).toBe(false);
    });

    it('findCandidateTranscriptSessions filters by targets, entryType, JSON-escaped patterns, wildcards, CJK, multi-line, MAX(id) DESC, and limit + 1 truncation', async () => {
      const { repo } = await seedUser('candidates');
      const s1 = `sess-1-${randomUUID()}`;
      const s2 = `sess-2-${randomUUID()}`;
      const s3 = `sess-3-${randomUUID()}`;
      const unlisted = `sess-unlisted-${randomUUID()}`;
      const groupId = `group-${randomUUID()}`;

      await repo.appendTranscriptEntries({
        projectKey: 'bots-projection',
        sessionId: s1,
        subpath: '',
        entries: [
          makeEntry('user', 'Run "npm test" in C:\\work\\app'),
          makeEntry('assistant', 'Score 100%_!done and 项目复盘清单'),
        ],
      });
      await repo.appendTranscriptEntries({
        projectKey: 'bots-projection',
        sessionId: s2,
        subpath: '',
        entries: [
          makeEntry('user', 'Score 1000X!done should not match wildcards'),
          makeEntry('system', 'Run "npm test" system-only entry'),
        ],
      });
      await repo.appendTranscriptEntries({
        projectKey: 'group-chat',
        sessionId: groupId,
        subpath: 'group-messages',
        entries: [
          makeEntry('assistant', 'First line\nRun "npm test" in group\nThird'),
        ],
      });
      await repo.appendTranscriptEntries({
        projectKey: 'bots-projection',
        sessionId: s3,
        subpath: '',
        entries: [makeEntry('user', 'Latest "npm test" mention')],
      });
      await repo.appendTranscriptEntries({
        projectKey: 'bots-projection',
        sessionId: unlisted,
        subpath: '',
        entries: [makeEntry('user', 'Unlisted "npm test" must stay hidden')],
      });

      const targets = [
        { sessionId: s1, subpath: '' },
        { sessionId: s2, subpath: '' },
        { sessionId: s3, subpath: '' },
        { sessionId: groupId, subpath: 'group-messages' },
      ];

      expect(
        await repo.findCandidateTranscriptSessions({
          targets,
          query: '"npm test"',
          limit: 10,
        }),
      ).toEqual({
        sessions: [
          { sessionId: s3, subpath: '' },
          { sessionId: groupId, subpath: 'group-messages' },
          { sessionId: s1, subpath: '' },
        ],
        truncated: false,
      });

      expect(
        await repo.findCandidateTranscriptSessions({
          targets,
          query: '"npm test"',
          limit: 2,
        }),
      ).toEqual({
        sessions: [
          { sessionId: s3, subpath: '' },
          { sessionId: groupId, subpath: 'group-messages' },
        ],
        truncated: true,
      });

      expect(
        await repo.findCandidateTranscriptSessions({
          targets,
          query: 'c:\\WORK\\app',
          limit: 10,
        }),
      ).toEqual({ sessions: [{ sessionId: s1, subpath: '' }], truncated: false });

      expect(
        await repo.findCandidateTranscriptSessions({
          targets,
          query: '100%_!done',
          limit: 10,
        }),
      ).toEqual({ sessions: [{ sessionId: s1, subpath: '' }], truncated: false });

      expect(
        await repo.findCandidateTranscriptSessions({
          targets,
          query: '项目复盘',
          limit: 10,
        }),
      ).toEqual({ sessions: [{ sessionId: s1, subpath: '' }], truncated: false });

      expect(
        await repo.findCandidateTranscriptSessions({
          targets,
          query: 'hi\nRun "npm test" in group\n',
          limit: 10,
        }),
      ).toEqual({
        sessions: [{ sessionId: groupId, subpath: 'group-messages' }],
        truncated: false,
      });

      expect(
        await repo.findCandidateTranscriptSessions({
          targets: [],
          query: 'test',
          limit: 10,
        }),
      ).toEqual({ sessions: [], truncated: false });
      expect(
        await repo.findCandidateTranscriptSessions({
          targets,
          query: '   ',
          limit: 10,
        }),
      ).toEqual({ sessions: [], truncated: false });
    });
  },
);

describe('searchUserSessions Stage 2 projection & ranking', () => {
  async function createSeededRepo() {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: `stage2-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: 'Stage2 Tester',
    });
    return { repo, user, defaultBot };
  }

  it('maps derived Bot sdkSessionId back to bot.id, merges assistant turns, and searches active and archived Threads and Groups', async () => {
    const { repo, user, defaultBot } = await createSeededRepo();
    const { bot: derived } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Deploy Assistant',
      systemPrompt: 'Help with deployments.',
    });
    const derivedSdkId = `sdk-different-${randomUUID()}`;
    expect(derivedSdkId).not.toBe(derived.id);
    await repo.updateBotSdkSessionId(derived.id, user.id, derivedSdkId);
    await repo.setBotArchived(derived.id, user.id, true);

    await repo.appendTranscriptEntries({
      projectKey: 'bots-projection',
      sessionId: derivedSdkId,
      subpath: '',
      entries: [
        makeEntry('user', 'Please check "npm test" in C:\\work', {
          uuid: 'u-1',
          timestamp: '2026-12-26T01:00:00.000Z',
        }),
        makeEntry(
          'assistant',
          [{ type: 'tool_use', id: 'tu-1', name: 'bash', input: { command: 'ls' } }],
          { uuid: 'a-turn-1', timestamp: '2026-12-26T01:01:00.000Z' },
        ),
        makeEntry(
          'user',
          [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' }],
          { uuid: 'u-tr-1', timestamp: '2026-12-26T01:01:05.000Z' },
        ),
        makeEntry(
          'assistant',
          [{ type: 'text', text: 'Finished "npm test" — 100%_!done 项目复盘' }],
          { uuid: 'a-turn-2', timestamp: '2026-12-26T01:01:10.000Z' },
        ),
      ],
    });

    const group = await repo.createGroup({
      userId: user.id,
      name: 'Release Crew',
      memberBotIds: [defaultBot.id, derived.id],
    });
    const groupMsg: ChatMessageDto = {
      id: 'g-msg-1',
      role: 'assistant',
      senderBotId: derived.id,
      content:
        '<bots_attachments ids="att-1">spec.pdf</bots_attachments>\nConfirmed "npm test" passed in Release Crew.',
      createdAt: '2026-12-26T01:05:00.000Z',
    };
    await appendGroupMessage(repo, group.id, groupMsg);

    const quoteSearch = await searchUserSessions(repo, user.id, '"npm test"');
    expect(quoteSearch).toEqual({
      query: '"npm test"',
      truncated: false,
      results: [
        {
          sessionId: group.id,
          kind: 'group',
          title: 'Release Crew',
          archived: false,
          messageId: 'g-msg-1',
          role: 'assistant',
          senderBotId: derived.id,
          snippet: 'Confirmed "npm test" passed in Release Crew.',
          matchedAt: '2026-12-26T01:05:00.000Z',
        },
        {
          sessionId: derived.id,
          kind: 'bot',
          title: 'Deploy Assistant',
          archived: true,
          messageId: 'a-turn-1',
          role: 'assistant',
          snippet: 'Finished "npm test" — 100%_!done 项目复盘',
          matchedAt: '2026-12-26T01:01:00.000Z',
        },
        {
          sessionId: derived.id,
          kind: 'bot',
          title: 'Deploy Assistant',
          archived: true,
          messageId: 'u-1',
          role: 'user',
          snippet: 'Please check "npm test" in C:\\work',
          matchedAt: '2026-12-26T01:00:00.000Z',
        },
      ],
    });

    expect(
      (await searchUserSessions(repo, user.id, 'C:\\work')).results.map(
        (h) => h.sessionId,
      ),
    ).toEqual([derived.id]);
    expect(
      (await searchUserSessions(repo, user.id, '100%_!done')).results.map(
        (h) => h.messageId,
      ),
    ).toEqual(['a-turn-1']);
    expect(
      (await searchUserSessions(repo, user.id, '项目复盘')).results.map(
        (h) => h.messageId,
      ),
    ).toEqual(['a-turn-1']);
  });

  it('produces zero false positives on JSON keys, tool inputs, thinking, isMeta, sidechain, routine tags, and attachment manifests', async () => {
    const { repo, user, defaultBot } = await createSeededRepo();
    const sdkId = `sdk-noise-${randomUUID()}`;
    await repo.updateBotSdkSessionId(defaultBot.id, user.id, sdkId);

    await repo.appendTranscriptEntries({
      projectKey: 'bots-projection',
      sessionId: sdkId,
      subpath: '',
      entries: [
        makeEntry('user', 'META_ONLY_TOKEN', {
          uuid: 'meta-1',
          timestamp: '2026-12-26T01:00:00.000Z',
          extra: { isMeta: true },
        }),
        makeEntry('user', 'SIDECHAIN_ONLY_TOKEN', {
          uuid: 'side-1',
          timestamp: '2026-12-26T01:01:00.000Z',
          extra: { isSidechain: true },
        }),
        makeEntry('assistant', 'SUBAGENT_ONLY_TOKEN', {
          uuid: 'subagent-1',
          timestamp: '2026-12-26T01:02:00.000Z',
          extra: { parent_tool_use_id: 'tu-parent' },
        }),
        makeEntry(
          'user',
          wrapPromptWithRoutineMeta(
            '<bots_attachments ids="att-1">ATTACH_MANIFEST_ONLY.pdf</bots_attachments>\nActual visible user prompt',
            {
              routineId: 'r-1',
              routineName: 'ROUTINE_TAG_ONLY',
              triggerKind: 'schedule',
            },
          ),
          { uuid: 'u-wrapped', timestamp: '2026-12-26T01:03:00.000Z' },
        ),
        makeEntry(
          'assistant',
          [
            { type: 'thinking', thinking: 'THINKING_ONLY_TOKEN' },
            {
              type: 'tool_use',
              id: 'tu-2',
              name: 'shell',
              input: { command: 'echo TOOL_INPUT_ONLY_TOKEN' },
            },
            { type: 'text', text: 'Visible assistant reply' },
          ],
          { uuid: 'a-tools', timestamp: '2026-12-26T01:04:00.000Z' },
        ),
      ],
    });

    const group = await repo.createGroup({
      userId: user.id,
      name: 'Attach Group',
      memberBotIds: [defaultBot.id],
    });
    await appendGroupMessage(repo, group.id, {
      id: 'g-att-1',
      role: 'user',
      content:
        '<bots_attachments ids="att-2">GROUP_ATTACH_ONLY.png</bots_attachments>\nGroup visible text',
      createdAt: '2026-12-26T01:05:00.000Z',
    });

    for (const noiseQuery of [
      'isSidechain',
      'parent_tool_use_id',
      'META_ONLY_TOKEN',
      'SIDECHAIN_ONLY_TOKEN',
      'SUBAGENT_ONLY_TOKEN',
      'ROUTINE_TAG_ONLY',
      'ATTACH_MANIFEST_ONLY',
      'GROUP_ATTACH_ONLY',
      'THINKING_ONLY_TOKEN',
      'TOOL_INPUT_ONLY_TOKEN',
    ]) {
      const res = await searchUserSessions(repo, user.id, noiseQuery);
      expect(res.results, `expected zero hits for ${noiseQuery}`).toEqual([]);
    }

    const visibleRes = await searchUserSessions(
      repo,
      user.id,
      'Actual visible user prompt',
    );
    expect(visibleRes.results).toHaveLength(1);
    expect(visibleRes.results[0]?.snippet).toBe('Actual visible user prompt');
  });

  it('verifies full multi-line queries and builds single-line snippets <= 140 chars centered on first match with ellipsis', async () => {
    const { repo, user, defaultBot } = await createSeededRepo();
    const sdkId = `sdk-snippet-${randomUUID()}`;
    await repo.updateBotSdkSessionId(defaultBot.id, user.id, sdkId);

    const longBody = `${'alpha '.repeat(25)}\n   NEEDLE_TARGET   \n${' omega'.repeat(25)}`;

    await repo.appendTranscriptEntries({
      projectKey: 'bots-projection',
      sessionId: sdkId,
      subpath: '',
      entries: [
        makeEntry('user', 'only second longer line here', {
          uuid: 'u-partial',
          timestamp: '2026-12-26T01:00:00.000Z',
        }),
        makeEntry('user', 'first\nonly second longer line here\nend', {
          uuid: 'u-multiline',
          timestamp: '2026-12-26T01:01:00.000Z',
        }),
        makeEntry('assistant', longBody, {
          uuid: 'a-long',
          timestamp: '2026-12-26T01:02:00.000Z',
        }),
      ],
    });

    const multiRes = await searchUserSessions(
      repo,
      user.id,
      'first\nonly second longer line here',
    );
    expect(multiRes.results.map((h) => h.messageId)).toEqual(['u-multiline']);
    expect(multiRes.results[0]?.snippet).not.toContain('\n');

    const longRes = await searchUserSessions(repo, user.id, 'needle_target');
    expect(longRes.results).toHaveLength(1);
    const snippet = longRes.results[0]!.snippet;
    expect(snippet.length).toBeLessThanOrEqual(140);
    expect(snippet).toContain('NEEDLE_TARGET');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet).not.toMatch(/[\r\n\t]| {2}/);
  });

  it('caps at newest 3 hits per session, sorts deterministically with tie-breakers, slices to 20 with truncated=true, and propagates Stage 1 > 100 truncation', async () => {
    const { repo, user, defaultBot } = await createSeededRepo();
    const defaultSdk = `sdk-cap-${randomUUID()}`;
    await repo.updateBotSdkSessionId(defaultBot.id, user.id, defaultSdk);

    await repo.appendTranscriptEntries({
      projectKey: 'bots-projection',
      sessionId: defaultSdk,
      subpath: '',
      entries: [1, 2, 3, 4, 5].map((n) =>
        makeEntry('user', `PER_SESSION_CAP hit ${n}`, {
          uuid: `cap-${n}`,
          timestamp: `2026-12-26T01:00:0${n}.000Z`,
        }),
      ),
    });

    const perSessionRes = await searchUserSessions(
      repo,
      user.id,
      'PER_SESSION_CAP',
    );
    expect(perSessionRes.results.map((h) => h.messageId)).toEqual([
      'cap-5',
      'cap-4',
      'cap-3',
    ]);
    expect(perSessionRes.truncated).toBe(false);

    const sameTs = '2026-12-26T02:00:00.000Z';
    const { bot: botA } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Bot A',
      systemPrompt: 'A.',
    });
    const { bot: botB } = await repo.createDerivedBot({
      userId: user.id,
      name: 'Bot B',
      systemPrompt: 'B.',
    });
    const [firstBot, secondBot] =
      botA.id < botB.id ? [botA, botB] : [botB, botA];
    const sdkFirst = `sdk-z-${randomUUID()}`;
    const sdkSecond = `sdk-a-${randomUUID()}`;
    await repo.updateBotSdkSessionId(firstBot.id, user.id, sdkFirst);
    await repo.updateBotSdkSessionId(secondBot.id, user.id, sdkSecond);

    await repo.appendTranscriptEntries({
      projectKey: 'bots-projection',
      sessionId: sdkFirst,
      subpath: '',
      entries: [
        makeEntry('user', 'TIE_BREAK_TOKEN 1', { uuid: 'm-b', timestamp: sameTs }),
        makeEntry('user', 'TIE_BREAK_TOKEN 2', { uuid: 'm-a', timestamp: sameTs }),
      ],
    });
    await repo.appendTranscriptEntries({
      projectKey: 'bots-projection',
      sessionId: sdkSecond,
      subpath: '',
      entries: [
        makeEntry('user', 'TIE_BREAK_TOKEN 3', { uuid: 'm-0', timestamp: sameTs }),
      ],
    });

    const tieRes = await searchUserSessions(repo, user.id, 'TIE_BREAK_TOKEN');
    expect(tieRes.results.map((h) => `${h.sessionId}:${h.messageId}`)).toEqual([
      `${firstBot.id}:m-a`,
      `${firstBot.id}:m-b`,
      `${secondBot.id}:m-0`,
    ]);

    for (let g = 0; g < 8; g += 1) {
      const grp = await repo.createGroup({
        userId: user.id,
        name: `Global Cap Group ${g}`,
        memberBotIds: [defaultBot.id],
      });
      for (let m = 0; m < 3; m += 1) {
        const sec = String(g * 3 + m).padStart(2, '0');
        await appendGroupMessage(repo, grp.id, {
          id: `gc-${g}-${m}`,
          role: 'user',
          content: `GLOBAL_CAP_TOKEN ${g}-${m}`,
          createdAt: `2026-12-26T03:00:${sec}.000Z`,
        });
      }
    }
    const globalRes = await searchUserSessions(repo, user.id, 'GLOBAL_CAP_TOKEN');
    expect(globalRes.results).toHaveLength(20);
    expect(globalRes.truncated).toBe(true);
    expect(globalRes.results[0]?.messageId).toBe('gc-7-2');
    expect(globalRes.results[19]?.messageId).toBe('gc-1-1');

    const { repo: repo101, user: user101, defaultBot: bot101 } =
      await createSeededRepo();
    for (let i = 0; i < 101; i += 1) {
      const grp = await repo101.createGroup({
        userId: user101.id,
        name: `Stage1 Group ${i}`,
        memberBotIds: [bot101.id],
      });
      const content =
        i >= 99
          ? `STAGE1_OVERFLOW_TOKEN visible ${i}`
          : `<bots_attachments ids="a">STAGE1_OVERFLOW_TOKEN</bots_attachments>\nquiet`;
      await appendGroupMessage(repo101, grp.id, {
        id: `s1-${i}`,
        role: 'user',
        content,
        createdAt: `2026-12-26T04:00:00.${String(i).padStart(3, '0')}Z`,
      });
    }
    const stage1Res = await searchUserSessions(
      repo101,
      user101.id,
      'STAGE1_OVERFLOW_TOKEN',
    );
    expect(stage1Res.results).toHaveLength(2);
    expect(stage1Res.truncated).toBe(true);
  });
});

describe('sessions.search WS RPC', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('searches only the authenticated user sessions and validates query params', async () => {
    const rig = await startChatRig({ disableChannelStartup: true });
    cleanups.push(() => rig.close());

    const { bot: derived } = await rig.repository.createDerivedBot({
      userId: rig.userId,
      name: 'Searchable Bot',
      systemPrompt: 'Search me.',
    });
    const derivedSdk = `sdk-ws-${randomUUID()}`;
    await rig.repository.updateBotSdkSessionId(derived.id, rig.userId, derivedSdk);
    await rig.repository.setBotArchived(derived.id, rig.userId, true);
    await rig.repository.appendTranscriptEntries({
      projectKey: 'bots-projection',
      sessionId: derivedSdk,
      subpath: '',
      entries: [
        makeEntry('assistant', 'WS_RPC_UNIQUE_HIT ready for review', {
          uuid: 'ws-msg-1',
          timestamp: '2026-12-26T05:00:00.000Z',
        }),
      ],
    });

    const other = await rig.repository.createUserWithDefaultBot({
      email: `other-search-${randomUUID()}@bots.local`,
      passwordHash: await hashPassword('password123'),
      displayName: 'Other Searcher',
    });
    const otherSdk = `sdk-other-${randomUUID()}`;
    await rig.repository.updateBotSdkSessionId(
      other.defaultBot.id,
      other.user.id,
      otherSdk,
    );
    await rig.repository.appendTranscriptEntries({
      projectKey: 'bots-projection',
      sessionId: otherSdk,
      subpath: '',
      entries: [
        makeEntry('user', 'WS_RPC_UNIQUE_HIT private', {
          uuid: 'other-msg-1',
          timestamp: '2026-12-26T05:01:00.000Z',
        }),
      ],
    });

    const res = await rig.first.client.ws.call('sessions.search', {
      query: '  ws_rpc_unique_hit  ',
    });
    expect(res).toEqual({
      query: 'ws_rpc_unique_hit',
      truncated: false,
      results: [
        {
          sessionId: derived.id,
          kind: 'bot',
          title: 'Searchable Bot',
          archived: true,
          messageId: 'ws-msg-1',
          role: 'assistant',
          snippet: 'WS_RPC_UNIQUE_HIT ready for review',
          matchedAt: '2026-12-26T05:00:00.000Z',
        },
      ],
    });

    await expectWsErrorCode(
      rig.first.client.ws.call('sessions.search', { query: '   ' }),
      'VALIDATION_ERROR',
    );
    await expectWsErrorCode(
      rig.first.client.ws.call('sessions.search', { query: 'x'.repeat(201) }),
      'VALIDATION_ERROR',
    );
  });
});
