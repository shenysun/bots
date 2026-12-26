import type { InferenceRunRequest } from '@bots/server/testing';
import { splitFirstPipe } from './scripted-self-config.js';

export type ParsedBrowserDirective =
  | {
      readonly kind: 'browser-navigate';
      readonly url: string;
    }
  | {
      readonly kind: 'browser-snapshot';
    }
  | {
      readonly kind: 'browser-screenshot';
    }
  | {
      readonly kind: 'browser-act';
      readonly action: string;
      readonly ref?: string;
      readonly value?: string;
    };

type ComputerToolName = Parameters<
  InferenceRunRequest['computerTools']['invoke']
>[0];
type ComputerToolResult = Awaited<
  ReturnType<InferenceRunRequest['computerTools']['invoke']>
>;

export interface PreparedBrowserAction {
  readonly toolName: ComputerToolName;
  readonly eventName: string;
  readonly summary: string;
  readonly input: Record<string, unknown>;
  readonly formatOutputText?: (result: ComputerToolResult) => string;
  readonly rawCompletedOutput?: boolean;
  readonly formatReply: (result: ComputerToolResult) => string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  return value as Record<string, unknown>;
}

function readString(
  record: Record<string, unknown> | null,
  key: string,
  fallback = '',
): string {
  const value = record?.[key];
  return typeof value === 'string' ? value : fallback;
}

function readNumber(
  record: Record<string, unknown> | null,
  key: string,
  fallback = 0,
): number {
  const value = record?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readBoolean(
  record: Record<string, unknown> | null,
  key: string,
  fallback = false,
): boolean {
  const value = record?.[key];
  return typeof value === 'boolean' ? value : fallback;
}

export function parseBrowserDirective(
  message: string,
): ParsedBrowserDirective | null {
  const trimmed = message.trim();

  const navigateMatch = /^\[e2e:browser-navigate\]\s+(.+)$/is.exec(trimmed);
  if (navigateMatch?.[1]) {
    return {
      kind: 'browser-navigate',
      url: navigateMatch[1].trim(),
    };
  }

  if (/^\[e2e:browser-snapshot\]\s*$/is.test(trimmed)) {
    return { kind: 'browser-snapshot' };
  }

  if (/^\[e2e:browser-screenshot\]\s*$/is.test(trimmed)) {
    return { kind: 'browser-screenshot' };
  }

  const actMatch = /^\[e2e:browser-act\]\s+(.+)$/is.exec(trimmed);
  if (actMatch?.[1]) {
    const [action, rest] = splitFirstPipe(actMatch[1]);
    const [ref, value] = splitFirstPipe(rest);
    if (action) {
      return {
        kind: 'browser-act',
        action,
        ...(ref ? { ref } : {}),
        ...(value ? { value } : {}),
      };
    }
  }

  return null;
}

function buildBrowserActInput(
  directive: Extract<ParsedBrowserDirective, { readonly kind: 'browser-act' }>,
): Record<string, unknown> {
  const input: Record<string, unknown> = { action: directive.action };
  if (directive.ref) {
    input.ref = directive.ref;
  }
  if (directive.value !== undefined) {
    if (directive.action === 'press') {
      input.key = directive.value;
    } else if (directive.action === 'select') {
      input.value = directive.value;
    } else {
      input.text = directive.value;
    }
  }
  return input;
}

export function prepareBrowserDirective(
  directive: ParsedBrowserDirective,
): PreparedBrowserAction {
  if (directive.kind === 'browser-navigate') {
    return {
      toolName: 'browser_navigate',
      eventName: 'mcp__computer__browser_navigate',
      summary: `browser_navigate: ${directive.url}`,
      input: { action: 'goto', url: directive.url },
      rawCompletedOutput: true,
      formatReply: (result) => {
        if (!result.ok) {
          return `Browser navigate failed (${result.code}): ${result.message}`;
        }
        const data = asRecord(result.data);
        const url = readString(data, 'url', directive.url);
        const title = readString(data, 'title');
        return `Browser navigated: ${url} | title=${title}`;
      },
    };
  }

  if (directive.kind === 'browser-snapshot') {
    return {
      toolName: 'browser_snapshot',
      eventName: 'mcp__computer__browser_snapshot',
      summary: 'browser_snapshot',
      input: {},
      rawCompletedOutput: true,
      formatReply: (result) => {
        if (!result.ok) {
          return `Browser snapshot failed (${result.code}): ${result.message}`;
        }
        const data = asRecord(result.data);
        const url = readString(data, 'url');
        const title = readString(data, 'title');
        const truncated = readBoolean(data, 'truncated', false);
        const snapshot = readString(data, 'snapshot');
        const header = `Browser snapshot: ${url} | title=${title} | truncated=${truncated}`;
        return snapshot ? `${header}\n${snapshot}` : header;
      },
    };
  }

  if (directive.kind === 'browser-screenshot') {
    return {
      toolName: 'browser_screenshot',
      eventName: 'mcp__computer__browser_screenshot',
      summary: 'browser_screenshot',
      input: {},
      formatOutputText: (result) =>
        JSON.stringify({
          ok: result.ok,
          code: result.code,
          message: result.message,
          data: result.data,
          imageCount: result.images?.length ?? 0,
        }),
      formatReply: (result) => {
        if (!result.ok) {
          return `Browser screenshot failed (${result.code}): ${result.message}`;
        }
        const data = asRecord(result.data);
        const width = readNumber(data, 'width', 0);
        const height = readNumber(data, 'height', 0);
        const mimeType = readString(data, 'mimeType', 'image/jpeg');
        const imageCount = result.images?.length ?? 0;
        return `Browser screenshot: ${width}x${height} ${mimeType} images=${imageCount}`;
      },
    };
  }

  // directive.kind === 'browser-act'
  const input = buildBrowserActInput(directive);
  return {
    toolName: 'browser_act',
    eventName: 'mcp__computer__browser_act',
    summary: directive.ref
      ? `browser_act: ${directive.action} ${directive.ref}`
      : `browser_act: ${directive.action}`,
    input,
    rawCompletedOutput: true,
    formatReply: (result) => {
      if (!result.ok) {
        return `Browser act failed (${result.code}): ${result.message}`;
      }
      const data = asRecord(result.data);
      const action = readString(data, 'action', directive.action);
      const url = readString(data, 'url');
      return `Browser acted: ${action} on ${url}`;
    },
  };
}
