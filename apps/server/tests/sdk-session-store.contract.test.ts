import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createComputerMcpServer,
  createComputerToolDispatcher,
} from '../src/mcp/computer-mcp.js';
import {
  createSelfConfigMcpServer,
  createSelfConfigToolDispatcher,
} from '../src/mcp/self-config-mcp.js';
import {
  ClaudeSdkInferenceRunner,
  computeAllowedTools,
  computeDisallowedTools,
  type SdkQueryFn,
} from '../src/orchestrator/claude-sdk-runner.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { BotsSessionStore } from '../src/transcript/session-store.js';
import { WsConnectionRegistry } from '../src/ws/gateway.js';

const HAS_SDK_AUTH = Boolean(
  process.env.ANTHROPIC_API_KEY ||
    process.env.BOTS_LLM_API_KEY ||
    process.env.ANTHROPIC_AUTH_TOKEN,
);

const REAL_SDK_ENABLED =
  process.env.BOTS_TEST_REAL_SDK === '1' && HAS_SDK_AUTH;

const TWO_MODEL_FIRST =
  process.env.BOTS_LLM_TIER_FAST ??
  process.env.BOTS_LLM_MODEL ??
  'claude-haiku-4-5-20251001';
const TWO_MODEL_SECOND =
  process.env.BOTS_LLM_TIER_DEEP ?? process.env.BOTS_LLM_MODEL_SECONDARY;

const TWO_MODEL_SDK_ENABLED =
  REAL_SDK_ENABLED &&
  Boolean(TWO_MODEL_SECOND) &&
  TWO_MODEL_FIRST !== TWO_MODEL_SECOND;

describe('Real Claude Agent SDK × SessionStore Cross-Temp-Dir Resume Contract', () => {
  it.skipIf(!REAL_SDK_ENABLED)(
    'resumes conversation across distinct realpath-normalized temp CLAUDE_CONFIG_DIRs with zero JSONL artifacts',
    async () => {
      const repository = new InMemoryBotsRepository();
      const { user, defaultBot } =
        await repository.createUserWithDefaultBot({
          email: 'sdk-contract@example.com',
          passwordHash: 'hash',
          displayName: 'SDK Contract',
        });
      const registry = new WsConnectionRegistry();
      const selfConfigCtx = {
        userId: user.id,
        currentBotId: defaultBot.id,
        repository,
        registry,
      };
      const selfConfigTools = createSelfConfigToolDispatcher(selfConfigCtx);
      const selfConfigMcpServer = createSelfConfigMcpServer(selfConfigCtx);
      const disallowedTools = computeDisallowedTools(
        defaultBot.webSearchEnabled,
        defaultBot.executionEnabled,
      );
      const allowedTools = computeAllowedTools(
        defaultBot.webSearchEnabled,
        defaultBot.executionEnabled,
      );

      const sessionStore = new BotsSessionStore(repository);
      const runner = new ClaudeSdkInferenceRunner({
        anthropicApiKey:
          process.env.BOTS_LLM_API_KEY ?? process.env.ANTHROPIC_API_KEY,
        anthropicAuthToken: process.env.ANTHROPIC_AUTH_TOKEN,
        anthropicBaseUrl:
          process.env.BOTS_LLM_BASE_URL ?? process.env.ANTHROPIC_BASE_URL,
      });

      const model = process.env.BOTS_LLM_MODEL ?? 'claude-haiku-4-5-20251001';
      const dir1 = realpathSync(mkdtempSync(join(tmpdir(), 'bots-sdk-t1-')));
      const dir2 = realpathSync(mkdtempSync(join(tmpdir(), 'bots-sdk-t2-')));

      let capturedSessionId: string | undefined;
      let turn2Reply = '';

      const computerCtx = { executionEnabled: false };
      const computerMcpServer = createComputerMcpServer(computerCtx);
      const computerTools = createComputerToolDispatcher(computerCtx);

      try {
        // Turn 1 in dir1
        for await (const event of runner.runTurn({
          sessionId: defaultBot.id,
          bot: defaultBot,
          model,
          systemPrompt: 'You are a concise assistant. Follow instructions exactly.',
          userMessage: 'Remember this exact secret token: ZEBRA-7492. Reply only ACK.',
          resumeSessionId: null,
          claudeConfigDir: dir1,
          sessionStore,
          disallowedTools,
          allowedTools,
          selfConfigMcpServer,
          selfConfigTools,
          computerMcpServer,
          computerTools,
        })) {
          if (event.type === 'session_id') {
            capturedSessionId = event.sessionId;
          }
        }

        expect(capturedSessionId).toBeTruthy();
        // Verify SessionStore persisted transcript entries
        const storedAfterTurn1 = await sessionStore.loadMainTranscript(
          capturedSessionId!,
        );
        expect(storedAfterTurn1).not.toBeNull();
        expect(storedAfterTurn1!.length).toBeGreaterThan(0);

        // Remove dir1 completely before turn 2
        rmSync(dir1, { recursive: true, force: true });

        // Turn 2 in dir2 with resumeSessionId
        for await (const event of runner.runTurn({
          sessionId: defaultBot.id,
          bot: defaultBot,
          model,
          systemPrompt: 'You are a concise assistant. Follow instructions exactly.',
          userMessage: 'What exact secret token did I ask you to remember?',
          resumeSessionId: capturedSessionId ?? null,
          claudeConfigDir: dir2,
          sessionStore,
          disallowedTools,
          allowedTools,
          selfConfigMcpServer,
          selfConfigTools,
          computerMcpServer,
          computerTools,
        })) {
          if (event.type === 'completed') {
            turn2Reply = event.message.content;
          }
        }

        expect(turn2Reply).toContain('ZEBRA-7492');

        // Verify no .jsonl files leaked in dir2
        const filesInDir2 = readdirSync(dir2, { recursive: true });
        expect(
          filesInDir2.some((entry) => String(entry).endsWith('.jsonl')),
        ).toBe(false);
      } finally {
        rmSync(dir1, { recursive: true, force: true });
        rmSync(dir2, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it.skipIf(!TWO_MODEL_SDK_ENABLED)(
    'switches between two distinct models on one resumed SDK session and records both in modelUsage',
    async () => {
      const { query: realQuery } = await import('@anthropic-ai/claude-agent-sdk');
      const capturedModelUsage: Array<Record<string, unknown>> = [];
      const recordingQuery: SdkQueryFn = (params) => {
        const inner = realQuery(params);
        return new Proxy(inner, {
          get(target, prop, receiver) {
            if (prop === Symbol.asyncIterator) {
              return async function* () {
                for await (const msg of target) {
                  if (
                    typeof msg === 'object' &&
                    msg !== null &&
                    'type' in msg &&
                    msg.type === 'result' &&
                    'modelUsage' in msg &&
                    typeof msg.modelUsage === 'object' &&
                    msg.modelUsage !== null
                  ) {
                    capturedModelUsage.push(
                      msg.modelUsage as Record<string, unknown>,
                    );
                  }
                  yield msg;
                }
              };
            }
            const value: unknown = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      };

      const repository = new InMemoryBotsRepository();
      const { user, defaultBot } =
        await repository.createUserWithDefaultBot({
          email: 'sdk-two-model@example.com',
          passwordHash: 'hash',
          displayName: 'SDK Two Model',
        });
      const registry = new WsConnectionRegistry();
      const selfConfigCtx = {
        userId: user.id,
        currentBotId: defaultBot.id,
        repository,
        registry,
      };
      const selfConfigTools = createSelfConfigToolDispatcher(selfConfigCtx);
      const selfConfigMcpServer = createSelfConfigMcpServer(selfConfigCtx);
      const disallowedTools = computeDisallowedTools(
        defaultBot.webSearchEnabled,
        defaultBot.executionEnabled,
      );
      const allowedTools = computeAllowedTools(
        defaultBot.webSearchEnabled,
        defaultBot.executionEnabled,
      );
      const computerCtx = { executionEnabled: false };
      const computerMcpServer = createComputerMcpServer(computerCtx);
      const computerTools = createComputerToolDispatcher(computerCtx);
      const sessionStore = new BotsSessionStore(repository);
      const runner = new ClaudeSdkInferenceRunner(
        {
          anthropicApiKey:
            process.env.BOTS_LLM_API_KEY ?? process.env.ANTHROPIC_API_KEY,
          anthropicAuthToken: process.env.ANTHROPIC_AUTH_TOKEN,
          anthropicBaseUrl:
            process.env.BOTS_LLM_BASE_URL ?? process.env.ANTHROPIC_BASE_URL,
        },
        recordingQuery,
      );

      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bots-sdk-2m-')));
      let capturedSessionId: string | undefined;
      let turn2Reply = '';
      try {
        for await (const event of runner.runTurn({
          sessionId: defaultBot.id,
          bot: defaultBot,
          model: TWO_MODEL_FIRST,
          systemPrompt: 'You are a concise assistant. Follow instructions exactly.',
          userMessage: 'Remember this exact code: ORCHID-4812. Reply only ACK.',
          resumeSessionId: null,
          claudeConfigDir: dir,
          sessionStore,
          disallowedTools,
          allowedTools,
          selfConfigMcpServer,
          selfConfigTools,
          computerMcpServer,
          computerTools,
        })) {
          if (event.type === 'session_id') {
            capturedSessionId = event.sessionId;
          }
        }

        expect(capturedSessionId).toBeTruthy();

        for await (const event of runner.runTurn({
          sessionId: defaultBot.id,
          bot: defaultBot,
          model: TWO_MODEL_SECOND!,
          systemPrompt: 'You are a concise assistant. Follow instructions exactly.',
          userMessage: 'What exact code did I ask you to remember?',
          resumeSessionId: capturedSessionId ?? null,
          claudeConfigDir: dir,
          sessionStore,
          disallowedTools,
          allowedTools,
          selfConfigMcpServer,
          selfConfigTools,
          computerMcpServer,
          computerTools,
        })) {
          if (event.type === 'completed') {
            turn2Reply = event.message.content;
          }
        }

        expect(turn2Reply).toContain('ORCHID-4812');
        expect(capturedModelUsage.length).toBeGreaterThanOrEqual(2);
        const turn1Models = Object.keys(capturedModelUsage[0] ?? {});
        const turn2Models = Object.keys(
          capturedModelUsage[capturedModelUsage.length - 1] ?? {},
        );
        expect(turn1Models.length).toBeGreaterThan(0);
        expect(turn2Models.length).toBeGreaterThan(0);
        expect(turn2Models.some((m) => !turn1Models.includes(m))).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
