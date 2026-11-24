import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ThreadMessageDto } from '@bots/protocol';
import type { CloudSandboxManager } from '../execution/cloud-sandbox-manager.js';
import {
  createExecutionTargetMcpServer,
  createExecutionTargetToolDispatcher,
} from '../mcp/execution-target-mcp.js';
import {
  createSelfConfigMcpServer,
  createSelfConfigToolDispatcher,
} from '../mcp/self-config-mcp.js';
import type { BotsRepository } from '../repositories/types.js';
import { projectTranscriptToMessages } from '../transcript/projection.js';
import { BotsSessionStore } from '../transcript/session-store.js';
import type { WsConnectionRegistry } from '../ws/gateway.js';
import {
  computeAllowedTools,
  computeDisallowedTools,
} from './claude-sdk-runner.js';
import {
  buildBotSystemPrompt,
  computeBotConfigFingerprint,
  deriveThreadTitle,
} from './system-prompt.js';
import type { InferenceRunner } from './types.js';

interface ThreadLease {
  threadId: string;
  botId: string;
  botConfigFingerprint: string;
  claudeConfigDir: string;
  sdkSessionId: string | null;
  activeRuns: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface ThreadOrchestratorOptions {
  repository: BotsRepository;
  sessionStore: BotsSessionStore;
  runner: InferenceRunner;
  registry: WsConnectionRegistry;
  model: string;
  leaseTtlMs: number;
  cloudSandboxManager?: CloudSandboxManager;
}

export class ThreadOrchestrator {
  private readonly leases = new Map<string, ThreadLease>();
  private readonly releasingLeases = new Map<string, Promise<void>>();
  private readonly threadQueue = new Map<string, Promise<void>>();

  constructor(private readonly deps: ThreadOrchestratorOptions) {}

  getActiveLeaseCount(): number {
    return this.leases.size;
  }

  hasActiveLease(threadId: string): boolean {
    return this.leases.has(threadId);
  }

  async loadThreadMessages(
    threadId: string,
    userId: string,
  ): Promise<ThreadMessageDto[] | null> {
    const thread = await this.deps.repository.findThreadByIdForUser(
      threadId,
      userId,
    );
    if (!thread) {
      return null;
    }
    if (!thread.sdkSessionId) {
      return [];
    }
    const entries = await this.deps.sessionStore.loadMainTranscript(
      thread.sdkSessionId,
    );
    if (!entries) {
      return [];
    }
    return projectTranscriptToMessages(entries);
  }

  async releaseLease(threadId: string): Promise<void> {
    const inFlight = this.releasingLeases.get(threadId);
    if (inFlight) {
      await inFlight;
      return;
    }

    const lease = this.leases.get(threadId);
    if (!lease) {
      return;
    }
    if (lease.idleTimer) {
      clearTimeout(lease.idleTimer);
      lease.idleTimer = null;
    }

    const releasePromise = (async () => {
      try {
        await rm(lease.claudeConfigDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
      } finally {
        if (this.leases.get(threadId) === lease) {
          this.leases.delete(threadId);
        }
      }
    })();

    this.releasingLeases.set(threadId, releasePromise);
    try {
      await releasePromise;
    } finally {
      if (this.releasingLeases.get(threadId) === releasePromise) {
        this.releasingLeases.delete(threadId);
      }
    }
  }

  async releaseLeasesForBot(botId: string): Promise<void> {
    const matchingThreadIds = [...this.leases.values()]
      .filter((lease) => lease.botId === botId)
      .map((lease) => lease.threadId);
    await Promise.all(matchingThreadIds.map((id) => this.releaseLease(id)));
  }

  async dispose(): Promise<void> {
    const threadIds = [...this.leases.keys()];
    await Promise.all(threadIds.map((id) => this.releaseLease(id)));
  }

  async startChatTurn(input: {
    userId: string;
    threadId: string;
    content: string;
  }): Promise<{ runId: string; threadId: string }> {
    const thread = await this.deps.repository.findThreadByIdForUser(
      input.threadId,
      input.userId,
    );
    if (!thread) {
      throw new ThreadNotFoundError(input.threadId);
    }

    const bot = await this.deps.repository.findBotByIdForUser(
      thread.botId,
      input.userId,
    );
    if (!bot) {
      throw new ThreadNotFoundError(input.threadId);
    }

    const runId = randomUUID();
    const prev = this.threadQueue.get(input.threadId) ?? Promise.resolve();
    const next = prev
      .then(() =>
        this.executeTurn({
          runId,
          userId: input.userId,
          threadId: input.threadId,
          content: input.content,
        }),
      )
      .catch(() => undefined);

    this.threadQueue.set(input.threadId, next);
    void next.finally(() => {
      if (this.threadQueue.get(input.threadId) === next) {
        this.threadQueue.delete(input.threadId);
      }
    });

    return { runId, threadId: input.threadId };
  }

  private async acquireLease(
    threadId: string,
    botId: string,
    botConfigFingerprint: string,
    persistedSessionId: string | null,
  ): Promise<ThreadLease> {
    const inFlightRelease = this.releasingLeases.get(threadId);
    if (inFlightRelease) {
      await inFlightRelease;
    }

    const existing = this.leases.get(threadId);
    if (existing) {
      if (existing.botConfigFingerprint !== botConfigFingerprint) {
        await this.releaseLease(threadId);
      } else {
        if (existing.idleTimer) {
          clearTimeout(existing.idleTimer);
          existing.idleTimer = null;
        }
        if (!existing.sdkSessionId && persistedSessionId) {
          existing.sdkSessionId = persistedSessionId;
        }
        return existing;
      }
    }

    const rawConfigDir = await mkdtemp(join(tmpdir(), 'bots-claude-cfg-'));
    const canonicalConfigDir = await realpath(rawConfigDir);
    const lease: ThreadLease = {
      threadId,
      botId,
      botConfigFingerprint,
      claudeConfigDir: canonicalConfigDir,
      sdkSessionId: persistedSessionId,
      activeRuns: 0,
      idleTimer: null,
    };
    this.leases.set(threadId, lease);
    return lease;
  }

  private scheduleLeaseIdleTimeout(lease: ThreadLease): void {
    if (lease.activeRuns > 0 || !this.leases.has(lease.threadId)) {
      return;
    }
    if (lease.idleTimer) {
      clearTimeout(lease.idleTimer);
    }
    lease.idleTimer = setTimeout(() => {
      void this.releaseLease(lease.threadId);
    }, this.deps.leaseTtlMs);
    lease.idleTimer.unref?.();
  }

  private async executeTurn(params: {
    runId: string;
    userId: string;
    threadId: string;
    content: string;
  }): Promise<void> {
    const latestThread = await this.deps.repository.findThreadByIdForUser(
      params.threadId,
      params.userId,
    );
    if (!latestThread) {
      return;
    }

    const latestBot = await this.deps.repository.findBotByIdForUser(
      latestThread.botId,
      params.userId,
    );
    if (!latestBot) {
      return;
    }

    const fingerprint = computeBotConfigFingerprint(latestBot);
    const lease = await this.acquireLease(
      params.threadId,
      latestBot.id,
      fingerprint,
      latestThread.sdkSessionId,
    );
    lease.activeRuns += 1;

    const userMessage: ThreadMessageDto = {
      id: randomUUID(),
      role: 'user',
      content: params.content,
      createdAt: new Date().toISOString(),
    };

    this.deps.registry.broadcastToUser(params.userId, 'chat.run.started', {
      threadId: params.threadId,
      runId: params.runId,
      botId: latestBot.id,
      userMessage,
    });

    const isFirstTurn = latestThread.sdkSessionId === null;
    const shouldAutoTitle =
      isFirstTurn && latestThread.title === 'New Thread';

    const mutatedBotIds = new Set<string>();
    const selfConfigCtx = {
      userId: params.userId,
      currentBotId: latestBot.id,
      repository: this.deps.repository,
      registry: this.deps.registry,
      onBotMutated: (mutatedBotId: string) => {
        mutatedBotIds.add(mutatedBotId);
      },
    };

    let finalized = false;
    const finalizeLease = async () => {
      if (finalized) {
        return;
      }
      finalized = true;
      lease.activeRuns = Math.max(0, lease.activeRuns - 1);
      if (mutatedBotIds.size > 0) {
        await Promise.all(
          [...mutatedBotIds].map((id) => this.releaseLeasesForBot(id)),
        );
      } else {
        this.scheduleLeaseIdleTimeout(lease);
      }
    };

    try {
      let completedMessage: ThreadMessageDto | null = null;
      const executionTargetCtx =
        latestBot.executionEnabled && this.deps.cloudSandboxManager
          ? {
              executionEnabled: true,
              target: this.deps.cloudSandboxManager.getTargetForBot(
                params.userId,
                latestBot.id,
              ),
            }
          : null;

      const stream = this.deps.runner.runTurn({
        threadId: params.threadId,
        bot: latestBot,
        userMessage: params.content,
        systemPrompt: buildBotSystemPrompt(latestBot),
        model: this.deps.model,
        resumeSessionId: lease.sdkSessionId,
        claudeConfigDir: lease.claudeConfigDir,
        sessionStore: this.deps.sessionStore,
        disallowedTools: computeDisallowedTools(
          latestBot.webSearchEnabled,
          Boolean(executionTargetCtx),
        ),
        allowedTools: computeAllowedTools(
          latestBot.webSearchEnabled,
          Boolean(executionTargetCtx),
        ),
        selfConfigMcpServer: createSelfConfigMcpServer(selfConfigCtx),
        selfConfigTools: createSelfConfigToolDispatcher(selfConfigCtx),
        ...(executionTargetCtx
          ? {
              executionTargetMcpServer:
                createExecutionTargetMcpServer(executionTargetCtx),
              executionTargetTools:
                createExecutionTargetToolDispatcher(executionTargetCtx),
            }
          : {}),
      });

      for await (const event of stream) {
        switch (event.type) {
          case 'session_id': {
            if (event.sessionId !== lease.sdkSessionId) {
              lease.sdkSessionId = event.sessionId;
              await this.deps.repository.updateThreadSdkSessionId(
                params.threadId,
                params.userId,
                event.sessionId,
              );
            }
            break;
          }
          case 'thinking_delta': {
            this.deps.registry.broadcastToUser(
              params.userId,
              'chat.thinking.delta',
              {
                threadId: params.threadId,
                runId: params.runId,
                delta: event.delta,
              },
            );
            break;
          }
          case 'text_delta': {
            this.deps.registry.broadcastToUser(
              params.userId,
              'chat.text.delta',
              {
                threadId: params.threadId,
                runId: params.runId,
                delta: event.delta,
              },
            );
            break;
          }
          case 'tool_started': {
            this.deps.registry.broadcastToUser(
              params.userId,
              'chat.tool.started',
              {
                threadId: params.threadId,
                runId: params.runId,
                toolCallId: event.toolCallId,
                name: event.name,
                summary: event.summary,
                ...(event.input !== undefined ? { input: event.input } : {}),
              },
            );
            break;
          }
          case 'tool_completed': {
            this.deps.registry.broadcastToUser(
              params.userId,
              'chat.tool.completed',
              {
                threadId: params.threadId,
                runId: params.runId,
                toolCallId: event.toolCallId,
                name: event.name,
                summary: event.summary,
                ...(event.output !== undefined
                  ? { output: event.output }
                  : {}),
                ...(event.isError !== undefined
                  ? { isError: event.isError }
                  : {}),
              },
            );
            break;
          }
          case 'completed': {
            completedMessage = event.message;
            break;
          }
        }
      }

      if (shouldAutoTitle) {
        const nextTitle = deriveThreadTitle(params.content);
        await this.deps.repository.updateThreadTitle(
          params.threadId,
          params.userId,
          nextTitle,
        );
        const threads = await this.deps.repository.listThreadsByBotId(
          latestBot.id,
          params.userId,
        );
        this.deps.registry.broadcastToUser(params.userId, 'threads.updated', {
          botId: latestBot.id,
          threads,
        });
      }

      await finalizeLease();

      this.deps.registry.broadcastToUser(params.userId, 'chat.run.completed', {
        threadId: params.threadId,
        runId: params.runId,
        message: completedMessage ?? {
          id: randomUUID(),
          role: 'assistant',
          content: '',
          createdAt: new Date().toISOString(),
        },
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Inference turn failed';
      this.deps.registry.broadcastToUser(params.userId, 'chat.run.failed', {
        threadId: params.threadId,
        runId: params.runId,
        error: {
          code: 'INTERNAL_ERROR',
          message,
        },
      });
    } finally {
      await finalizeLease();
    }
  }
}

export class ThreadNotFoundError extends Error {
  constructor(threadId: string) {
    super(`Thread not found: ${threadId}`);
    this.name = 'ThreadNotFoundError';
  }
}
