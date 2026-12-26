import {
  BrowserRequestHandoffInputSchema,
  MachineBrowserActArgsSchema,
  MachineBrowserNavigateArgsSchema,
  MachineBrowserScreenshotArgsSchema,
} from '@bots/protocol';
import { assertBrowserHttpUrl } from '../execution/guards.js';
import {
  ExecutionTargetError,
  type BrowserActResult,
  type ExecutionErrorCode,
} from '../execution/types.js';
import {
  finalizeBrowserToolResult,
  handleBrowserRequestHandoff,
  isActEligibleForChallenge,
  isNavigateEligibleForChallenge,
} from './computer-browser-handoff.js';
import {
  BrowserSnapshotSchema,
  parseOrThrow,
  type BrowserToolName,
  type ComputerToolContext,
  type ComputerToolResult,
} from './computer-mcp.js';

const PRE_EXECUTION_BROWSER_ACT_ERRORS: ReadonlySet<ExecutionErrorCode> =
  new Set([
    'VALIDATION_ERROR',
    'PAYLOAD_TOO_LARGE',
    'APPROVAL_DENIED',
    'APPROVAL_TIMEOUT',
    'SANDBOX_UNAVAILABLE',
    'BROWSER_UNAVAILABLE',
    'BROWSER_TAKEOVER_ACTIVE',
  ]);

function isPreExecutionBrowserActError(err: unknown): boolean {
  return (
    err instanceof ExecutionTargetError &&
    (PRE_EXECUTION_BROWSER_ACT_ERRORS.has(err.code) ||
      (err.code === 'EXECUTION_ERROR' && err.message === 'Execution aborted'))
  );
}

export async function dispatchBrowserTool(
  name: BrowserToolName,
  rawArgs: unknown,
  ctx: ComputerToolContext,
  toolCallId?: string,
): Promise<ComputerToolResult> {
  const target = ctx.target!;
  const defaultThreadId = ctx.threadId;
  const withThread = <T extends { threadId?: string }>(args: T): T =>
    args.threadId === undefined && defaultThreadId !== undefined
      ? { ...args, threadId: defaultThreadId }
      : args;

  switch (name) {
    case 'browser_navigate': {
      const args = withThread(
        parseOrThrow(MachineBrowserNavigateArgsSchema, rawArgs ?? {}),
      );
      if (args.url !== undefined) {
        assertBrowserHttpUrl(args.url);
      }
      ctx.onExternalContentRead?.('browser');
      const data = await target.browserNavigate(args);
      return finalizeBrowserToolResult({
        name: 'browser_navigate',
        code: 'BROWSER_NAVIGATED',
        message: `Browser on ${data.url || 'about:blank'} (${data.tabs.length} open tab(s)).`,
        rawData: data,
        eligible: isNavigateEligibleForChallenge(args),
        ctx,
        ...(toolCallId ? { toolCallId } : {}),
      });
    }
    case 'browser_snapshot': {
      const args = withThread(parseOrThrow(BrowserSnapshotSchema, rawArgs ?? {}));
      ctx.onExternalContentRead?.('browser');
      const data = await target.browserSnapshot(args);
      return finalizeBrowserToolResult({
        name: 'browser_snapshot',
        code: 'BROWSER_SNAPSHOT',
        message: `Captured ARIA snapshot for ${data.url || 'about:blank'}.`,
        rawData: data,
        eligible: true,
        ctx,
        ...(toolCallId ? { toolCallId } : {}),
      });
    }
    case 'browser_screenshot': {
      const args = withThread(
        parseOrThrow(MachineBrowserScreenshotArgsSchema, rawArgs ?? {}),
      );
      ctx.onExternalContentRead?.('browser');
      const { base64, ...meta } = await target.browserScreenshot(args);
      return {
        ok: true,
        code: 'BROWSER_SCREENSHOT',
        message: `Captured ${meta.width}x${meta.height} screenshot of ${meta.url || 'about:blank'}.`,
        data: meta,
        images: [{ data: base64, mimeType: meta.mimeType }],
      };
    }
    case 'browser_act': {
      const args = withThread(
        parseOrThrow(MachineBrowserActArgsSchema, rawArgs),
      );
      let dispatched = false;
      let shouldTaint = false;
      let data: BrowserActResult;
      try {
        data = await target.browserAct(args, {
          onDispatched: () => {
            dispatched = true;
          },
        });
        shouldTaint = true;
      } catch (err) {
        shouldTaint = dispatched || !isPreExecutionBrowserActError(err);
        throw err;
      } finally {
        if (shouldTaint) {
          ctx.onExternalContentRead?.('browser');
        }
      }
      return finalizeBrowserToolResult({
        name: 'browser_act',
        code: 'BROWSER_ACTED',
        message: `Executed browser action "${data.action}" on ${data.url || 'about:blank'}.`,
        rawData: data,
        eligible: isActEligibleForChallenge(args.action),
        ctx,
        ...(toolCallId ? { toolCallId } : {}),
        actAction: data.action,
      });
    }
    case 'browser_request_handoff': {
      const args = parseOrThrow(BrowserRequestHandoffInputSchema, rawArgs);
      return handleBrowserRequestHandoff(args, ctx, toolCallId);
    }
  }
}
