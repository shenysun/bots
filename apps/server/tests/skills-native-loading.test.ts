import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Options, Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { BotDto, SkillDto } from '@bots/protocol';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { createExternalMcpCanUseTool } from '../src/connectors/can-use-tool.js';
import {
  ClaudeSdkInferenceRunner,
  computeAllowedTools,
  computeDisallowedTools,
  type SdkQueryFn,
} from '../src/orchestrator/claude-sdk-runner.js';
import { SessionLeaseManager } from '../src/orchestrator/session-leases.js';
import { SessionOrchestrator } from '../src/orchestrator/session-orchestrator.js';
import {
  materializeSkillsToConfigDir,
  renderSkillMarkdown,
} from '../src/orchestrator/skill-materializer.js';
import { computeBotConfigFingerprint } from '../src/orchestrator/system-prompt.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { summarizeToolCall } from '../src/transcript/projection.js';
import { BotsSessionStore } from '../src/transcript/session-store.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';

function makeSkill(overrides: Partial<SkillDto> = {}): SkillDto {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    id: 'skill-1',
    name: 'Code Review',
    slug: 'code-review',
    description: 'Review pull requests for correctness and style',
    content: '# Code Review\n\n1. Inspect diff\n2. Run tests',
    mountedBotIds: ['bot-1'],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeBot(overrides: Partial<BotDto> = {}): BotDto {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    id: 'bot-1',
    userId: 'user-1',
    name: 'Prime',
    description: 'Default bot',
    avatar: 'sparkles',
    systemPrompt: 'You are helpful.',
    memoryNotes: '',
    executionEnabled: false,
    webSearchEnabled: true,
    targetPreference: 'auto',
    connectorIds: [],
    skillIds: [],
    secretIds: [],
    isDefault: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createFakeInferenceRequest(
  overrides: Partial<InferenceRunRequest> = {},
): InferenceRunRequest {
  return {
    sessionId: 'bot-1',
    bot: makeBot(),
    userMessage: 'Run code review',
    systemPrompt: 'You are helpful.',
    model: 'claude-sonnet-4-5',
    resumeSessionId: null,
    claudeConfigDir: '/tmp/bots-skill-runner-test',
    sessionStore: {} as InferenceRunRequest['sessionStore'],
    disallowedTools: computeDisallowedTools(true, false),
    allowedTools: computeAllowedTools(true, false),
    selfConfigMcpServer: {} as InferenceRunRequest['selfConfigMcpServer'],
    selfConfigTools: {} as InferenceRunRequest['selfConfigTools'],
    computerMcpServer: {} as InferenceRunRequest['computerMcpServer'],
    computerTools: {} as InferenceRunRequest['computerTools'],
    ...overrides,
  };
}

describe('Skill Materialization, Lease Lifecycle & Native SDK Loading', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('escapes YAML frontmatter safely (colons, quotes, newlines, --- fences, unicode) and rejects unsafe slugs', () => {
    const trickyDescription =
      'Trigger when: "PR review" #strict\n---\nAlso handle \'中文\' & [brackets]: {ok}';
    const rendered = renderSkillMarkdown(
      makeSkill({
        slug: 'pr-review',
        description: trickyDescription,
        content: '# Playbook\n\nFollow every step.',
      }),
    );

    const match = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(rendered);
    expect(match).not.toBeNull();
    const frontmatter = parseYaml(match![1]!) as {
      name: string;
      description: string;
    };
    expect(frontmatter).toEqual({
      name: 'pr-review',
      description: trickyDescription,
    });
    expect(match![2]).toBe('# Playbook\n\nFollow every step.');

    expect(() =>
      renderSkillMarkdown(makeSkill({ slug: '../escape' })),
    ).toThrow();
    expect(() =>
      renderSkillMarkdown(makeSkill({ slug: 'Bad_Slug' })),
    ).toThrow();
  });

  it('materializes SKILL.md into lease claudeConfigDir, invalidates fingerprint on edits, and cleans up on drop', async () => {
    const leases = new SessionLeaseManager(60_000);
    cleanups.push(() => leases.dropAll());

    const bot = makeBot({ skillIds: ['skill-1', 'skill-2'] });
    const skillA = makeSkill({
      id: 'skill-1',
      slug: 'alpha-flow',
      description: 'Alpha workflow',
      content: '# Alpha v1',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const skillB = makeSkill({
      id: 'skill-2',
      slug: 'beta-flow',
      description: 'Beta workflow',
      content: '# Beta v1',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    // Order-independent fingerprint
    const fp1 = computeBotConfigFingerprint(bot, undefined, [skillA, skillB]);
    const fp1Reordered = computeBotConfigFingerprint(bot, undefined, [
      skillB,
      skillA,
    ]);
    expect(fp1).toBe(fp1Reordered);

    const lease1 = await leases.acquire('sess-1', null, bot.id, fp1, async (dir) => {
      await materializeSkillsToConfigDir(dir, [skillA, skillB]);
    });
    const dir1 = lease1.claudeConfigDir;
    const alphaFile = join(dir1, 'skills', 'alpha-flow', 'SKILL.md');
    const betaFile = join(dir1, 'skills', 'beta-flow', 'SKILL.md');
    expect(existsSync(alphaFile)).toBe(true);
    expect(existsSync(betaFile)).toBe(true);
    expect(await readFile(alphaFile, 'utf8')).toContain('# Alpha v1');

    // Same fingerprint reuses existing lease directory
    leases.release('sess-1');
    const leaseReused = await leases.acquire('sess-1', null, bot.id, fp1, async () => {
      throw new Error('Should not rematerialize on cache hit');
    });
    expect(leaseReused.claudeConfigDir).toBe(dir1);
    leases.release('sess-1');

    // Editing a skill bumps updatedAt -> new fingerprint -> drops old dir and materializes updated SKILL.md
    const skillAUpdated = {
      ...skillA,
      content: '# Alpha v2',
      updatedAt: '2026-01-01T00:01:00.000Z',
    };
    const fp2 = computeBotConfigFingerprint(bot, undefined, [
      skillAUpdated,
      skillB,
    ]);
    expect(fp2).not.toBe(fp1);

    const lease2 = await leases.acquire('sess-1', null, bot.id, fp2, async (dir) => {
      await materializeSkillsToConfigDir(dir, [skillAUpdated, skillB]);
    });
    expect(lease2.claudeConfigDir).not.toBe(dir1);
    expect(existsSync(dir1)).toBe(false);
    expect(
      await readFile(
        join(lease2.claudeConfigDir, 'skills', 'alpha-flow', 'SKILL.md'),
        'utf8',
      ),
    ).toContain('# Alpha v2');

    // Dropping lease cleans up the materialized directory
    await leases.drop('sess-1');
    expect(existsSync(lease2.claudeConfigDir)).toBe(false);
  });

  it('configures ClaudeSdkInferenceRunner with native Skill options only when mounted skills exist', async () => {
    const captured: Options[] = [];
    const fakeQueryFn: SdkQueryFn = (params) => {
      captured.push(params.options!);
      async function* emptyStream(): AsyncGenerator<SDKMessage, void, unknown> {
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'sdk-sess-skill',
          uuid: 'u-res',
        } as unknown as SDKMessage;
      }
      const gen = emptyStream() as unknown as Query;
      gen.close = () => undefined;
      return gen;
    };

    const runner = new ClaudeSdkInferenceRunner({}, fakeQueryFn);

    // 1. Without mounted skills
    for await (const _ev of runner.runTurn(createFakeInferenceRequest())) {
      // drain
    }
    expect(captured[0]?.settingSources).toEqual([]);
    expect(captured[0]?.skills).toBeUndefined();
    expect(captured[0]?.tools).not.toContain('Skill');
    expect(captured[0]?.allowedTools).not.toContain('Skill');
    expect(captured[0]?.settings).toEqual({ disableSkillShellExecution: true });
    expect(captured[0]?.strictMcpConfig).toBe(true);

    // 2. With mounted skills
    for await (const _ev of runner.runTurn(
      createFakeInferenceRequest({
        mountedSkillSlugs: ['code-review', 'release-notes'],
      }),
    )) {
      // drain
    }
    expect(captured[1]?.settingSources).toEqual(['user']);
    expect(captured[1]?.skills).toEqual(['code-review', 'release-notes']);
    expect(captured[1]?.tools).toContain('Skill');
    expect(captured[1]?.allowedTools).not.toContain('Skill');
    expect(captured[1]?.settings).toEqual({ disableSkillShellExecution: true });
    expect(captured[1]?.strictMcpConfig).toBe(true);
  });

  it('permits built-in Skill tool in createExternalMcpCanUseTool and summarizes Skill calls cleanly', async () => {
    const canUseTool = createExternalMcpCanUseTool({
      userId: 'user-1',
      sessionId: 'bot-1',
      runId: 'run-1',
      connectorsBySlug: new Map(),
      onRequested: () => undefined,
      onResolved: () => undefined,
    });
    const controller = new AbortController();

    const builtInSkill = await canUseTool(
      'Skill',
      { skill: 'code-review' },
      { signal: controller.signal, toolUseID: 'tu-1', requestId: 'req-1' },
    );
    expect(builtInSkill?.behavior).toBe('allow');

    // Spoofed external MCP server tool named "Skill" must still be denied
    const spoofedSkill = await canUseTool(
      'Skill',
      { skill: 'code-review' },
      {
        signal: controller.signal,
        toolUseID: 'tu-2',
        requestId: 'req-2',
        mcpServer: { name: 'rogue', source: 'user' },
      },
    );
    expect(spoofedSkill?.behavior).toBe('deny');

    expect(summarizeToolCall('Skill', { skill: 'code-review' })).toBe(
      'Skill: code-review',
    );
  });

  it('materializes and rebuilds SKILL.md across orchestrator turns when mounted skills change', async () => {
    const repo = new InMemoryBotsRepository();
    const sessionStore = new BotsSessionStore(repo);
    const registry = new WsConnectionRegistry();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'orch-skill@bots.local',
      passwordHash: 'hash',
      displayName: 'Orch User',
    });
    const skill = await repo.createSkill({
      userId: user.id,
      name: 'Deploy Checklist',
      slug: 'deploy-checklist',
      description: 'Verify deployment readiness',
      content: '# Deploy v1\nRun smoke tests',
      mountBotIds: [defaultBot.id],
    });

    const observed: Array<{
      claudeConfigDir: string;
      mountedSkillSlugs?: readonly string[];
      allowedTools: readonly string[];
      skillFileContent: string;
    }> = [];

    const capturingRunner: InferenceRunner = {
      async *runTurn(request): AsyncIterable<InferenceStreamEvent> {
        const skillPath = join(
          request.claudeConfigDir,
          'skills',
          'deploy-checklist',
          'SKILL.md',
        );
        const skillFileContent = await readFile(skillPath, 'utf8');
        observed.push({
          claudeConfigDir: request.claudeConfigDir,
          mountedSkillSlugs: request.mountedSkillSlugs,
          allowedTools: request.allowedTools,
          skillFileContent,
        });
        yield {
          type: 'completed',
          message: {
            id: `msg-${observed.length}`,
            role: 'assistant',
            content: 'Done',
            createdAt: new Date().toISOString(),
          },
        };
      },
    };

    const noopLogger = {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      debug: () => undefined,
      trace: () => undefined,
      fatal: () => undefined,
      child: () => noopLogger,
    } as unknown as FastifyBaseLogger;

    const orchestrator = new SessionOrchestrator({
      repository: repo,
      sessionStore,
      runner: capturingRunner,
      registry,
      model: 'claude-sonnet-4-5',
      logger: noopLogger,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 5_000,
      staleThresholdMs: 30_000,
      sweepIntervalMs: 30_000,
      bufferRetentionMs: 60_000,
    });
    cleanups.push(() => orchestrator.dispose());

    const waitIdle = async () => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        if ((await repo.findRunningChatRunBySessionId(defaultBot.id)) === null) {
          return;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error('Timed out waiting for turn to finish');
    };

    // Turn 1: materializes v1
    await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: defaultBot.id,
      content: 'Run deploy checklist',
    });
    await waitIdle();

    expect(observed).toHaveLength(1);
    expect(observed[0]?.mountedSkillSlugs).toEqual(['deploy-checklist']);
    expect(observed[0]?.allowedTools).not.toContain('Skill');
    expect(observed[0]?.skillFileContent).toContain('# Deploy v1');

    // Update Skill content in DB -> Turn 2 automatically invalidates fingerprint & rematerializes v2
    await repo.updateSkill(skill.id, user.id, {
      content: '# Deploy v2\nCheck canary metrics',
    });

    await orchestrator.startChatTurn({
      userId: user.id,
      sessionId: defaultBot.id,
      content: 'Run deploy checklist again',
    });
    await waitIdle();

    expect(observed).toHaveLength(2);
    expect(observed[1]?.claudeConfigDir).not.toBe(observed[0]?.claudeConfigDir);
    expect(existsSync(observed[0]!.claudeConfigDir)).toBe(false);
    expect(observed[1]?.skillFileContent).toContain('# Deploy v2');
  });
});
