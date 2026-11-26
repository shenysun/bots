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
} from '../src/orchestrator/claude-sdk-runner.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { BotsSessionStore } from '../src/transcript/session-store.js';
import { WsConnectionRegistry } from '../src/ws/gateway.js';

const REAL_SDK_ENABLED =
  process.env.BOTS_TEST_REAL_SDK === '1' &&
  Boolean(process.env.ANTHROPIC_API_KEY || process.env.BOTS_LLM_API_KEY);

describe('Real Claude Agent SDK × SessionStore Cross-Temp-Dir Resume Contract', () => {
  it.skipIf(!REAL_SDK_ENABLED)(
    'resumes conversation across distinct realpath-normalized temp CLAUDE_CONFIG_DIRs with zero JSONL artifacts',
    async () => {
      const repository = new InMemoryBotsRepository();
      const { user, defaultBot, initialThread } =
        await repository.createUserWithDefaultBotAndThread({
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
        anthropicBaseUrl: process.env.BOTS_LLM_BASE_URL,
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
          threadId: initialThread.id,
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
          threadId: initialThread.id,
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
});
