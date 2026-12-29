import { randomUUID } from 'node:crypto';
import {
  ArtifactKindSchema,
  TaintSourceSchema,
  type ArtifactKind,
  type ChatMessageDto,
} from '@bots/protocol';
import {
  HOST_TRANSCRIPT_PROJECT_KEY,
  type InferenceRunRequest,
  type InferenceRunner,
  type InferenceStreamEvent,
  type SessionStoreEntry,
} from '@bots/server/testing';
import {
  parseBrowserDirective,
  prepareBrowserDirective,
} from './scripted-browser.js';
import {
  executeBudgetDirective,
  parseBudgetDirective,
} from './scripted-budget.js';
import { unwrapGroupTurnPrompt } from './scripted-group.js';
import {
  parseSkillDirective,
  prepareSkillDirective,
  splitFirstPipe,
} from './scripted-self-config.js';

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('The turn was aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('The turn was aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function splitIntoChunks(text: string, chunkCount = 3): readonly string[] {
  if (text.length <= chunkCount) {
    return [text];
  }
  const size = Math.ceil(text.length / chunkCount);
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

interface PersistedToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
  readonly outputText: string;
  readonly isError: boolean;
}

async function persistTurn(
  request: InferenceRunRequest,
  sdkSessionId: string,
  replyText: string,
  toolCalls: readonly PersistedToolCall[] = [],
): Promise<ChatMessageDto> {
  const timestamp = new Date().toISOString();
  const messageId = randomUUID();

  const assistantBlocks: Array<Record<string, unknown>> = toolCalls.map(
    (toolCall) => ({
      type: 'tool_use',
      id: toolCall.id,
      name: toolCall.name,
      input: toolCall.input,
    }),
  );
  assistantBlocks.push({ type: 'text', text: replyText });

  const entries: SessionStoreEntry[] = [
    {
      type: 'user',
      uuid: randomUUID(),
      timestamp,
      message: { role: 'user', content: request.userMessage },
    },
    {
      type: 'assistant',
      uuid: messageId,
      timestamp,
      message: { role: 'assistant', content: assistantBlocks },
    },
  ];

  if (toolCalls.length > 0) {
    entries.push({
      type: 'user',
      uuid: randomUUID(),
      timestamp,
      message: {
        role: 'user',
        content: toolCalls.map((toolCall) => ({
          type: 'tool_result',
          tool_use_id: toolCall.id,
          content: toolCall.outputText,
          is_error: toolCall.isError,
        })),
      },
    });
  }

  await request.sessionStore.append(
    { projectKey: HOST_TRANSCRIPT_PROJECT_KEY, sessionId: sdkSessionId },
    entries,
  );

  return {
    id: messageId,
    role: 'assistant',
    content: replyText,
    createdAt: timestamp,
  };
}

const ROUTINE_META_PREFIX_RE = /^<bots_routine\s+meta="[^"]+"\s*\/>\r?\n?/;

function stripRoutineTagForReply(message: string): string {
  return message.replace(ROUTINE_META_PREFIX_RE, '').trim();
}

function defaultArtifactContent(kind: ArtifactKind, title: string): string {
  switch (kind) {
    case 'markdown':
      return `# ${title}\n\nScripted markdown artifact.`;
    case 'svg':
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><rect width="120" height="80" fill="#e2e8f0"/><text x="60" y="45" text-anchor="middle">${title}</text></svg>`;
    case 'mermaid':
      return `graph TD\n  A[${title}] --> B[Done]`;
    case 'html':
      return `<!doctype html><html><body><h1 data-e2e-artifact="true">${title}</h1></body></html>`;
  }
}

function parseDirective(message: string): {
  readonly kind:
    | 'shell'
    | 'shell-secrets'
    | 'delete-path'
    | 'run-trace'
    | 'handoff'
    | 'artifact'
    | 'artifact-state-get'
    | 'artifact-state-patch'
    | 'routine-webhook'
    | 'memory-save-user'
    | 'update-bot-persona'
    | 'memory-save'
    | 'create-bot'
    | 'mcp-call'
    | 'taint-mcp-call'
    | 'default';
  readonly arg: string;
  readonly artifactKind?: ArtifactKind;
} {
  const trimmed = stripRoutineTagForReply(message.trim());
  const shellSecretsMatch = /^\[e2e:shell-secrets\]\s+(.+)$/is.exec(trimmed);
  if (shellSecretsMatch?.[1]) {
    return { kind: 'shell-secrets', arg: shellSecretsMatch[1].trim() };
  }
  const shellMatch = /^\[e2e:shell\]\s+(.+)$/is.exec(trimmed);
  if (shellMatch?.[1]) {
    return { kind: 'shell', arg: shellMatch[1].trim() };
  }
  const deletePathMatch = /^\[e2e:delete_path\]\s+(.+)$/is.exec(trimmed);
  if (deletePathMatch?.[1]) {
    return { kind: 'delete-path', arg: deletePathMatch[1].trim() };
  }
  const runTraceMatch = /^\[e2e:run-trace\]\s*(.*)$/is.exec(trimmed);
  if (runTraceMatch) {
    return { kind: 'run-trace', arg: (runTraceMatch[1] ?? '').trim() };
  }
  const handoffMatch = /^\[e2e:handoff\]\s*(.*)$/is.exec(trimmed);
  if (handoffMatch) {
    return { kind: 'handoff', arg: (handoffMatch[1] ?? '').trim() };
  }
  const artifactStatePatchMatch = /^\[e2e:artifact-state-patch\]\s*(.*)$/is.exec(
    trimmed,
  );
  if (artifactStatePatchMatch) {
    return {
      kind: 'artifact-state-patch',
      arg: (artifactStatePatchMatch[1] ?? '').trim(),
    };
  }
  const artifactStateGetMatch = /^\[e2e:artifact-state-get\]\s*(.*)$/is.exec(
    trimmed,
  );
  if (artifactStateGetMatch) {
    return {
      kind: 'artifact-state-get',
      arg: (artifactStateGetMatch[1] ?? '').trim(),
    };
  }
  const artifactMatch = /^\[e2e:artifact(?::([a-z]+))?\]\s*(.*)$/is.exec(
    trimmed,
  );
  if (artifactMatch) {
    const rawKind = artifactMatch[1]?.toLowerCase();
    const parsedKind = rawKind
      ? ArtifactKindSchema.safeParse(rawKind)
      : { success: true as const, data: 'html' as const };
    if (parsedKind.success) {
      return {
        kind: 'artifact',
        artifactKind: parsedKind.data,
        arg: (artifactMatch[2] ?? '').trim(),
      };
    }
  }
  const routineMatch = /^\[e2e:routine-webhook\]\s*(.*)$/is.exec(trimmed);
  if (routineMatch) {
    return { kind: 'routine-webhook', arg: (routineMatch[1] ?? '').trim() };
  }
  const memorySaveUserMatch = /^\[e2e:memory-save-user\]\s+(.+)$/is.exec(
    trimmed,
  );
  if (memorySaveUserMatch?.[1]) {
    return {
      kind: 'memory-save-user',
      arg: memorySaveUserMatch[1].trim(),
    };
  }
  const updateBotPersonaMatch = /^\[e2e:update-bot-persona\]\s+(.+)$/is.exec(
    trimmed,
  );
  if (updateBotPersonaMatch?.[1]) {
    return {
      kind: 'update-bot-persona',
      arg: updateBotPersonaMatch[1].trim(),
    };
  }
  const memorySaveMatch = /^\[e2e:memory-save\]\s*(.+)$/is.exec(trimmed);
  if (memorySaveMatch?.[1]) {
    return { kind: 'memory-save', arg: memorySaveMatch[1].trim() };
  }
  const createBotMatch = /^\[e2e:create-bot\]\s*(.*)$/is.exec(trimmed);
  if (createBotMatch) {
    return { kind: 'create-bot', arg: (createBotMatch[1] ?? '').trim() };
  }
  const mcpCallMatch = /^\[e2e:mcp-call\]\s+(.+)$/is.exec(trimmed);
  if (mcpCallMatch?.[1]) {
    return { kind: 'mcp-call', arg: mcpCallMatch[1].trim() };
  }
  const taintMcpCallMatch = /^\[e2e:taint-mcp-call\]\s+(.+)$/is.exec(trimmed);
  if (taintMcpCallMatch?.[1]) {
    return { kind: 'taint-mcp-call', arg: taintMcpCallMatch[1].trim() };
  }
  return { kind: 'default', arg: trimmed };
}

function extractSavedMemoryId(data: unknown): string | null {
  if (!data || typeof data !== 'object' || !('memories' in data)) {
    return null;
  }
  const memories = (data as { readonly memories?: unknown }).memories;
  if (!Array.isArray(memories) || memories.length === 0) {
    return null;
  }
  const first: unknown = memories[0];
  if (!first || typeof first !== 'object' || !('id' in first)) {
    return null;
  }
  const id = (first as { readonly id?: unknown }).id;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

async function* executeScriptedTool<
  TResult extends { readonly ok: boolean },
>(params: {
  readonly name: string;
  readonly summary: string;
  readonly input: unknown;
  readonly invoke: (toolCallId: string) => Promise<TResult>;
  readonly formatOutputText?: (result: TResult) => string;
  readonly rawCompletedOutput?: boolean;
}): AsyncGenerator<
  InferenceStreamEvent,
  { readonly result: TResult; readonly persistedTool: PersistedToolCall }
> {
  const toolCallId = `call-${randomUUID().slice(0, 8)}`;
  yield {
    type: 'tool_started',
    toolCallId,
    name: params.name,
    summary: params.summary,
    input: params.input,
  };
  const result = await params.invoke(toolCallId);
  const outputText = params.formatOutputText
    ? params.formatOutputText(result)
    : JSON.stringify(result);
  yield {
    type: 'tool_completed',
    toolCallId,
    name: params.name,
    summary: params.summary,
    output: params.rawCompletedOutput ? result : outputText,
    isError: !result.ok,
  };
  return {
    result,
    persistedTool: {
      id: toolCallId,
      name: params.name,
      input: params.input,
      outputText,
      isError: !result.ok,
    },
  };
}

/**
 * Deterministic InferenceRunner for real-stack E2E tests.
 * Exercises real SessionOrchestrator, SessionStore, ApprovalCoordinator,
 * Machine Bridge, Artifact, and Routine dispatchers without external LLM calls.
 */
export class ScriptedInferenceRunner implements InferenceRunner {
  constructor(private readonly chunkDelayMs = 20) {}

  async *runTurn(
    request: InferenceRunRequest,
  ): AsyncIterable<InferenceStreamEvent> {
    const sdkSessionId = request.resumeSessionId ?? randomUUID();
    yield { type: 'session_id', sessionId: sdkSessionId };

    const unwrapped = unwrapGroupTurnPrompt(
      request.userMessage,
      request.bot.name,
    );
    const strippedLatest = stripRoutineTagForReply(unwrapped.latestMessage);
    const budgetDirective = parseBudgetDirective(strippedLatest);
    const skillDirective = parseSkillDirective(strippedLatest);
    const browserDirective = parseBrowserDirective(strippedLatest);
    const directive = parseDirective(unwrapped.latestMessage);
    let replyText: string;
    let persistedTools: PersistedToolCall[] = [];

    if (budgetDirective) {
      const outcome = yield* executeBudgetDirective(budgetDirective, request);
      if (outcome.stopped) {
        return;
      }
      persistedTools = outcome.persistedTools;
      replyText = outcome.replyText;
    } else if (skillDirective) {
      const prepared = await prepareSkillDirective(skillDirective, request);
      if (prepared.kind === 'reply') {
        replyText = prepared.replyText;
      } else {
        const executed = yield* executeScriptedTool({
          name: prepared.name,
          summary: prepared.summary,
          input: prepared.input,
          invoke: () =>
            request.selfConfigTools.invoke(prepared.name, prepared.input),
          formatOutputText: (r) =>
            JSON.stringify({ ok: r.ok, code: r.code, message: r.message }),
        });
        persistedTools = [executed.persistedTool];
        replyText = prepared.formatReply(executed.result);
      }
    } else if (browserDirective) {
      const prepared = prepareBrowserDirective(browserDirective);
      const executed = yield* executeScriptedTool({
        name: prepared.eventName,
        summary: prepared.summary,
        input: prepared.input,
        invoke: (toolCallId) =>
          request.computerTools.invoke(prepared.toolName, prepared.input, {
            toolCallId,
          }),
        ...(prepared.formatOutputText
          ? { formatOutputText: prepared.formatOutputText }
          : {}),
        ...(prepared.rawCompletedOutput
          ? { rawCompletedOutput: prepared.rawCompletedOutput }
          : {}),
      });
      persistedTools = [executed.persistedTool];
      replyText = prepared.formatReply(executed.result);
    } else if (directive.kind === 'shell-secrets') {
      const [rawSecrets, rawCommand] = splitFirstPipe(directive.arg);
      const secrets = rawSecrets
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name.length > 0);
      const command = rawCommand.trim();
      const input = { command, secrets };
      const executed = yield* executeScriptedTool({
        name: 'shell',
        summary: `shell: ${command}`,
        input,
        invoke: () => request.computerTools.invoke('shell', input),
        rawCompletedOutput: true,
      });
      persistedTools = [executed.persistedTool];
      replyText = executed.result.ok
        ? `Shell executed: ${JSON.stringify(executed.result.data ?? {})}`
        : `Shell failed (${executed.result.code}): ${executed.result.message}`;
    } else if (directive.kind === 'shell') {
      const input = { command: directive.arg };
      const executed = yield* executeScriptedTool({
        name: 'shell',
        summary: `shell: ${directive.arg}`,
        input,
        invoke: () => request.computerTools.invoke('shell', input),
        rawCompletedOutput: true,
      });
      persistedTools = [executed.persistedTool];
      replyText = executed.result.ok
        ? `Shell executed: ${JSON.stringify(executed.result.data ?? {})}`
        : `Shell failed (${executed.result.code}): ${executed.result.message}`;
    } else if (directive.kind === 'delete-path') {
      let parsedArgs: Record<string, unknown> | null = null;
      try {
        const candidate: unknown = JSON.parse(directive.arg);
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          parsedArgs = candidate as Record<string, unknown>;
        }
      } catch {
        parsedArgs = null;
      }
      if (!parsedArgs) {
        replyText = `Delete result: ${JSON.stringify({
          ok: false,
          code: 'VALIDATION_ERROR',
          data: null,
        })}`;
      } else {
        const input = parsedArgs;
        const executed = yield* executeScriptedTool({
          name: 'delete_path',
          summary: `delete_path: ${directive.arg.slice(0, 80)}`,
          input,
          invoke: () => request.computerTools.invoke('delete_path', input),
          rawCompletedOutput: true,
        });
        persistedTools = [executed.persistedTool];
        replyText = `Delete result: ${JSON.stringify({
          ok: executed.result.ok,
          code: executed.result.code,
          data: executed.result.data ?? null,
        })}`;
      }
    } else if (directive.kind === 'run-trace') {
      const shellCommand = 'echo run-trace-ok';
      const shellInput = { command: shellCommand };
      const shellExecuted = yield* executeScriptedTool({
        name: 'shell',
        summary: `shell: ${shellCommand}`,
        input: shellInput,
        invoke: () => request.computerTools.invoke('shell', shellInput),
        rawCompletedOutput: true,
      });
      const missingPath = directive.arg || 'missing-run-trace-file.txt';
      const readInput = { path: missingPath };
      const readExecuted = yield* executeScriptedTool({
        name: 'read_file',
        summary: `read_file: ${missingPath}`,
        input: readInput,
        invoke: () => request.computerTools.invoke('read_file', readInput),
        rawCompletedOutput: true,
      });
      persistedTools = [
        shellExecuted.persistedTool,
        readExecuted.persistedTool,
      ];
      replyText = `Run trace complete: shell=${shellExecuted.result.code}, read_file=${readExecuted.result.code}`;
    } else if (directive.kind === 'handoff') {
      const [rawReason, rawPrompt] = splitFirstPipe(directive.arg);
      const reason = rawReason || 'Login required';
      const prompt =
        rawPrompt || 'Please complete authentication in Live View.';
      const input = { reason, prompt };
      const executed = yield* executeScriptedTool({
        name: 'mcp__computer__browser_request_handoff',
        summary: `browser_request_handoff: ${reason}`,
        input,
        invoke: (toolCallId) =>
          request.computerTools.invoke('browser_request_handoff', input, {
            toolCallId,
          }),
        rawCompletedOutput: true,
      });
      persistedTools = [executed.persistedTool];
      replyText = executed.result.ok
        ? `Handoff resumed: ${JSON.stringify(executed.result.data ?? {})}`
        : `Handoff ended (${executed.result.code}): ${executed.result.message}`;
    } else if (
      directive.kind === 'artifact-state-get' &&
      request.artifactTools
    ) {
      const artifactTools = request.artifactTools;
      const artifactId = directive.arg.trim();
      const input = { artifactId };
      const executed = yield* executeScriptedTool({
        name: 'mcp__artifacts__artifact_state_get',
        summary: `artifact_state_get: ${artifactId}`,
        input,
        invoke: () => artifactTools.invoke('artifact_state_get', input),
      });
      persistedTools = [executed.persistedTool];
      replyText = executed.result.ok
        ? `Artifact state: ${JSON.stringify(executed.result.data)}`
        : `Artifact state read failed: ${executed.result.message}`;
    } else if (
      directive.kind === 'artifact-state-patch' &&
      request.artifactTools
    ) {
      const artifactTools = request.artifactTools;
      const [artifactId, rawPatch] = splitFirstPipe(directive.arg);
      let patch: Record<string, unknown> = {};
      try {
        patch = JSON.parse(rawPatch || '{}') as Record<string, unknown>;
      } catch {
        patch = {};
      }
      const input = { artifactId, patch };
      const executed = yield* executeScriptedTool({
        name: 'mcp__artifacts__artifact_state_patch',
        summary: `artifact_state_patch: ${artifactId}`,
        input,
        invoke: () => artifactTools.invoke('artifact_state_patch', input),
      });
      persistedTools = [executed.persistedTool];
      replyText = executed.result.ok
        ? `Patched artifact state: ${JSON.stringify(executed.result.data)}`
        : `Artifact state patch failed (${executed.result.code}): ${executed.result.message}`;
    } else if (directive.kind === 'artifact' && request.artifactTools) {
      const artifactTools = request.artifactTools;
      const [rawTitle, rawContent] = splitFirstPipe(directive.arg);
      const title = rawTitle || 'E2E Demo Artifact';
      const artifactKind = directive.artifactKind ?? 'html';
      const content = rawContent || defaultArtifactContent(artifactKind, title);
      const input = { title, kind: artifactKind, content, pin: false };
      const executed = yield* executeScriptedTool({
        name: 'mcp__artifacts__artifact_create',
        summary: `artifact_create: ${title}`,
        input,
        invoke: () => artifactTools.invoke('artifact_create', input),
      });
      persistedTools = [executed.persistedTool];
      replyText = executed.result.ok
        ? `Created artifact "${title}".`
        : `Artifact creation failed: ${executed.result.message}`;
    } else if (directive.kind === 'routine-webhook') {
      const [rawName, rawPrompt] = splitFirstPipe(directive.arg);
      const name = rawName || 'E2E Webhook Routine';
      const prompt = rawPrompt || 'Summarize incoming webhook payload.';
      const input = { name, prompt, triggerKind: 'webhook' as const };
      const executed = yield* executeScriptedTool({
        name: 'create_routine',
        summary: `create_routine: ${name}`,
        input,
        invoke: () => request.selfConfigTools.invoke('create_routine', input),
        formatOutputText: (r) =>
          JSON.stringify({ ok: r.ok, code: r.code, message: r.message }),
      });
      persistedTools = [executed.persistedTool];
      replyText = executed.result.ok
        ? `Created webhook routine "${name}".`
        : `Routine creation failed: ${executed.result.message}`;
    } else if (directive.kind === 'memory-save-user') {
      const input = { scope: 'user' as const, content: directive.arg };
      const executed = yield* executeScriptedTool({
        name: 'mcp__self_config__memory_save',
        summary: `memory_save: ${directive.arg}`,
        input,
        invoke: () => request.selfConfigTools.invoke('memory_save', input),
        formatOutputText: (r) =>
          JSON.stringify({ ok: r.ok, code: r.code, message: r.message }),
      });
      persistedTools = [executed.persistedTool];
      replyText = executed.result.ok
        ? `Saved user memory: ${directive.arg}`
        : `User memory save failed (${executed.result.code}): ${executed.result.message}`;
    } else if (directive.kind === 'update-bot-persona') {
      const input = { systemPrompt: directive.arg };
      const executed = yield* executeScriptedTool({
        name: 'mcp__self_config__update_self_bot',
        summary: `update_self_bot: ${directive.arg}`,
        input,
        invoke: () => request.selfConfigTools.invoke('update_self_bot', input),
        formatOutputText: (r) =>
          JSON.stringify({ ok: r.ok, code: r.code, message: r.message }),
      });
      persistedTools = [executed.persistedTool];
      replyText = executed.result.ok
        ? `Updated bot persona: ${directive.arg}`
        : `Bot persona update failed (${executed.result.code}): ${executed.result.message}`;
    } else if (directive.kind === 'memory-save') {
      const [rawScope = '', rawContent = '', rawCategory = ''] = directive.arg
        .split('|')
        .map((part) => part.trim());
      const scope = rawScope === 'bot' ? 'bot' : 'user';
      const content = rawContent;
      const category = rawCategory || undefined;
      const input = {
        scope,
        content,
        ...(category ? { category } : {}),
      };
      const executed = yield* executeScriptedTool({
        name: 'memory_save',
        summary: `memory_save (${scope}): ${content.slice(0, 48)}`,
        input,
        invoke: () => request.selfConfigTools.invoke('memory_save', input),
      });
      persistedTools = [executed.persistedTool];
      const savedId = executed.result.ok
        ? extractSavedMemoryId(executed.result.data)
        : null;
      replyText =
        executed.result.ok && savedId
          ? `Saved ${scope} memory (${savedId}): ${content}`
          : `Memory save failed: ${executed.result.message}`;
    } else if (directive.kind === 'create-bot') {
      const [rawName, rest] = splitFirstPipe(directive.arg);
      const [rawDescription, rawSystemPrompt] = splitFirstPipe(rest);
      const name = rawName || 'Derived Bot';
      const description = rawDescription;
      const systemPrompt =
        rawSystemPrompt ||
        `You are ${name}${description ? `, ${description}` : ''}.`;
      const input = {
        name,
        ...(description ? { description } : {}),
        systemPrompt,
      };
      const executed = yield* executeScriptedTool({
        name: 'create_bot',
        summary: `create_bot: ${name}`,
        input,
        invoke: () => request.selfConfigTools.invoke('create_bot', input),
        formatOutputText: (r) =>
          JSON.stringify({ ok: r.ok, code: r.code, message: r.message }),
      });
      persistedTools = [executed.persistedTool];
      replyText = executed.result.ok
        ? `Created derived Bot "${name}".`
        : `Bot creation failed (${executed.result.code}): ${executed.result.message}`;
    } else if (
      directive.kind === 'mcp-call' ||
      directive.kind === 'taint-mcp-call'
    ) {
      let rawCall = directive.arg;
      let validationError: string | null = null;
      let taintSource: ReturnType<typeof TaintSourceSchema.safeParse>['data'];
      if (directive.kind === 'taint-mcp-call') {
        const [rawSource, rest] = splitFirstPipe(directive.arg);
        const parsed = TaintSourceSchema.safeParse(rawSource);
        if (!parsed.success) {
          validationError = `MCP call failed (VALIDATION_ERROR): invalid taint source "${rawSource}".`;
        } else {
          taintSource = parsed.data;
          rawCall = rest;
        }
      }
      const [slug, toolName] = splitFirstPipe(rawCall);
      if (validationError) {
        replyText = validationError;
      } else if (!slug || !toolName) {
        replyText =
          'MCP call failed (VALIDATION_ERROR): slug and toolName are required.';
      } else {
        if (taintSource) {
          request.onExternalContentRead?.(taintSource);
        }
        const qualifiedName = `mcp__${slug}__${toolName}`;
        const executed = yield* executeScriptedTool({
          name: qualifiedName,
          summary: `${slug}: ${toolName}`,
          input: {},
          invoke: async (toolCallId) => {
            if (!request.canUseTool) {
              return {
                ok: false,
                message: 'External MCP permission gate unavailable',
              };
            }
            const decision = await request.canUseTool(
              qualifiedName,
              {},
              {
                signal: request.signal ?? new AbortController().signal,
                toolUseID: toolCallId,
                requestId: toolCallId,
                mcpServer: { name: slug, source: 'dynamic' },
              },
            );
            if (decision?.behavior === 'allow') {
              return { ok: true, message: 'allowed' };
            }
            return {
              ok: false,
              message:
                decision?.behavior === 'deny'
                  ? decision.message
                  : 'Tool permission request returned no decision',
            };
          },
        });
        persistedTools = [executed.persistedTool];
        replyText = executed.result.ok
          ? `MCP call allowed: ${qualifiedName}`
          : `MCP call denied (${qualifiedName}): ${executed.result.message}`;
      }
    } else {
      yield { type: 'thinking_delta', delta: 'Preparing deterministic reply…' };
      await sleep(this.chunkDelayMs, request.signal);
      const isGroupSession = request.sessionId !== request.bot.id;
      const sawSuffix =
        unwrapped.priorSpeakers.length > 0
          ? ` (saw: ${unwrapped.priorSpeakers.join(', ')})`
          : '';
      replyText = isGroupSession
        ? `[${request.bot.name}] Scripted reply to: ${directive.arg}${sawSuffix}`
        : `Scripted reply to: ${directive.arg}`;
    }

    for (const chunk of splitIntoChunks(replyText, 3)) {
      await sleep(this.chunkDelayMs, request.signal);
      yield { type: 'text_delta', delta: chunk };
    }

    const message = await persistTurn(
      request,
      sdkSessionId,
      replyText,
      persistedTools,
    );
    yield { type: 'completed', message };
  }
}
