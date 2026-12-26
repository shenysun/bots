import {
  BrowserRequestHandoffInputSchema,
  MachineBrowserActArgsSchema,
  MachineBrowserNavigateArgsSchema,
  MachineBrowserScreenshotArgsSchema,
  MachineBrowserSnapshotArgsSchema,
  type BrowserRequestHandoffResult,
} from '@bots/protocol';
import type { z } from 'zod';
import { assertBrowserHttpUrl } from '../execution/guards.js';
import { ExecutionTargetError } from '../execution/types.js';
import type {
  BrowserToolName,
  ComputerToolContext,
  ComputerToolResult,
} from './computer-mcp.js';

function parseBrowserArgs<T>(schema: z.ZodType<T>, rawArgs: unknown): T {
  const parsed = schema.safeParse(rawArgs);
  if (!parsed.success) {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      parsed.error.issues
        .map((i) => `${i.path.join('.') || 'args'}: ${i.message}`)
        .join('; '),
    );
  }
  return parsed.data;
}

export async function dispatchBrowserTool(
  name: BrowserToolName,
  rawArgs: unknown,
  ctx: ComputerToolContext,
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
        parseBrowserArgs(MachineBrowserNavigateArgsSchema, rawArgs ?? {}),
      );
      if (args.url !== undefined) {
        assertBrowserHttpUrl(args.url);
      }
      ctx.onExternalContentRead?.('browser');
      const data = await target.browserNavigate(args);
      return {
        ok: true,
        code: 'BROWSER_NAVIGATED',
        message: `Browser on ${data.url || 'about:blank'} (${data.tabs.length} open tab(s)).`,
        data,
      };
    }
    case 'browser_snapshot': {
      const args = withThread(
        parseBrowserArgs(MachineBrowserSnapshotArgsSchema, rawArgs ?? {}),
      );
      ctx.onExternalContentRead?.('browser');
      const data = await target.browserSnapshot(args);
      return {
        ok: true,
        code: 'BROWSER_SNAPSHOT',
        message: `Captured ARIA snapshot for ${data.url || 'about:blank'}.`,
        data,
      };
    }
    case 'browser_screenshot': {
      const args = withThread(
        parseBrowserArgs(MachineBrowserScreenshotArgsSchema, rawArgs ?? {}),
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
        parseBrowserArgs(MachineBrowserActArgsSchema, rawArgs),
      );
      let blockedBeforeExec = false;
      try {
        const data = await target.browserAct(args);
        return {
          ok: true,
          code: 'BROWSER_ACTED',
          message: `Executed browser action "${data.action}" on ${data.url || 'about:blank'}.`,
          data,
        };
      } catch (err) {
        if (
          err instanceof ExecutionTargetError &&
          (err.code === 'APPROVAL_DENIED' || err.code === 'APPROVAL_TIMEOUT')
        ) {
          blockedBeforeExec = true;
        }
        throw err;
      } finally {
        if (!blockedBeforeExec) {
          ctx.onExternalContentRead?.('browser');
        }
      }
    }
    case 'browser_request_handoff': {
      const args = parseBrowserArgs(BrowserRequestHandoffInputSchema, rawArgs);
      if (!ctx.requestHumanHandoff) {
        return {
          ok: false,
          code: 'BROWSER_UNAVAILABLE',
          message:
            'Human Handoff live takeover is only available in Cloud Sandbox. On Desktop Host, ask the user to authenticate directly in the visible browser window.',
        };
      }
      const before = await target.browserSnapshot(
        defaultThreadId !== undefined ? { threadId: defaultThreadId } : {},
      );
      await ctx.requestHumanHandoff({
        reason: args.reason,
        prompt: args.prompt,
        tabId: before.activeTabId,
        url: before.url,
        title: before.title,
      });
      const after = await target.browserSnapshot({
        ...(defaultThreadId !== undefined ? { threadId: defaultThreadId } : {}),
        tabId: before.activeTabId,
      });
      const result: BrowserRequestHandoffResult = {
        resumed: true,
        url: after.url,
        title: after.title,
      };
      return {
        ok: true,
        code: 'HANDOFF_RESUMED',
        message: `Human Handoff completed. Browser tab is now at ${after.url || 'about:blank'} (${after.title || 'untitled'}).`,
        data: result,
      };
    }
  }
}
