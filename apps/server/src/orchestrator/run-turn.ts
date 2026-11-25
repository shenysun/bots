import { randomUUID } from 'node:crypto';
import type { ThreadMessageDto } from '@bots/protocol';
import type { CloudSandboxManager } from '../execution/cloud-sandbox-manager.js';
import type {
  ExecutionTargetRouter,
  ResolvedExecutionTarget,
} from '../execution/execution-target-router.js';
import {
  createExecutionTargetMcpServer,
  createExecutionTargetToolDispatcher,
} from '../mcp/execution-target-mcp.js';
import {
  createSelfConfigMcpServer,
  createSelfConfigToolDispatcher,
} from '../mcp/self-config-mcp.js';
import type { WsConnectionRegistry } from '../ws/connection.js';
import {
  computeAllowedTools,
  computeDisallowedTools,
} from './claude-sdk-runner.js';
import {
  toAssistantMessage,
  type ActiveRun,
  type OpenedRun,
  type StreamOutcome,
} from './run-state.js';
import type { InterruptedTurnDeps } from './run-transcript.js';
import {
  buildBotSystemPrompt,
  computeBotConfigFingerprint,
} from './system-prompt.js';
import type { InferenceRunner, InferenceStreamEvent } from './types.js';

/** What running a turn needs, and what writing its transcript needs. */
export interface RunTurnDeps extends InterruptedTurnDeps {
  readonly runner: InferenceRunner;
  readonly registry: WsConnectionRegistry;
  readonly model: string;
  readonly cloudSandboxManager?: CloudSandboxManager;
  readonly executionTargetRouter?: ExecutionTargetRouter;
}

type WithRun<Outcome, Run> = Outcome & {
  readonly run: Run;
  readonly mutatedBotIds: ReadonlySet<string>;
};

/**
 * How a turn ended, with the run as that left it. A run that failed before its
 * lease was taken never opened, so nothing of it streamed.
 */
export type TurnResult =
  | WithRun<Extract<StreamOutcome, { kind: 'completed' }>, OpenedRun>
  | WithRun<Extract<StreamOutcome, { kind: 'cancelled' }>, OpenedRun>
  | WithRun<Extract<StreamOutcome, { kind: 'failed' }>, ActiveRun>;

/** What a turn reports to its orchestrator as it goes. */
export interface RunTurnSinks {
  /**
   * Called once the run's lease is open, before anything of the turn is
   * written.
   */
  onOpen(run: OpenedRun): void;
  /** Called per model event, and returns the run as that event changed it. */
  onEvent(run: OpenedRun, event: InferenceStreamEvent): OpenedRun;
}

/**
 * Streams one turn of `run` to its end and reports how it ended. The run is
 * opened first, then each of its model events is handed to `onEvent`.
 */
export async function streamRunTurn(
  run: ActiveRun,
  deps: RunTurnDeps,
  sinks: RunTurnSinks,
): Promise<TurnResult> {
  const mutatedBotIds = new Set<string>();
  try {
    const opened = await openRun(run, deps);
    sinks.onOpen(opened);
    return await pumpTurn(opened, deps, sinks.onEvent, mutatedBotIds);
  } catch (error) {
    return { kind: 'failed', run, error, mutatedBotIds };
  }
}

async function resolveTurnExecutionTarget(
  run: ActiveRun,
  deps: RunTurnDeps,
): Promise<ResolvedExecutionTarget | null> {
  if (deps.executionTargetRouter) {
    return deps.executionTargetRouter.resolveForTurn({
      userId: run.userId,
      bot: run.bot,
      signal: run.controller.signal,
    });
  }
  if (
    run.bot.executionEnabled &&
    run.bot.targetPreference !== 'prefer_desktop' &&
    deps.cloudSandboxManager
  ) {
    return {
      kind: 'cloud_sandbox',
      targetKey: 'cloud_sandbox',
      available: true,
      target: deps.cloudSandboxManager.getTargetForBot(run.userId, run.bot.id),
      promptContext: { kind: 'cloud_sandbox', botId: run.bot.id },
    };
  }
  return null;
}

/**
 * Takes the Thread's lease and notes where the turn's own transcript entries
 * start.
 */
async function openRun(run: ActiveRun, deps: RunTurnDeps): Promise<OpenedRun> {
  const resolvedExecutionTarget = await resolveTurnExecutionTarget(run, deps);
  const lease = await deps.leases.acquire(
    run.threadId,
    run.sdkSessionId,
    run.bot.id,
    computeBotConfigFingerprint(run.bot, resolvedExecutionTarget?.targetKey),
  );
  const transcript = lease.sdkSessionId
    ? await deps.sessionStore.loadMainTranscript(lease.sdkSessionId)
    : null;
  const systemPrompt = resolvedExecutionTarget
    ? buildBotSystemPrompt(run.bot, resolvedExecutionTarget.promptContext)
    : run.systemPrompt;
  return {
    ...run,
    systemPrompt,
    sdkSessionId: lease.sdkSessionId,
    claudeConfigDir: lease.claudeConfigDir,
    baselineEntryCount: transcript?.length ?? 0,
    resolvedExecutionTarget,
  };
}

async function pumpTurn(
  initial: OpenedRun,
  deps: RunTurnDeps,
  onEvent: RunTurnSinks['onEvent'],
  mutatedBotIds: Set<string>,
): Promise<TurnResult> {
  let run = initial;
  let completedMessage: ThreadMessageDto | null = null;
  const selfConfigCtx = {
    userId: run.userId,
    currentBotId: run.bot.id,
    repository: deps.repository,
    registry: deps.registry,
    onBotMutated: (mutatedBotId: string) => {
      mutatedBotIds.add(mutatedBotId);
      void deps.executionTargetRouter?.broadcastStatus(run.userId);
    },
  };
  const executionTargetCtx = run.resolvedExecutionTarget
    ? {
        executionEnabled: true,
        target: run.resolvedExecutionTarget.target,
      }
    : null;

  try {
    const stream = deps.runner.runTurn({
      threadId: run.threadId,
      bot: run.bot,
      userMessage: run.prompt,
      systemPrompt: run.systemPrompt,
      model: deps.model,
      resumeSessionId: run.sdkSessionId,
      claudeConfigDir: run.claudeConfigDir,
      sessionStore: deps.sessionStore,
      signal: run.controller.signal,
      disallowedTools: computeDisallowedTools(
        run.bot.webSearchEnabled,
        Boolean(executionTargetCtx),
      ),
      allowedTools: computeAllowedTools(
        run.bot.webSearchEnabled,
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
      if (event.type === 'completed') {
        completedMessage = event.message;
      } else if (event.type === 'session_id') {
        run = await bindSession(run, event.sessionId, deps);
      } else {
        run = onEvent(run, event);
      }
    }
  } catch (error) {
    // A stop aborts the stream, which surfaces as an error: it is a cancel.
    return run.controller.signal.aborted
      ? { kind: 'cancelled', run, mutatedBotIds }
      : { kind: 'failed', run, error, mutatedBotIds };
  }

  if (run.controller.signal.aborted) {
    return { kind: 'cancelled', run, mutatedBotIds };
  }
  const fallback = toAssistantMessage(run.projection, randomUUID());
  return {
    kind: 'completed',
    run,
    message: completedMessage ?? fallback,
    mutatedBotIds,
  };
}

async function bindSession(
  run: OpenedRun,
  sdkSessionId: string,
  deps: RunTurnDeps,
): Promise<OpenedRun> {
  deps.leases.bindSession(run.threadId, sdkSessionId);
  if (sdkSessionId === run.sdkSessionId) {
    return run;
  }
  await deps.repository.updateThreadSdkSessionId(
    run.threadId,
    run.userId,
    sdkSessionId,
  );
  return { ...run, sdkSessionId };
}
