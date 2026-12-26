import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type { BotDto, ChatMessageDto, ToolCallProjection } from '@bots/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { ResolvedExecutionTarget } from '../src/execution/execution-target-router.js';
import { buildSelfConfigContinuationPrompt } from '../src/orchestrator/auto-continuation.js';
import { RunEventLog } from '../src/orchestrator/run-buffer.js';
import { STOPPED_BY_USER_RESULT } from '../src/orchestrator/run-transcript.js';
import { deliverSettledSessionMessages } from '../src/orchestrator/session-messages.js';
import type { SessionScope } from '../src/orchestrator/session-scope.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import type { BotRecord } from '../src/repositories/types.js';
import { projectTranscriptToMessages } from '../src/transcript/projection.js';
import {
  BotsSessionStore,
  HOST_TRANSCRIPT_PROJECT_KEY,
} from '../src/transcript/session-store.js';
import {
  buildTurnRunTrace,
  computeDurationMs,
  deriveTurnExecutionTarget,
  resolveToolExecutionTarget,
} from '../src/transcript/tool-target.js';
import {
  TURN_TRACES_PROJECT_KEY,
  TURN_TRACES_SUBPATH,
  appendTurnTrace,
  loadTurnTracesByToolCallId,
  type TurnTraceToolEntry,
} from '../src/transcript/turn-traces.js';

function makeCloudResolved(): ResolvedExecutionTarget {
  return {
    kind: 'cloud_sandbox',
    targetKey: 'cloud_sandbox:bot-1',
    available: true,
    target: {} as ResolvedExecutionTarget['target'],
    promptContext: { kind: 'cloud_sandbox', botId: 'bot-1' },
  };
}

function makeDesktopResolved(
  overrides: Partial<ResolvedExecutionTarget> = {},
): ResolvedExecutionTarget {
  return {
    kind: 'desktop_host',
    targetKey: 'desktop_host:m-mac',
    available: true,
    target: {} as ResolvedExecutionTarget['target'],
    promptContext: { kind: 'desktop_host', available: true, label: 'MacBook Pro', platform: 'darwin', arch: 'arm64', defaultCwd: '/Users/dev' },
    machineId: 'm-mac',
    machineLabel: 'MacBook Pro',
    ...overrides,
  };
}

function userText(uuid: string, text: string, timestamp?: string): SessionStoreEntry {
  return { type: 'user', uuid, ...(timestamp ? { timestamp } : {}), message: { role: 'user', content: text } };
}

function assistantBlocks(uuid: string, blocks: readonly Record<string, unknown>[], timestamp?: string): SessionStoreEntry {
  return { type: 'assistant', uuid, ...(timestamp ? { timestamp } : {}), message: { role: 'assistant', content: blocks } };
}

function toolResultEntry(
  uuid: string,
  results: readonly { id: string; content: string; isError?: boolean }[],
  timestamp?: string,
): SessionStoreEntry {
  return {
    type: 'user',
    uuid,
    ...(timestamp ? { timestamp } : {}),
    message: {
      role: 'user',
      content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.content, is_error: r.isError === true })),
    },
  };
}

function makeThreadScope(botId: string, sdkSessionId: string): SessionScope {
  const bot = { id: botId } as BotDto;
  return {
    kind: 'dm',
    bot,
    botRecord: { ...bot, sdkSessionId } as BotRecord,
  };
}

describe('tool-target classification and Run Trace builders', () => {
  it('classifies canonical and bare computer execution tools only', () => {
    const cloud = makeCloudResolved();
    const desktop = makeDesktopResolved();

    expect(resolveToolExecutionTarget('mcp__computer__shell', cloud)).toEqual({
      kind: 'cloud_sandbox',
      label: 'Cloud Sandbox',
    });
    expect(resolveToolExecutionTarget('shell', cloud)).toEqual({
      kind: 'cloud_sandbox',
      label: 'Cloud Sandbox',
    });
    expect(
      resolveToolExecutionTarget('mcp__computer__browser_navigate', desktop),
    ).toEqual({
      kind: 'desktop_host',
      label: 'MacBook Pro',
      machineId: 'm-mac',
    });
    expect(resolveToolExecutionTarget('read_file', desktop)).toEqual({
      kind: 'desktop_host',
      label: 'MacBook Pro',
      machineId: 'm-mac',
    });

    const desktopFallback = makeDesktopResolved({
      machineLabel: undefined,
      machineId: undefined,
      promptContext: {
        kind: 'desktop_host',
        available: false,
        reason: 'offline',
      },
    });
    expect(resolveToolExecutionTarget('shell', desktopFallback)).toEqual({
      kind: 'desktop_host',
      label: 'Desktop Host',
    });

    for (const excluded of [
      'list_machines',
      'mcp__computer__list_machines',
      'mcp__self_config__update_bot',
      'mcp__artifacts__artifact_create',
      'Agent',
      'WebSearch',
      'WebFetch',
      'Skill',
      'mcp__github__list_issues',
    ]) {
      expect(resolveToolExecutionTarget(excluded, cloud)).toBeUndefined();
      expect(resolveToolExecutionTarget(excluded, desktop)).toBeUndefined();
    }
    expect(resolveToolExecutionTarget('shell', null)).toBeUndefined();
    expect(resolveToolExecutionTarget('shell', undefined)).toBeUndefined();
  });

  it('derives turn execution target only when all targeted tools agree', () => {
    const cloudTool: ToolCallProjection = {
      id: 't1',
      name: 'shell',
      status: 'completed',
      summary: 'shell: ls',
      executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
    };
    const nonTargeted: ToolCallProjection = {
      id: 't2',
      name: 'WebSearch',
      status: 'completed',
      summary: 'WebSearch: foo',
    };
    const desktopA: ToolCallProjection = {
      id: 't3',
      name: 'read_file',
      status: 'completed',
      summary: 'read_file: a.txt',
      executionTarget: {
        kind: 'desktop_host',
        label: 'MacBook Pro',
        machineId: 'm-mac',
      },
    };
    const desktopB: ToolCallProjection = {
      id: 't4',
      name: 'read_file',
      status: 'completed',
      summary: 'read_file: b.txt',
      executionTarget: {
        kind: 'desktop_host',
        label: 'Mac Studio',
        machineId: 'm-studio',
      },
    };

    expect(deriveTurnExecutionTarget([])).toBeUndefined();
    expect(deriveTurnExecutionTarget([nonTargeted])).toBeUndefined();

    const agreed = deriveTurnExecutionTarget([cloudTool, nonTargeted]);
    expect(agreed).toEqual({ kind: 'cloud_sandbox', label: 'Cloud Sandbox' });
    expect(agreed).not.toBe(cloudTool.executionTarget);

    expect(deriveTurnExecutionTarget([cloudTool, desktopA])).toBeUndefined();
    expect(deriveTurnExecutionTarget([desktopA, desktopB])).toBeUndefined();
  });

  it('computes non-negative durations only for valid ISO timestamps', () => {
    expect(
      computeDurationMs(
        '2026-04-01T10:00:00.000Z',
        '2026-04-01T10:00:01.250Z',
      ),
    ).toBe(1250);
    expect(
      computeDurationMs(
        '2026-04-01T10:00:05.000Z',
        '2026-04-01T10:00:01.000Z',
      ),
    ).toBe(0);
    expect(computeDurationMs(undefined, '2026-04-01T10:00:01.000Z')).toBeUndefined();
    expect(computeDurationMs('2026-04-01T10:00:01.000Z', undefined)).toBeUndefined();
    expect(computeDurationMs('invalid', '2026-04-01T10:00:01.000Z')).toBeUndefined();
    expect(computeDurationMs('', '2026-04-01T10:00:01.000Z')).toBeUndefined();
  });

  it('builds TurnRunTrace from tool calls with wall-clock bounds and fallbacks', () => {
    expect(buildTurnRunTrace([])).toBeUndefined();

    const tools: ToolCallProjection[] = [
      {
        id: 't1',
        name: 'shell',
        status: 'completed',
        summary: 'shell: a',
        startedAt: '2026-04-01T10:00:02.000Z',
        completedAt: '2026-04-01T10:00:03.500Z',
        durationMs: 1500,
        executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
      },
      {
        id: 't2',
        name: 'read_file',
        status: 'completed',
        summary: 'read_file: b',
        startedAt: '2026-04-01T10:00:01.000Z',
        completedAt: '2026-04-01T10:00:05.000Z',
        durationMs: 4000,
        executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
      },
    ];
    expect(buildTurnRunTrace(tools)).toEqual({
      executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
      startedAt: '2026-04-01T10:00:01.000Z',
      completedAt: '2026-04-01T10:00:05.000Z',
      durationMs: 4000,
    });

    const untimed: ToolCallProjection[] = [
      { id: 't1', name: 'shell', status: 'completed', summary: 'shell: ls' },
    ];
    expect(
      buildTurnRunTrace(
        untimed,
        '2026-04-01T10:00:00.000Z',
        '2026-04-01T10:00:02.000Z',
      ),
    ).toEqual({
      startedAt: '2026-04-01T10:00:00.000Z',
      completedAt: '2026-04-01T10:00:02.000Z',
      durationMs: 2000,
    });
    expect(buildTurnRunTrace(untimed, 'not-a-date', '')).toEqual({});
  });
});

describe('turn-traces isolated sidecar store', () => {
  it('appends and loads tool traces under (botId, turn-traces) while skipping malformed entries', async () => {
    const repo = new InMemoryBotsRepository();
    const botId = 'bot-1';
    const sdkSessionId = 'sdk-session-1';

    expect(TURN_TRACES_PROJECT_KEY).toBe('bots-run-trace');
    expect(TURN_TRACES_SUBPATH).toBe('turn-traces');
    expect((await loadTurnTracesByToolCallId(repo, botId)).size).toBe(0);

    await appendTurnTrace(repo, botId, {
      runId: 'run-1',
      startedAt: '2026-04-01T10:00:00.000Z',
      completedAt: '2026-04-01T10:00:02.000Z',
      durationMs: 2000,
      tools: {
        'tc-1': {
          startedAt: '2026-04-01T10:00:00.100Z',
          completedAt: '2026-04-01T10:00:00.600Z',
          durationMs: 500,
          executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
        },
      },
    });
    // Idempotent duplicate runId
    await appendTurnTrace(repo, botId, {
      runId: 'run-1',
      tools: { 'tc-1': { durationMs: 9999 } },
    });
    // Malformed JSON and schema-invalid lines must be safely skipped
    await repo.appendTranscriptEntries({
      projectKey: TURN_TRACES_PROJECT_KEY,
      sessionId: botId,
      subpath: TURN_TRACES_SUBPATH,
      entries: [
        { entryType: 'turn_trace', entryKey: 'bad-json', entryJson: '{broken' },
        {
          entryType: 'turn_trace',
          entryKey: 'bad-schema',
          entryJson: JSON.stringify({ runId: '', tools: {} }),
        },
      ],
    });
    await appendTurnTrace(repo, botId, {
      runId: 'run-2',
      tools: {
        'tc-2': {
          startedAt: '2026-04-01T10:01:00.000Z',
          completedAt: '2026-04-01T10:01:01.000Z',
          durationMs: 1000,
          executionTarget: {
            kind: 'desktop_host',
            label: 'MacBook Pro',
            machineId: 'm-mac',
          },
        },
      },
    });

    const loaded = await loadTurnTracesByToolCallId(repo, botId);
    expect(loaded.size).toBe(2);
    expect(loaded.get('tc-1')?.durationMs).toBe(500);
    expect(loaded.get('tc-2')?.executionTarget).toEqual({
      kind: 'desktop_host',
      label: 'MacBook Pro',
      machineId: 'm-mac',
    });
    // Does not pollute sdkSessionId subkeys (ADR-0019)
    expect(await repo.listTranscriptSubkeys(sdkSessionId)).toEqual([]);
  });
});

describe('projectTranscriptToMessages Run Trace projection', () => {
  it('projects real ISO timestamps on legacy transcripts and ignores synthetic fallback', () => {
    const withReal = projectTranscriptToMessages([
      userText('u1', 'Check files', '2026-04-01T10:00:00.000Z'),
      assistantBlocks(
        'a1',
        [{ type: 'tool_use', id: 'tc-1', name: 'mcp__computer__shell', input: { command: 'ls' } }],
        '2026-04-01T10:00:01.000Z',
      ),
      toolResultEntry('u2', [{ id: 'tc-1', content: 'ok' }], '2026-04-01T10:00:02.500Z'),
      assistantBlocks('a2', [{ type: 'text', text: 'Done' }], '2026-04-01T10:00:03.000Z'),
    ]);
    expect(withReal[1]?.toolCalls?.[0]).toMatchObject({
      id: 'tc-1',
      status: 'completed',
      startedAt: '2026-04-01T10:00:01.000Z',
      completedAt: '2026-04-01T10:00:02.500Z',
      durationMs: 1500,
    });
    expect(withReal[1]?.runTrace).toEqual({
      startedAt: '2026-04-01T10:00:01.000Z',
      completedAt: '2026-04-01T10:00:02.500Z',
      durationMs: 1500,
    });

    const withoutTs = projectTranscriptToMessages([
      assistantBlocks('a-old', [
        { type: 'tool_use', id: 'tc-old', name: 'shell', input: { command: 'pwd' } },
      ]),
      toolResultEntry('u-old', [{ id: 'tc-old', content: '/workspace' }]),
    ]);
    expect(withoutTs[0]?.toolCalls?.[0]?.startedAt).toBeUndefined();
    expect(withoutTs[0]?.toolCalls?.[0]?.completedAt).toBeUndefined();
    expect(withoutTs[0]?.toolCalls?.[0]?.durationMs).toBeUndefined();
    expect(withoutTs[0]?.runTrace).toEqual({});
  });

  it('projects persisted [Stopped by user] error tool_results as cancelled', () => {
    const projected = projectTranscriptToMessages([
      assistantBlocks(
        'a1',
        [
          { type: 'tool_use', id: 'tc-stop', name: 'shell', input: { command: 'sleep 99' } },
          { type: 'tool_use', id: 'tc-err', name: 'read_file', input: { path: 'missing' } },
        ],
        '2026-04-01T10:00:00.000Z',
      ),
      toolResultEntry(
        'u1',
        [
          { id: 'tc-stop', content: STOPPED_BY_USER_RESULT, isError: true },
          { id: 'tc-err', content: 'File not found', isError: true },
        ],
        '2026-04-01T10:00:02.000Z',
      ),
    ]);
    expect(projected[0]?.toolCalls?.[0]?.status).toBe('cancelled');
    expect(projected[0]?.toolCalls?.[1]?.status).toBe('error');
  });

  it('overlays sidecar trace data immutably and omits turn target on mixed-target merges', () => {
    const entries: SessionStoreEntry[] = [
      userText('u1', 'Run across targets', '2026-04-01T10:00:00.000Z'),
      assistantBlocks(
        'a1',
        [{ type: 'tool_use', id: 'tc-cloud', name: 'mcp__computer__shell', input: { command: 'uname' } }],
        '2026-04-01T10:00:01.000Z',
      ),
      toolResultEntry('u2', [{ id: 'tc-cloud', content: 'Linux' }], '2026-04-01T10:00:05.000Z'),
      userText('u-auto', buildSelfConfigContinuationPrompt(), '2026-04-01T10:00:06.000Z'),
      assistantBlocks(
        'a2',
        [{ type: 'tool_use', id: 'tc-desk', name: 'mcp__computer__read_file', input: { path: 'a.txt' } }],
        '2026-04-01T10:00:07.000Z',
      ),
      toolResultEntry('u3', [{ id: 'tc-desk', content: 'hello' }], '2026-04-01T10:00:10.000Z'),
    ];
    const cloudEntry: TurnTraceToolEntry = Object.freeze({
      startedAt: '2026-04-01T10:00:01.200Z',
      completedAt: '2026-04-01T10:00:01.700Z',
      durationMs: 500,
      executionTarget: Object.freeze({ kind: 'cloud_sandbox' as const, label: 'Cloud Sandbox' }),
    });
    const deskEntry: TurnTraceToolEntry = Object.freeze({
      startedAt: '2026-04-01T10:00:07.100Z',
      completedAt: '2026-04-01T10:00:07.900Z',
      durationMs: 800,
      executionTarget: Object.freeze({
        kind: 'desktop_host' as const,
        label: 'MacBook Pro',
        machineId: 'm-mac',
      }),
    });

    const projected = projectTranscriptToMessages(entries, {
      turnTracesByToolCallId: new Map([
        ['tc-cloud', cloudEntry],
        ['tc-desk', deskEntry],
      ]),
    });
    expect(projected).toHaveLength(2);
    const assistant = projected[1]!;
    expect(assistant.toolCalls?.[0]).toMatchObject({
      id: 'tc-cloud',
      durationMs: 500,
      executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
    });
    expect(assistant.toolCalls?.[1]).toMatchObject({
      id: 'tc-desk',
      durationMs: 800,
      executionTarget: { kind: 'desktop_host', label: 'MacBook Pro', machineId: 'm-mac' },
    });
    expect(assistant.runTrace).toEqual({
      startedAt: '2026-04-01T10:00:01.200Z',
      completedAt: '2026-04-01T10:00:07.900Z',
      durationMs: 6700,
    });
    expect(assistant.runTrace?.executionTarget).toBeUndefined();
    expect(assistant.toolCalls?.[0]?.executionTarget).not.toBe(cloudEntry.executionTarget);
  });
});

describe('deliverSettledSessionMessages conditional turn-traces loading', () => {
  it('skips loading turn-traces when a 1v1 thread has no transcript entries, and loads them for non-empty threads (ADR-0023)', async () => {
    const repo = new InMemoryBotsRepository();
    const sessionStore = new BotsSessionStore(repo);
    const botId = 'bot-text-only';
    const sdkSessionId = 'sdk-text-only';

    const loadSpy = vi.spyOn(repo, 'loadTranscriptEntries');
    let delivered: ChatMessageDto[] = [];
    await deliverSettledSessionMessages(
      {
        repository: repo,
        sessionStore,
        runLog: new RunEventLog(64),
        activeRunOf: () => undefined,
      },
      botId,
      makeThreadScope(botId, sdkSessionId),
      (msgs) => {
        delivered = msgs;
      },
    );

    expect(delivered).toHaveLength(0);
    expect(
      loadSpy.mock.calls.some(([arg]) => arg.subpath === TURN_TRACES_SUBPATH),
    ).toBe(false);

    await sessionStore.append(
      { projectKey: HOST_TRANSCRIPT_PROJECT_KEY, sessionId: sdkSessionId },
      [
        userText('u1', 'Hello', '2026-04-01T10:00:00.000Z'),
        assistantBlocks('a1', [{ type: 'text', text: 'Hi there!' }], '2026-04-01T10:00:01.000Z'),
      ],
    );

    await deliverSettledSessionMessages(
      {
        repository: repo,
        sessionStore,
        runLog: new RunEventLog(64),
        activeRunOf: () => undefined,
      },
      botId,
      makeThreadScope(botId, sdkSessionId),
      (msgs) => {
        delivered = msgs;
      },
    );

    expect(delivered).toHaveLength(2);
    expect(
      loadSpy.mock.calls.some(([arg]) => arg.subpath === TURN_TRACES_SUBPATH),
    ).toBe(true);
  });

  it('hydrates turn-traces when tool_use blocks exist and retries if runLog advances concurrently', async () => {
    const repo = new InMemoryBotsRepository();
    const sessionStore = new BotsSessionStore(repo);
    const runLog = new RunEventLog(64);
    const botId = 'bot-tools';
    const sdkSessionId = 'sdk-tools';

    await sessionStore.append(
      { projectKey: HOST_TRANSCRIPT_PROJECT_KEY, sessionId: sdkSessionId },
      [
        userText('u1', 'Run ls', '2026-04-01T10:00:00.000Z'),
        assistantBlocks(
          'a1',
          [{ type: 'tool_use', id: 'tc-1', name: 'mcp__computer__shell', input: { command: 'ls' } }],
          '2026-04-01T10:00:01.000Z',
        ),
        toolResultEntry('u2', [{ id: 'tc-1', content: 'a.txt' }], '2026-04-01T10:00:02.000Z'),
      ],
    );
    await appendTurnTrace(repo, botId, {
      runId: 'run-1',
      tools: {
        'tc-1': {
          startedAt: '2026-04-01T10:00:01.100Z',
          completedAt: '2026-04-01T10:00:01.400Z',
          durationMs: 300,
          executionTarget: { kind: 'cloud_sandbox', label: 'Cloud Sandbox' },
        },
      },
    });

    // Simulate a concurrent run settling while the first turn-traces read is in flight
    const origLoad = repo.loadTranscriptEntries.bind(repo);
    let traceLoads = 0;
    vi.spyOn(repo, 'loadTranscriptEntries').mockImplementation(async (input) => {
      const result = await origLoad(input);
      if (input.subpath === TURN_TRACES_SUBPATH) {
        traceLoads += 1;
        if (traceLoads === 1) {
          await sessionStore.append(
            { projectKey: HOST_TRANSCRIPT_PROJECT_KEY, sessionId: sdkSessionId },
            [
              userText('u3', 'Read file', '2026-04-01T10:01:00.000Z'),
              assistantBlocks(
                'a2',
                [{ type: 'tool_use', id: 'tc-2', name: 'mcp__computer__read_file', input: { path: 'a.txt' } }],
                '2026-04-01T10:01:01.000Z',
              ),
              toolResultEntry('u4', [{ id: 'tc-2', content: 'data' }], '2026-04-01T10:01:02.000Z'),
            ],
          );
          await appendTurnTrace(repo, botId, {
            runId: 'run-2',
            tools: {
              'tc-2': {
                startedAt: '2026-04-01T10:01:01.000Z',
                completedAt: '2026-04-01T10:01:01.250Z',
                durationMs: 250,
                executionTarget: {
                  kind: 'desktop_host',
                  label: 'MacBook Pro',
                  machineId: 'm-mac',
                },
              },
            },
          });
          runLog.begin(botId, 'run-2');
          runLog.finish(botId, 'run-2', 'completed', Date.now());
        }
      }
      return result;
    });

    let delivered: ChatMessageDto[] = [];
    await deliverSettledSessionMessages(
      { repository: repo, sessionStore, runLog, activeRunOf: () => undefined },
      botId,
      makeThreadScope(botId, sdkSessionId),
      (msgs) => {
        delivered = msgs;
      },
    );

    expect(traceLoads).toBe(2);
    expect(delivered).toHaveLength(4);
    expect(delivered[1]?.runTrace?.executionTarget).toEqual({
      kind: 'cloud_sandbox',
      label: 'Cloud Sandbox',
    });
    expect(delivered[3]?.runTrace?.executionTarget).toEqual({
      kind: 'desktop_host',
      label: 'MacBook Pro',
      machineId: 'm-mac',
    });
    expect(delivered[3]?.toolCalls?.[0]?.durationMs).toBe(250);
  });
});
