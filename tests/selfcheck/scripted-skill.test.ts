import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { BotDto } from '@bots/protocol';
import type {
  InferenceRunRequest,
  InferenceStreamEvent,
} from '@bots/server/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedInferenceRunner } from '../kit/scripted-inference.js';
import {
  parseSkillDirective,
  probeMaterializedSkills,
} from '../kit/scripted-self-config.js';

describe('parseSkillDirective', () => {
  it('parses [e2e:skill-create] with all four pipe-separated fields', () => {
    expect(
      parseSkillDirective(
        '[e2e:skill-create] Release Checklist | Verify preflight checks | # Steps\n1. Run check | Ops Bot, Reviewer',
      ),
    ).toEqual({
      kind: 'skill-create',
      name: 'Release Checklist',
      description: 'Verify preflight checks',
      content: '# Steps\n1. Run check',
      mountTarget: { kind: 'names', botNames: ['Ops Bot', 'Reviewer'] },
    });
  });

  it('applies valid trimmed defaults when optional [e2e:skill-create] fields are omitted', () => {
    const parsed = parseSkillDirective('[e2e:skill-create]   Deploy Playbook  ');
    expect(parsed).toEqual({
      kind: 'skill-create',
      name: 'Deploy Playbook',
      description: expect.stringMatching(/\S+/),
      content: expect.stringMatching(/\S+/),
      mountTarget: { kind: 'self' },
    });
  });

  it('distinguishes self and none mount targets for [e2e:skill-create]', () => {
    expect(
      parseSkillDirective(
        '[e2e:skill-create] Audit | Desc | Body text | none',
      ),
    ).toMatchObject({
      kind: 'skill-create',
      mountTarget: { kind: 'none' },
    });

    expect(
      parseSkillDirective(
        '[e2e:skill-create] Audit | Desc | Body text | self',
      ),
    ).toMatchObject({
      kind: 'skill-create',
      mountTarget: { kind: 'self' },
    });
  });

  it('parses [e2e:skill-update] preserving multi-line content and extra pipes', () => {
    expect(
      parseSkillDirective(
        '[e2e:skill-update] release-checklist | # v2\n| col1 | col2 |',
      ),
    ).toEqual({
      kind: 'skill-update',
      slug: 'release-checklist',
      newContent: '# v2\n| col1 | col2 |',
    });
  });

  it('parses [e2e:skill-mount] for self/none and named Bot with multiple slugs', () => {
    expect(
      parseSkillDirective('[e2e:skill-mount] self | none'),
    ).toEqual({
      kind: 'skill-mount',
      botTarget: 'self',
      skillSlugs: [],
    });

    expect(
      parseSkillDirective(
        '[e2e:skill-mount] Ops Bot | release-checklist, incident-triage',
      ),
    ).toEqual({
      kind: 'skill-mount',
      botTarget: 'Ops Bot',
      skillSlugs: ['release-checklist', 'incident-triage'],
    });
  });

  it('parses [e2e:skill-probe] and returns null for unrelated messages', () => {
    expect(parseSkillDirective('  [e2e:skill-probe]  ')).toEqual({
      kind: 'skill-probe',
    });
    expect(parseSkillDirective('Hello world')).toBeNull();
    expect(parseSkillDirective('[e2e:create-bot] Ops Bot | Desc')).toBeNull();
  });
});

describe('probeMaterializedSkills', () => {
  const tempDirs: string[] = [];

  async function createTempCfgDir(prefix = 'bots-claude-cfg-'): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('strips YAML frontmatter from materialized SKILL.md and includes cfg basename', async () => {
    const cfgDir = await createTempCfgDir();
    const skillDir = join(cfgDir, 'skills', 'release-checklist');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: "release-checklist"',
        'description: "Verify release steps"',
        '---',
        '',
        '# Release Steps',
        'Run pnpm check before tagging.',
      ].join('\n'),
      'utf8',
    );

    const output = await probeMaterializedSkills(cfgDir, ['release-checklist']);
    expect(output).toContain(`cfg=${basename(cfgDir)}`);
    expect(output).toContain(
      'release-checklist=# Release Steps\nRun pnpm check before tagging.',
    );
    expect(output).not.toContain('description: "Verify release steps"');
  });

  it('reports distinct cfg basenames across two config directories', async () => {
    const dir1 = await createTempCfgDir();
    const dir2 = await createTempCfgDir();
    for (const [dir, version] of [
      [dir1, 'v1 instructions'],
      [dir2, 'v2 instructions'],
    ] as const) {
      const skillDir = join(dir, 'skills', 'deploy-check');
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        join(skillDir, 'SKILL.md'),
        `---\nname: "deploy-check"\n---\n\n${version}`,
        'utf8',
      );
    }

    const out1 = await probeMaterializedSkills(dir1, ['deploy-check']);
    const out2 = await probeMaterializedSkills(dir2, ['deploy-check']);
    const cfg1 = /cfg=([^\s,)]+)/.exec(out1)?.[1];
    const cfg2 = /cfg=([^\s,)]+)/.exec(out2)?.[1];

    expect(cfg1).toBe(basename(dir1));
    expect(cfg2).toBe(basename(dir2));
    expect(cfg1).not.toBe(cfg2);
    expect(out1).toContain('deploy-check=v1 instructions');
    expect(out2).toContain('deploy-check=v2 instructions');
  });

  it('handles empty mounted list with missing skills/ directory safely without throwing', async () => {
    const cfgDir = await createTempCfgDir();
    const output = await probeMaterializedSkills(cfgDir, []);
    expect(output).toBe(
      `Mounted skills: none (cfg=${basename(cfgDir)}, files=none)`,
    );

    const outputWhenUndefined = await probeMaterializedSkills(cfgDir, undefined);
    expect(outputWhenUndefined).toBe(
      `Mounted skills: none (cfg=${basename(cfgDir)}, files=none)`,
    );
  });

  it('emits deterministic <slug>:MISSING on ENOENT without throwing', async () => {
    const cfgDir = await createTempCfgDir();
    const presentDir = join(cfgDir, 'skills', 'present-skill');
    await mkdir(presentDir, { recursive: true });
    await writeFile(
      join(presentDir, 'SKILL.md'),
      '---\nname: "present-skill"\n---\n\nPresent body',
      'utf8',
    );

    const output = await probeMaterializedSkills(cfgDir, [
      'present-skill',
      'missing-skill',
    ]);
    expect(output).toContain(`cfg=${basename(cfgDir)}`);
    expect(output).toContain('present-skill=Present body');
    expect(output).toContain('missing-skill:MISSING');
  });
});

function makeBot(id: string, name: string, isDefault = false): BotDto {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    id,
    userId: 'user-1',
    name,
    description: `${name} specialist`,
    avatar: 'default',
    systemPrompt: `You are ${name}.`,
    memoryNotes: '',
    isDefault,
    executionEnabled: false,
    webSearchEnabled: false,
    targetPreference: 'auto',
    preferredMachineId: null,
    modelTier: null,
    connectorIds: [],
    skillIds: [],
    createdAt: now,
    updatedAt: now,
  };
}

function makeInferenceRequest(
  overrides: Partial<InferenceRunRequest> & {
    readonly bot: BotDto;
    readonly userMessage: string;
  },
): InferenceRunRequest {
  return {
    sessionId: overrides.bot.id,
    model: 'claude-sonnet-test',
    resumeSessionId: null,
    claudeConfigDir: '/tmp/bots-claude-cfg-test',
    systemPrompt: overrides.bot.systemPrompt,
    disallowedTools: [],
    allowedTools: [],
    selfConfigMcpServer: {} as InferenceRunRequest['selfConfigMcpServer'],
    computerMcpServer: {} as InferenceRunRequest['computerMcpServer'],
    sessionStore: {
      append: vi.fn().mockResolvedValue(undefined),
      read: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue(undefined),
      settle: vi.fn().mockResolvedValue(undefined),
    } as unknown as InferenceRunRequest['sessionStore'],
    computerTools: {
      invoke: vi.fn().mockResolvedValue({ ok: true, code: 'OK', message: 'ok' }),
    } as unknown as InferenceRunRequest['computerTools'],
    selfConfigTools: {
      invoke: vi.fn().mockResolvedValue({ ok: true, code: 'OK', message: 'ok' }),
    } as unknown as InferenceRunRequest['selfConfigTools'],
    ...overrides,
  };
}

async function collectCompletedReply(
  runner: ScriptedInferenceRunner,
  request: InferenceRunRequest,
): Promise<string> {
  const events: InferenceStreamEvent[] = [];
  for await (const event of runner.runTurn(request)) {
    events.push(event);
  }
  const completed = events.find((e) => e.type === 'completed');
  if (!completed || completed.type !== 'completed') {
    throw new Error('Expected completed event');
  }
  return completed.message.content;
}

describe('ScriptedInferenceRunner skill directive wiring', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('invokes create_skill with defaults on [e2e:skill-create] and mounts on self by default', async () => {
    const runner = new ScriptedInferenceRunner(0);
    const prime = makeBot('bot-prime', 'Prime', true);
    const invoke = vi.fn().mockResolvedValue({
      ok: true,
      code: 'SKILL_CREATED',
      message: 'Created Skill "Deploy Playbook" (deploy-playbook).',
      data: { skill: { id: 'skill-1', slug: 'deploy-playbook', name: 'Deploy Playbook' } },
    });

    const reply = await collectCompletedReply(
      runner,
      makeInferenceRequest({
        bot: prime,
        userMessage: '[e2e:skill-create] Deploy Playbook',
        selfConfigTools: { invoke },
      }),
    );

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(
      'create_skill',
      expect.objectContaining({
        name: 'Deploy Playbook',
        description: expect.stringMatching(/\S+/),
        content: expect.stringMatching(/\S+/),
      }),
    );
    const createCallArgs = invoke.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(createCallArgs).not.toHaveProperty('mountBotIds');
    expect(reply).toContain('Deploy Playbook');
    expect(reply).toContain('deploy-playbook');
  });

  it('passes mountBotIds: [] for [e2e:skill-create] with mountTarget none', async () => {
    const runner = new ScriptedInferenceRunner(0);
    const prime = makeBot('bot-prime', 'Prime', true);
    const invoke = vi.fn().mockResolvedValue({
      ok: true,
      code: 'SKILL_CREATED',
      message: 'ok',
      data: { skill: { id: 'skill-1', slug: 'audit', name: 'Audit' } },
    });

    await collectCompletedReply(
      runner,
      makeInferenceRequest({
        bot: prime,
        userMessage: '[e2e:skill-create] Audit | Security review | # Rules | none',
        selfConfigTools: { invoke },
      }),
    );

    expect(invoke).toHaveBeenCalledWith('create_skill', {
      name: 'Audit',
      description: 'Security review',
      content: '# Rules',
      mountBotIds: [],
    });
  });

  it('resolves comma-separated Bot names via list_bots for [e2e:skill-create]', async () => {
    const runner = new ScriptedInferenceRunner(0);
    const prime = makeBot('bot-prime', 'Prime', true);
    const invoke = vi.fn(async (name: string) => {
      if (name === 'list_bots') {
        return {
          ok: true,
          code: 'BOTS_LISTED',
          message: 'Found 3 Bot(s).',
          data: {
            bots: [
              { id: 'bot-prime', name: 'Prime' },
              { id: 'bot-ops', name: 'Ops Bot' },
              { id: 'bot-rev', name: 'Reviewer' },
            ],
          },
        };
      }
      return {
        ok: true,
        code: 'SKILL_CREATED',
        message: 'ok',
        data: { skill: { id: 'skill-1', slug: 'deploy-check', name: 'Deploy Check' } },
      };
    });

    await collectCompletedReply(
      runner,
      makeInferenceRequest({
        bot: prime,
        userMessage:
          '[e2e:skill-create] Deploy Check | Release steps | # v1 | Ops Bot, Reviewer',
        selfConfigTools: { invoke },
      }),
    );

    expect(invoke).toHaveBeenNthCalledWith(1, 'list_bots', {});
    expect(invoke).toHaveBeenNthCalledWith(2, 'create_skill', {
      name: 'Deploy Check',
      description: 'Release steps',
      content: '# v1',
      mountBotIds: ['bot-ops', 'bot-rev'],
    });
  });

  it('looks up skill by slug via list_skills and invokes update_skill on [e2e:skill-update]', async () => {
    const runner = new ScriptedInferenceRunner(0);
    const prime = makeBot('bot-prime', 'Prime', true);
    const invoke = vi.fn(async (name: string) => {
      if (name === 'list_skills') {
        return {
          ok: true,
          code: 'SKILLS_LISTED',
          message: 'Found skill.',
          data: {
            skill: { id: 'skill-42', slug: 'deploy-check', name: 'Deploy Check' },
            skills: [{ id: 'skill-42', slug: 'deploy-check', name: 'Deploy Check' }],
          },
        };
      }
      return {
        ok: true,
        code: 'SKILL_UPDATED',
        message: 'Updated Skill.',
        data: { skill: { id: 'skill-42', slug: 'deploy-check', name: 'Deploy Check' } },
      };
    });

    const reply = await collectCompletedReply(
      runner,
      makeInferenceRequest({
        bot: prime,
        userMessage: '[e2e:skill-update] deploy-check | # v2\nRun smoke tests.',
        selfConfigTools: { invoke },
      }),
    );

    expect(invoke).toHaveBeenNthCalledWith(1, 'list_skills', {
      slug: 'deploy-check',
    });
    expect(invoke).toHaveBeenNthCalledWith(2, 'update_skill', {
      skillId: 'skill-42',
      content: '# v2\nRun smoke tests.',
    });
    expect(reply).toContain('deploy-check');
  });

  it('unmounts all skills on [e2e:skill-mount] self | none', async () => {
    const runner = new ScriptedInferenceRunner(0);
    const prime = makeBot('bot-prime', 'Prime', true);
    const invoke = vi.fn().mockResolvedValue({
      ok: true,
      code: 'BOT_SKILLS_UPDATED',
      message: 'Updated mounted Skills.',
    });

    const reply = await collectCompletedReply(
      runner,
      makeInferenceRequest({
        bot: prime,
        userMessage: '[e2e:skill-mount] self | none',
        selfConfigTools: { invoke },
      }),
    );

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('set_bot_skills', {
      botId: 'bot-prime',
      skillIds: [],
    });
    expect(reply).toContain('none');
  });

  it('resolves named Bot and skill slugs on [e2e:skill-mount] and invokes set_bot_skills', async () => {
    const runner = new ScriptedInferenceRunner(0);
    const prime = makeBot('bot-prime', 'Prime', true);
    const invoke = vi.fn(async (name: string) => {
      if (name === 'list_bots') {
        return {
          ok: true,
          code: 'BOTS_LISTED',
          message: 'ok',
          data: {
            bots: [
              { id: 'bot-prime', name: 'Prime' },
              { id: 'bot-ops', name: 'Ops Bot' },
            ],
          },
        };
      }
      if (name === 'list_skills') {
        return {
          ok: true,
          code: 'SKILLS_LISTED',
          message: 'ok',
          data: {
            skills: [
              { id: 'skill-1', slug: 'deploy-check', name: 'Deploy Check' },
              { id: 'skill-2', slug: 'incident-runbook', name: 'Incident Runbook' },
            ],
          },
        };
      }
      return {
        ok: true,
        code: 'BOT_SKILLS_UPDATED',
        message: 'ok',
      };
    });

    await collectCompletedReply(
      runner,
      makeInferenceRequest({
        bot: prime,
        userMessage:
          '[e2e:skill-mount] Ops Bot | deploy-check, incident-runbook',
        selfConfigTools: { invoke },
      }),
    );

    expect(invoke).toHaveBeenNthCalledWith(1, 'list_bots', {});
    expect(invoke).toHaveBeenNthCalledWith(2, 'list_skills', {});
    expect(invoke).toHaveBeenNthCalledWith(3, 'set_bot_skills', {
      botId: 'bot-ops',
      skillIds: ['skill-1', 'skill-2'],
    });
  });

  it('answers [e2e:skill-probe] directly from claudeConfigDir without invoking selfConfigTools', async () => {
    const cfgDir = await mkdtemp(join(tmpdir(), 'bots-claude-cfg-'));
    tempDirs.push(cfgDir);
    const skillDir = join(cfgDir, 'skills', 'deploy-check');
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: "deploy-check"\n---\n\nCheck canary metrics.',
      'utf8',
    );

    const runner = new ScriptedInferenceRunner(0);
    const prime = makeBot('bot-prime', 'Prime', true);
    const invoke = vi.fn();

    const reply = await collectCompletedReply(
      runner,
      makeInferenceRequest({
        bot: prime,
        claudeConfigDir: cfgDir,
        mountedSkillSlugs: ['deploy-check'],
        userMessage: '[e2e:skill-probe]',
        selfConfigTools: { invoke },
      }),
    );

    expect(invoke).not.toHaveBeenCalled();
    expect(reply).toContain(`cfg=${basename(cfgDir)}`);
    expect(reply).toContain('deploy-check=Check canary metrics.');
  });
});
