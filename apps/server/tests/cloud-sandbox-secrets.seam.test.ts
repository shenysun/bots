import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildServer, type BotsServerContext } from '../src/app.js';
import { parseServerEnv } from '../src/config/env.js';
import { InMemoryCloudSandboxDriver } from '../src/execution/memory-sandbox-driver.js';
import {
  COMPUTER_MCP_SERVER_NAME,
  type ComputerExecutionToolName,
} from '../src/mcp/computer-mcp.js';
import type {
  InferenceRunRequest,
  InferenceRunner,
  InferenceStreamEvent,
} from '../src/orchestrator/types.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { encryptSecretValue } from '../src/secrets/crypto.js';

interface PlannedStep {
  readonly taintBefore?: boolean;
  readonly name: ComputerExecutionToolName;
  readonly args: unknown;
}

class SecretSeamRunner implements InferenceRunner {
  readonly requests: InferenceRunRequest[] = [];
  readonly toolResults: Array<{ name: string; res: unknown }> = [];
  private plans: PlannedStep[][] = [];

  enqueue(steps: PlannedStep[]): void {
    this.plans.push(steps);
  }

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    this.requests.push(request);
    const sessionId = request.resumeSessionId ?? `sdk-sec-${randomUUID()}`;
    yield { type: 'session_id', sessionId };

    const steps = this.plans.shift() ?? [];
    const now = new Date().toISOString();
    const userUuid = randomUUID();
    const assistantUuid = randomUUID();

    await request.sessionStore.append(
      { projectKey: 'bots', sessionId },
      [
        {
          type: 'user',
          uuid: userUuid,
          parentUuid: null,
          sessionId,
          timestamp: now,
          message: { role: 'user', content: request.userMessage },
        },
      ],
    );

    const toolUseBlocks: Array<{
      type: 'tool_use';
      id: string;
      name: string;
      input: unknown;
    }> = [];
    const toolResultBlocks: Array<{
      type: 'tool_result';
      tool_use_id: string;
      content: string;
      is_error: boolean;
    }> = [];

    for (const step of steps) {
      if (step.taintBefore) {
        request.onExternalContentRead?.('web');
      }
      const toolCallId = `tc-${randomUUID().slice(0, 8)}`;
      const mcpName = `mcp__${COMPUTER_MCP_SERVER_NAME}__${step.name}`;
      yield {
        type: 'tool_started',
        toolCallId,
        name: mcpName,
        summary: step.name,
        input: step.args,
      };
      const res = await request.computerTools.invoke(step.name, step.args);
      this.toolResults.push({ name: step.name, res });
      yield {
        type: 'tool_completed',
        toolCallId,
        name: mcpName,
        summary: `${step.name}: ${res.code}`,
        output: res,
        isError: !res.ok,
      };
      toolUseBlocks.push({
        type: 'tool_use',
        id: toolCallId,
        name: mcpName,
        input: step.args,
      });
      toolResultBlocks.push({
        type: 'tool_result',
        tool_use_id: toolCallId,
        content: JSON.stringify(res),
        is_error: !res.ok,
      });
    }

    const replyText = 'Finished secret command.';
    yield { type: 'text_delta', delta: replyText };

    const entries = [
      {
        type: 'assistant' as const,
        uuid: assistantUuid,
        parentUuid: userUuid,
        sessionId,
        timestamp: new Date().toISOString(),
        message: {
          role: 'assistant' as const,
          content:
            toolUseBlocks.length > 0
              ? toolUseBlocks
              : [{ type: 'text' as const, text: replyText }],
        },
      },
      ...(toolResultBlocks.length > 0
        ? [
            {
              type: 'user' as const,
              uuid: randomUUID(),
              parentUuid: assistantUuid,
              sessionId,
              timestamp: new Date().toISOString(),
              message: { role: 'user' as const, content: toolResultBlocks },
            },
            {
              type: 'assistant' as const,
              uuid: randomUUID(),
              parentUuid: assistantUuid,
              sessionId,
              timestamp: new Date().toISOString(),
              message: {
                role: 'assistant' as const,
                content: [{ type: 'text' as const, text: replyText }],
              },
            },
          ]
        : []),
    ];

    await request.sessionStore.append({ projectKey: 'bots', sessionId }, entries);
    yield {
      type: 'completed',
      message: {
        id: assistantUuid,
        role: 'assistant',
        content: replyText,
        createdAt: new Date().toISOString(),
      },
    };
  }
}

async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for: ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

describe('Cloud Sandbox masked secrets seam (run-turn, RunBuffer, BotsSessionStore)', () => {
  const servers: BotsServerContext[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.app.close();
    }
  });

  async function bootServer() {
    const repository = new InMemoryBotsRepository();
    const driver = new InMemoryCloudSandboxDriver();
    const runner = new SecretSeamRunner();
    const env = parseServerEnv({
      NODE_ENV: 'test',
      PORT: '0',
      SESSION_SECRET: 'test-session-secret-cloud-secrets-seam-1234',
      BOTS_LLM_MODEL: 'claude-sonnet-4-6',
    });
    const ctx = await buildServer({
      env,
      repository,
      sandboxDriver: driver,
      inferenceRunner: runner,
      disableChannelStartup: true,
      disableDigestStartup: true,
    });
    servers.push(ctx);
    const { user, defaultBot: bot } = await repository.createUserWithDefaultBot({
      email: 'seam-secrets@example.com',
      passwordHash: 'hash',
      displayName: 'Seam Secrets',
    });
    const updatedBot = await repository.updateBot(bot.id, user.id, {
      executionEnabled: true,
      targetPreference: 'cloud_only',
    });
    return { ctx, repository, driver, runner, user, bot: updatedBot! };
  }

  it('wires mounted secret prompt metadata, injects envs on Cloud Sandbox, and scrubs RunBuffer frames and BotsSessionStore transcript', async () => {
    const { ctx, repository, driver, runner, user, bot } = await bootServer();
    const rawSecret = 'sec_test_transcript_proof_55667788';
    const secret = await repository.createSecret({
      userId: user.id,
      name: 'STRIPE_KEY',
      description: 'Stripe billing key',
      encryptedValue: encryptSecretValue(rawSecret, ctx.secretEncryptionKey),
      targetScope: 'both',
    });
    await repository.setBotSecrets(bot.id, user.id, [secret.id]);

    driver.setCommandHandler(async (cmd, options, instance) => {
      if (cmd === 'dump-and-write') {
        const val = options.envs?.STRIPE_KEY ?? '';
        await instance.writeFileText(
          `/home/user/workspace/bots/${bot.id}/dump.txt`,
          `saved=${val}\n`,
        );
        return { exitCode: 0, stdout: `out=${val}\n`, stderr: `err=${val}\n` };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    runner.enqueue([
      {
        name: 'shell',
        args: { command: 'dump-and-write', secrets: ['STRIPE_KEY'] },
      },
      {
        name: 'read_file',
        args: { path: 'dump.txt' },
      },
    ]);

    let completed = false;
    const origBroadcast = ctx.registry.broadcastFrame.bind(ctx.registry);
    ctx.registry.broadcastFrame = (uid, frame) => {
      if (
        uid === user.id &&
        frame.type === 'event' &&
        frame.event === 'chat.run.completed'
      ) {
        completed = true;
      }
      return origBroadcast(uid, frame);
    };

    const started = await ctx.orchestrator.startChatTurn({
      userId: user.id,
      sessionId: bot.id,
      content: 'Run billing check',
    });

    await waitFor(() => completed, 'chat.run.completed');

    // Replay all buffered frames from RunBuffer via subscribeSession.
    let bufferedFrames: readonly unknown[] = [];
    await ctx.orchestrator.subscribeSession(
      {
        userId: user.id,
        sessionId: bot.id,
        runId: started.runId ?? undefined,
        afterSeq: 0,
      },
      (_result, frames) => {
        bufferedFrames = frames;
      },
    );
    expect(bufferedFrames.length).toBeGreaterThan(0);

    // System prompt includes mounted secret metadata, never raw values.
    const prompt = runner.requests[0]?.systemPrompt ?? '';
    expect(prompt).toContain('# Mounted Execution Secrets');
    expect(prompt).toContain('`STRIPE_KEY`');
    expect(prompt).toContain('Stripe billing key');
    expect(prompt).not.toContain(rawSecret);

    // RunBuffer stream frames contain [REDACTED:STRIPE_KEY] and zero plaintext.
    const serializedFrames = JSON.stringify(bufferedFrames);
    expect(serializedFrames).toContain('[REDACTED:STRIPE_KEY]');
    expect(serializedFrames).not.toContain(rawSecret);

    // BotsSessionStore persisted Thread transcript contains [REDACTED:STRIPE_KEY] and zero plaintext.
    const botRecord = await repository.findBotRecordByIdForUser(bot.id, user.id);
    expect(botRecord?.sdkSessionId).toBeTruthy();
    const transcript = await ctx.sessionStore.loadMainTranscript(
      botRecord!.sdkSessionId!,
    );
    expect(transcript).toBeTruthy();
    const serializedTranscript = JSON.stringify(transcript);
    expect(serializedTranscript).toContain('[REDACTED:STRIPE_KEY]');
    expect(serializedTranscript).not.toContain(rawSecret);
  });

  it('triggers single-use Cloud Sandbox approval on a tainted turn through buildServer and fails closed if revoked while pending', async () => {
    const { ctx, repository, runner, user, bot } = await bootServer();
    const rawSecret = 'sec_test_tainted_seam_99001122';
    const secret = await repository.createSecret({
      userId: user.id,
      name: 'DEPLOY_TOKEN',
      encryptedValue: encryptSecretValue(rawSecret, ctx.secretEncryptionKey),
      targetScope: 'cloud_sandbox',
    });
    await repository.setBotSecrets(bot.id, user.id, [secret.id]);

    runner.enqueue([
      {
        taintBefore: true,
        name: 'shell',
        args: { command: 'echo $DEPLOY_TOKEN', secrets: ['DEPLOY_TOKEN'] },
      },
    ]);

    const started = await ctx.orchestrator.startChatTurn({
      userId: user.id,
      sessionId: bot.id,
      content: 'Fetch page and deploy',
    });

    await waitFor(
      () => ctx.approvalCoordinator.listPendingByUser(user.id).length === 1,
      'pending Cloud Sandbox secret approval',
    );
    const pending = ctx.approvalCoordinator.listPendingByUser(user.id)[0]!;
    expect(pending.machineId).toBe('cloud_sandbox');
    expect(pending.secretNames).toEqual(['DEPLOY_TOKEN']);

    // Revoke secret while approval is pending, then approve allow_once.
    await repository.deleteSecret(secret.id, user.id);
    const resolved = ctx.approvalCoordinator.resolveApproval({
      userId: user.id,
      sessionId: bot.id,
      runId: started.runId!,
      approvalId: pending.approvalId,
      decision: 'allow_once',
    });
    expect(resolved.resolved).toBe(true);

    await waitFor(
      () => runner.toolResults.length === 1,
      'revoked tool call settlement',
    );
    const toolRes = runner.toolResults[0]?.res as {
      ok: boolean;
      code: string;
      message: string;
    };
    expect(toolRes.ok).toBe(false);
    expect(toolRes.code).toBe('VALIDATION_ERROR');
    expect(toolRes.message).not.toContain(rawSecret);
  });
});
