import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  SKILL_CONTENT_MAX_BYTES,
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_NAME_MAX_LENGTH,
  getUtf8ByteLength,
  type ChatMessageDto,
  type SkillsDraftFromSessionResult,
  type WsFrame,
} from '@bots/protocol';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { appendGroupMessage } from '../src/orchestrator/group-history.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import {
  buildTranscriptExcerpt,
  type RawSkillDraft,
  type SkillDraftGenerator,
  type SkillDraftGeneratorInput,
} from '../src/skills/skill-drafter.js';

type RawWsResponse<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; code: string; message: string; details?: unknown };

interface RawWsSession {
  ws: WebSocket;
  request: <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<RawWsResponse<T>>;
  sendOnly: (method: string, params?: Record<string, unknown>) => string;
  close: () => void;
}

async function openRawWs(wsUrl: string, ticket: string): Promise<RawWsSession> {
  const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
  const pending = new Map<string, (res: RawWsResponse) => void>();

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    ws.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as WsFrame;
      if (frame.type === 'event' && frame.event === 'connection.ready' && !settled) {
        settled = true;
        resolve();
      } else if (frame.type === 'res') {
        const cb = pending.get(frame.id);
        if (cb) {
          pending.delete(frame.id);
          cb(
            frame.ok
              ? { ok: true, data: frame.data }
              : {
                  ok: false,
                  code: frame.error?.code ?? 'INTERNAL_ERROR',
                  message: frame.error?.message ?? 'Unknown error',
                  details: frame.error?.details,
                },
          );
        }
      }
    });
  });

  return {
    ws,
    request: <T = unknown>(method: string, params?: Record<string, unknown>) =>
      new Promise<RawWsResponse<T>>((resolve, reject) => {
        const id = randomUUID();
        pending.set(id, (res) => resolve(res as RawWsResponse<T>));
        ws.send(JSON.stringify({ type: 'req', id, method, params }), (err) => {
          if (err) {
            pending.delete(id);
            reject(err);
          }
        });
      }),
    sendOnly: (method: string, params?: Record<string, unknown>) => {
      const id = randomUUID();
      ws.send(JSON.stringify({ type: 'req', id, method, params }));
      return id;
    },
    close: () => ws.close(),
  };
}

class ControlledRunner implements InferenceRunner {
  private releaseNext: (() => void) | null = null;
  private startedResolve: (() => void) | null = null;
  hold = false;

  waitForStart(): Promise<void> {
    return new Promise((resolve) => {
      this.startedResolve = resolve;
    });
  }

  release(): void {
    this.releaseNext?.();
    this.releaseNext = null;
  }

  async *runTurn(request: InferenceRunRequest): AsyncIterable<InferenceStreamEvent> {
    const sessionId = request.resumeSessionId ?? `sdk-${request.sessionId}`;
    const projectKey = request.claudeConfigDir.replace(/[^a-zA-Z0-9_-]/g, '-');
    yield { type: 'session_id', sessionId };
    this.startedResolve?.();
    this.startedResolve = null;
    if (this.hold) {
      await new Promise<void>((resolve) => {
        this.releaseNext = resolve;
        request.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    }
    const replyText = `Handled: ${request.userMessage}`;
    yield { type: 'text_delta', delta: replyText };
    const nowIso = new Date().toISOString();
    const assistantMsgId = `a-${randomUUID()}`;
    await request.sessionStore.append({ projectKey, sessionId }, [
      {
        type: 'user',
        uuid: `u-${randomUUID()}`,
        timestamp: nowIso,
        message: { role: 'user', content: request.userMessage },
      },
      {
        type: 'assistant',
        uuid: assistantMsgId,
        timestamp: nowIso,
        message: { role: 'assistant', content: [{ type: 'text', text: replyText }] },
      },
    ]);
    yield {
      type: 'completed',
      message: {
        id: assistantMsgId,
        role: 'assistant',
        content: replyText,
        createdAt: nowIso,
      },
    };
  }
}

interface HarnessOptions {
  generator?: SkillDraftGenerator;
  omitGenerator?: boolean;
  timeoutMs?: number;
  runner?: InferenceRunner;
}

describe('skills.draftFromSession WS RPC & stateless drafter seam (#225)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function boot(options: HarnessOptions = {}) {
    const repository = new InMemoryBotsRepository();
    const env = parseServerEnv({
      NODE_ENV: 'test',
      PORT: '0',
      ENABLE_DEV_LOGIN: 'true',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    });
    const capturedInputs: SkillDraftGeneratorInput[] = [];
    const defaultGenerator: SkillDraftGenerator = {
      async generate(input) {
        capturedInputs.push(input);
        return {
          name: 'Deploy Checklist',
          slug: 'deploy-checklist',
          description: 'Run the production deploy checklist.',
          content: '## When to use\nBefore every release.\n\n## Steps\n1. Run `pnpm check`.\n',
        };
      },
    };
    const ctx: BotsServerContext = await buildServer({
      env,
      repository,
      inferenceRunner: options.runner ?? new ControlledRunner(),
      ...(options.omitGenerator
        ? {}
        : { skillDraftGenerator: options.generator ?? defaultGenerator }),
      ...(options.timeoutMs !== undefined
        ? { skillDraftTimeoutMs: options.timeoutMs }
        : {}),
      disableChannelStartup: true,
      disableDigestStartup: true,
    });
    await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (ctx.app.server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;
    cleanups.push(async () => {
      await ctx.app.close();
    });

    async function connectUser(email: string) {
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'Password123!' }),
      });
      const loginRes =
        regRes.status === 201 || regRes.status === 200
          ? regRes
          : await fetch(`${baseUrl}/api/auth/login`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ email, password: 'Password123!' }),
            });
      const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? '';
      const meRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { cookie },
      });
      const me = (await meRes.json()) as { user: { id: string; email: string } };
      const ticketRes = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: 'POST',
        headers: { cookie },
      });
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      const ws = await openRawWs(wsUrl, ticket);
      cleanups.push(async () => {
        ws.close();
      });
      return { user: me.user, ws };
    }

    return { ctx, repository, capturedInputs, connectUser };
  }

  it('enforces ownership isolation (NOT_FOUND) and empty-session rejection (VALIDATION_ERROR)', async () => {
    const { repository, connectUser } = await boot();
    const alice = await connectUser('alice@example.com');
    const bob = await connectUser('bob@example.com');

    const aliceBots = await repository.listBotsByUserId(alice.user.id);
    const aliceBotId = aliceBots[0]!.id;

    // Empty session -> VALIDATION_ERROR
    const emptyRes = await alice.ws.request('skills.draftFromSession', {
      sessionId: aliceBotId,
    });
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) {
      expect(emptyRes.code).toBe('VALIDATION_ERROR');
    }

    // Another user's session -> NOT_FOUND
    const foreignRes = await bob.ws.request('skills.draftFromSession', {
      sessionId: aliceBotId,
    });
    expect(foreignRes.ok).toBe(false);
    if (!foreignRes.ok) {
      expect(foreignRes.code).toBe('NOT_FOUND');
    }
  });

  it('reads settled Thread messages only (excluding active in-flight turn) and preserves archivedAt', async () => {
    const runner = new ControlledRunner();
    const { repository, capturedInputs, connectUser } = await boot({ runner });
    const alice = await connectUser('alice-thread@example.com');
    const { bot } = await repository.createDerivedBot({
      userId: alice.user.id,
      name: 'Workflow Bot',
      description: 'Runs repeatable workflow',
      systemPrompt: 'Help with workflow.',
    });

    // Complete first turn so we have settled messages.
    const send1 = await alice.ws.request('chat.send', {
      sessionId: bot.id,
      content: 'First settled workflow step',
    });
    expect(send1.ok).toBe(true);
    // Wait until turn settles (active run clears).
    for (let i = 0; i < 50; i += 1) {
      const list = await alice.ws.request<{ messages: ChatMessageDto[] }>(
        'chat.messages.list',
        { sessionId: bot.id },
      );
      if (list.ok && list.data.messages.length >= 2) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    // Start a second turn and hold it in flight.
    runner.hold = true;
    const started = runner.waitForStart();
    const send2 = await alice.ws.request('chat.send', {
      sessionId: bot.id,
      content: 'IN_FLIGHT_SECRET_PROMPT_DO_NOT_INCLUDE',
    });
    expect(send2.ok).toBe(true);
    await started;

    const draftRes = await alice.ws.request<SkillsDraftFromSessionResult>(
      'skills.draftFromSession',
      { sessionId: bot.id, focusHint: 'Focus on verification steps' },
    );
    expect(draftRes.ok).toBe(true);
    if (draftRes.ok) {
      expect(draftRes.data.sourceMessageCount).toBe(2);
      expect(draftRes.data.truncated).toBe(false);
    }
    expect(capturedInputs).toHaveLength(1);
    expect(capturedInputs[0]!.focusHint).toBe('Focus on verification steps');
    expect(capturedInputs[0]!.transcript).toContain('First settled workflow step');
    expect(capturedInputs[0]!.transcript).not.toContain('IN_FLIGHT_SECRET_PROMPT_DO_NOT_INCLUDE');

    runner.release();
    for (let i = 0; i < 50; i += 1) {
      const list = await alice.ws.request<{ messages: ChatMessageDto[] }>(
        'chat.messages.list',
        { sessionId: bot.id },
      );
      if (list.ok && list.data.messages.length >= 4) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    // Archive the bot and confirm drafting works read-only without unarchiving.
    const archivedBot = await repository.setBotArchived(bot.id, alice.user.id, true);
    expect(archivedBot?.archivedAt).toBeTruthy();
    const archivedDraft = await alice.ws.request<SkillsDraftFromSessionResult>(
      'skills.draftFromSession',
      { sessionId: bot.id },
    );
    expect(archivedDraft.ok).toBe(true);
    const botAfter = await repository.findBotByIdForUser(bot.id, alice.user.id);
    expect(botAfter?.archivedAt).toBe(archivedBot?.archivedAt);
  });

  it('supports archived Group sessions, resolves display names with deleted-member Assistant fallback, and enforces strict privacy allowlist', async () => {
    const { repository, capturedInputs, connectUser } = await boot();
    const alice = await connectUser('alice-group@example.com');
    const botA = (await repository.listBotsByUserId(alice.user.id))[0]!;
    const { bot: botB } = await repository.createDerivedBot({
      userId: alice.user.id,
      name: 'Release Reviewer',
      description: 'Review releases',
      systemPrompt: 'Review releases.',
    });
    const group = await repository.createGroup({
      userId: alice.user.id,
      name: 'Release Room',
      memberBotIds: [botA.id, botB.id],
    });

    const fakeAnthropicKey = ['sk', 'ant', 'api03-secretvalue1234567890abcdef'].join('-');
    await appendGroupMessage(repository, group.id, {
      id: 'm-1',
      role: 'user',
      content: `Run release with key ${fakeAnthropicKey} and notify ops@company.com`,
      createdAt: '2026-01-01T00:00:00.000Z',
      attachments: [
        {
          id: 'att-secret-id-999',
          filename: 'confidential-payroll.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1234,
          kind: 'file',
          url: 'https://storage.example.com/private/att-secret-id-999',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      routineMeta: {
        routineId: 'rtn-hidden-id',
        routineName: 'Nightly Secret Routine',
        triggerKind: 'schedule',
        triggeredAt: '2026-01-01T00:00:00.000Z',
      },
    });
    await appendGroupMessage(repository, group.id, {
      id: 'm-2',
      role: 'assistant',
      senderBotId: botB.id,
      content: 'Checked staging build.',
      thinking: 'PRIVATE_CHAIN_OF_THOUGHT_NEVER_LEAK',
      createdAt: '2026-01-01T00:00:01.000Z',
      toolCalls: [
        {
          id: 'tc-1',
          name: 'shell_exec',
          summary: 'ran deploy with Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
          status: 'completed',
          input: { secretEnv: 'RAW_TOOL_INPUT_NEVER_LEAK' },
          output: 'RAW_TOOL_OUTPUT_NEVER_LEAK',
        } as unknown as NonNullable<ChatMessageDto['toolCalls']>[number],
      ],
      runTrace: {
        executionTarget: { kind: 'cloud_sandbox', label: 'SECRET_SANDBOX_LABEL' },
        durationMs: 200,
      },
    });
    await appendGroupMessage(repository, group.id, {
      id: 'm-3',
      role: 'assistant',
      senderBotId: 'deleted-bot-id-404',
      content: 'Final sign-off complete.',
      createdAt: '2026-01-01T00:00:02.000Z',
    });

    const archivedGroup = await repository.setGroupArchived(group.id, alice.user.id, true);
    expect(archivedGroup?.archivedAt).toBeTruthy();

    const res = await alice.ws.request<SkillsDraftFromSessionResult>(
      'skills.draftFromSession',
      { sessionId: group.id },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const transcript = capturedInputs[0]!.transcript;
    // Resolved display name & deleted-member fallback; never raw IDs
    expect(transcript).toContain('[Release Reviewer] Checked staging build.');
    expect(transcript).toContain('[Assistant] Final sign-off complete.');
    expect(transcript).not.toContain(botB.id);
    expect(transcript).not.toContain('deleted-bot-id-404');

    // Strict allowlist exclusions
    expect(transcript).not.toContain('PRIVATE_CHAIN_OF_THOUGHT_NEVER_LEAK');
    expect(transcript).not.toContain('att-secret-id-999');
    expect(transcript).not.toContain('confidential-payroll.pdf');
    expect(transcript).not.toContain('Nightly Secret Routine');
    expect(transcript).not.toContain('rtn-hidden-id');
    expect(transcript).not.toContain('SECRET_SANDBOX_LABEL');
    expect(transcript).not.toContain('RAW_TOOL_INPUT_NEVER_LEAK');
    expect(transcript).not.toContain('RAW_TOOL_OUTPUT_NEVER_LEAK');

    // Pre-LLM scrubbing of blocking secrets and soft PII
    expect(transcript).not.toContain(fakeAnthropicKey);
    expect(transcript).not.toContain('ops@company.com');
    expect(transcript).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(transcript).toContain('[REDACTED_API_KEY]');
    expect(transcript).toContain('[REDACTED_EMAIL]');
    expect(transcript).toContain('[REDACTED_BEARER_TOKEN]');

    expect(res.data.redactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'api_key', target: 'transcript', count: 1 }),
        expect.objectContaining({ kind: 'email', target: 'transcript', count: 1 }),
        expect.objectContaining({ kind: 'bearer_token', target: 'transcript', count: 1 }),
      ]),
    );
    expect(res.data.sourceMessageCount).toBe(3);

    // Archived state preserved
    const groupAfter = await repository.findGroupByIdForUser(group.id, alice.user.id);
    expect(groupAfter?.archivedAt).toBe(archivedGroup?.archivedAt);
  });

  it('normalizes dirty/colliding slugs, overlong fields/UTF-8 content, post-scrubs secrets, reports soft PII warnings, and rejects empty content', async () => {
    const fakeGhToken = ['ghp', '1234567890abcdefghij1234567890'].join('_');
    let nextDraft: RawSkillDraft = {
      name: `  ${'A'.repeat(SKILL_NAME_MAX_LENGTH + 30)}  `,
      slug: '  My Dirty!! Slug  ',
      description: 'D'.repeat(SKILL_DESCRIPTION_MAX_LENGTH + 40),
      content: `Use key ${fakeGhToken} and email dev@corp.org\n${'你'.repeat(12_000)}`,
    };
    const { repository, connectUser } = await boot({
      generator: {
        async generate() {
          return nextDraft;
        },
      },
    });
    const alice = await connectUser('alice-norm@example.com');
    const bot = (await repository.listBotsByUserId(alice.user.id))[0]!;
    const group = await repository.createGroup({
      userId: alice.user.id,
      name: 'Norm Group',
      memberBotIds: [bot.id],
    });
    await appendGroupMessage(repository, group.id, {
      id: 'n-1',
      role: 'user',
      content: 'Draft this workflow.',
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    // Seed an existing colliding slug
    await repository.createSkill({
      userId: alice.user.id,
      name: 'Existing',
      slug: 'my-dirty-slug',
      description: 'Existing skill',
      content: 'Existing content',
      mountBotIds: [],
    });

    const res = await alice.ws.request<SkillsDraftFromSessionResult>(
      'skills.draftFromSession',
      { sessionId: group.id },
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.draft.slug).toBe('my-dirty-slug-2');
      expect(res.data.draft.name.length).toBeLessThanOrEqual(SKILL_NAME_MAX_LENGTH);
      expect(res.data.draft.description.length).toBeLessThanOrEqual(
        SKILL_DESCRIPTION_MAX_LENGTH,
      );
      expect(getUtf8ByteLength(res.data.draft.content)).toBeLessThanOrEqual(
        SKILL_CONTENT_MAX_BYTES,
      );
      expect(res.data.draft.content).not.toContain(fakeGhToken);
      expect(res.data.draft.content).toContain('[REDACTED_API_KEY]');
      expect(res.data.redactions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'api_key', target: 'content' }),
        ]),
      );
      expect(res.data.warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'email', target: 'content' }),
        ]),
      );
    }

    // Empty content is rejected
    nextDraft = {
      name: 'Empty Draft',
      description: 'Desc',
      content: '   \n\t  ',
    };
    const emptyContentRes = await alice.ws.request('skills.draftFromSession', {
      sessionId: group.id,
    });
    expect(emptyContentRes.ok).toBe(false);
    if (!emptyContentRes.ok) {
      expect(emptyContentRes.code).toBe('INTERNAL_ERROR');
    }
  });

  it('truncates long transcripts accurately while reporting full sourceMessageCount', () => {
    const messages: ChatMessageDto[] = Array.from({ length: 30 }, (_, idx) => ({
      id: `msg-${idx}`,
      role: idx % 2 === 0 ? 'user' : 'assistant',
      content: `Step ${idx}: ${'x'.repeat(1_500)}`,
      createdAt: '2026-01-01T00:00:00.000Z',
    }));
    const excerpt = buildTranscriptExcerpt(messages, new Map());
    expect(excerpt.sourceMessageCount).toBe(30);
    expect(excerpt.truncated).toBe(true);
    expect(excerpt.text.length).toBeLessThanOrEqual(24_000);
    expect(excerpt.text).toContain('Step 0:');
    expect(excerpt.text).toContain('Step 29:');
  });

  it('enforces per-instance single-flight RATE_LIMITED and releases lock on success, error, timeout, and socket close', async () => {
    let mode: 'hold' | 'throw' | 'timeout' | 'ok' = 'hold';
    let releaseHold: (() => void) | null = null;
    let signalAborted = false;
    let inGenerateResolve: (() => void) | null = null;

    const { repository, connectUser } = await boot({
      timeoutMs: 80,
      generator: {
        async generate(input) {
          signalAborted = false;
          input.signal.addEventListener('abort', () => {
            signalAborted = true;
          });
          inGenerateResolve?.();
          inGenerateResolve = null;

          if (mode === 'hold' || mode === 'timeout') {
            await new Promise<void>((resolve, reject) => {
              releaseHold = resolve;
              input.signal.addEventListener(
                'abort',
                () => reject(new Error('aborted')),
                { once: true },
              );
            });
          }
          if (mode === 'throw') {
            throw new Error('upstream boom');
          }
          return {
            name: 'Recovered Skill',
            description: 'Works after lock release.',
            content: '## Steps\n1. Verify recovery.',
          };
        },
      },
    });

    const alice = await connectUser('alice-lock@example.com');
    const bot = (await repository.listBotsByUserId(alice.user.id))[0]!;
    const group = await repository.createGroup({
      userId: alice.user.id,
      name: 'Lock Group',
      memberBotIds: [bot.id],
    });
    await appendGroupMessage(repository, group.id, {
      id: 'l-1',
      role: 'user',
      content: 'Do repeatable thing.',
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    // 1. Concurrent overlap -> RATE_LIMITED, then normal completion releases lock
    let entered = new Promise<void>((r) => {
      inGenerateResolve = r;
    });
    const firstP = alice.ws.request<SkillsDraftFromSessionResult>(
      'skills.draftFromSession',
      { sessionId: group.id },
    );
    await entered;

    const overlapRes = await alice.ws.request('skills.draftFromSession', {
      sessionId: group.id,
    });
    expect(overlapRes.ok).toBe(false);
    if (!overlapRes.ok) {
      expect(overlapRes.code).toBe('RATE_LIMITED');
    }
    releaseHold!();
    const firstRes = await firstP;
    expect(firstRes.ok).toBe(true);

    // 2. Generator error releases lock
    mode = 'throw';
    const errRes = await alice.ws.request('skills.draftFromSession', {
      sessionId: group.id,
    });
    expect(errRes.ok).toBe(false);

    mode = 'ok';
    const afterErrRes = await alice.ws.request('skills.draftFromSession', {
      sessionId: group.id,
    });
    expect(afterErrRes.ok).toBe(true);

    // 3. Timeout returns REQUEST_TIMEOUT, aborts signal, and releases lock
    mode = 'timeout';
    const timeoutRes = await alice.ws.request('skills.draftFromSession', {
      sessionId: group.id,
    });
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) {
      expect(timeoutRes.code).toBe('REQUEST_TIMEOUT');
    }
    expect(signalAborted).toBe(true);

    mode = 'ok';
    const afterTimeoutRes = await alice.ws.request('skills.draftFromSession', {
      sessionId: group.id,
    });
    expect(afterTimeoutRes.ok).toBe(true);

    // 4. Client socket close aborts signal and releases lock for a new socket
    mode = 'hold';
    entered = new Promise<void>((r) => {
      inGenerateResolve = r;
    });
    alice.ws.sendOnly('skills.draftFromSession', { sessionId: group.id });
    await entered;
    alice.ws.close();
    // Wait briefly for close event to propagate and finally block to release lock
    for (let i = 0; i < 30 && !signalAborted; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(signalAborted).toBe(true);

    const aliceReconnected = await connectUser('alice-lock@example.com');
    mode = 'ok';
    const afterCloseRes = await aliceReconnected.ws.request(
      'skills.draftFromSession',
      { sessionId: group.id },
    );
    expect(afterCloseRes.ok).toBe(true);
  });

  it('returns SERVICE_UNAVAILABLE when default Anthropic credentials are absent', async () => {
    const { repository, connectUser } = await boot({ omitGenerator: true });
    const alice = await connectUser('alice-nocreds@example.com');
    const bot = (await repository.listBotsByUserId(alice.user.id))[0]!;
    const group = await repository.createGroup({
      userId: alice.user.id,
      name: 'No Creds Group',
      memberBotIds: [bot.id],
    });
    await appendGroupMessage(repository, group.id, {
      id: 'nc-1',
      role: 'user',
      content: 'Need a skill.',
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    const res = await alice.ws.request('skills.draftFromSession', {
      sessionId: group.id,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('SERVICE_UNAVAILABLE');
    }
  });
});
