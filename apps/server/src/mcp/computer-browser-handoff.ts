import {
  detectBrowserChallenge,
  type BrowserChallengeDetection,
  type BrowserChallengeSignals,
  type BrowserRequestHandoffInput,
  type BrowserRequestHandoffResult,
} from '@bots/protocol';
import {
  ExecutionTargetError,
  type BrowserActInput,
  type BrowserNavigateInput,
  type BrowserSnapshotResult,
} from '../execution/types.js';
import type {
  BrowserToolName,
  ComputerToolContext,
  ComputerToolResult,
} from './computer-mcp.js';

export function stripChallengeSignals<
  T extends { readonly challengeSignals?: BrowserChallengeSignals },
>(data: T): Omit<T, 'challengeSignals'> {
  if (!('challengeSignals' in data)) {
    return data;
  }
  const { challengeSignals: _omitted, ...rest } = data;
  return rest;
}

const ELIGIBLE_NAVIGATE_ACTIONS = new Set([
  'goto',
  'reload',
  'back',
  'forward',
]);

const ELIGIBLE_ACT_ACTIONS = new Set([
  'click',
  'fill',
  'type',
  'press',
  'select',
  'wait',
]);

export function isNavigateEligibleForChallenge(
  args: BrowserNavigateInput,
): boolean {
  const action = args.action ?? (args.url ? 'goto' : 'list_tabs');
  if (ELIGIBLE_NAVIGATE_ACTIONS.has(action)) {
    return true;
  }
  return (
    action === 'new_tab' &&
    typeof args.url === 'string' &&
    args.url.trim().length > 0
  );
}

export function isActEligibleForChallenge(
  action: BrowserActInput['action'],
): boolean {
  return ELIGIBLE_ACT_ACTIONS.has(action);
}

function buildAutoHandoffPrompt(detection: BrowserChallengeDetection): string {
  return `Complete the ${detection.providerLabel} verification challenge on ${detection.host} in Live View, then click Resume so the Bot can continue.`;
}

function formatResumedMessage(
  name: Exclude<
    BrowserToolName,
    'browser_screenshot' | 'browser_request_handoff'
  >,
  refreshed: Omit<BrowserSnapshotResult, 'challengeSignals'>,
  actAction?: BrowserActInput['action'],
): string {
  const url = refreshed.url || 'about:blank';
  if (name === 'browser_navigate') {
    return `Human Handoff completed. Browser on ${url} (${refreshed.tabs.length} open tab(s)).`;
  }
  if (name === 'browser_act') {
    return `Human Handoff completed. Executed browser action "${actAction ?? 'act'}" on ${url}.`;
  }
  return `Human Handoff completed. Captured ARIA snapshot for ${url}.`;
}

export interface BrowserPostExecutionParams<
  TData extends {
    readonly url: string;
    readonly title: string;
    readonly activeTabId: string;
    readonly challengeSignals?: BrowserChallengeSignals;
  },
> {
  readonly name: Exclude<
    BrowserToolName,
    'browser_screenshot' | 'browser_request_handoff'
  >;
  readonly code: string;
  readonly message: string;
  readonly rawData: TData;
  readonly eligible: boolean;
  readonly ctx: ComputerToolContext;
  readonly toolCallId?: string;
  readonly actAction?: BrowserActInput['action'];
}

export async function finalizeBrowserToolResult<
  TData extends {
    readonly url: string;
    readonly title: string;
    readonly activeTabId: string;
    readonly challengeSignals?: BrowserChallengeSignals;
  },
>(params: BrowserPostExecutionParams<TData>): Promise<ComputerToolResult> {
  const { name, code, message, rawData, eligible, ctx, toolCallId, actAction } =
    params;
  const cleanData = stripChallengeSignals(rawData);
  const baseResult: ComputerToolResult = {
    ok: true,
    code,
    message,
    data: cleanData,
  };

  if (!eligible) {
    return baseResult;
  }

  const detection = detectBrowserChallenge({
    url: rawData.url,
    title: rawData.title,
    challengeSignals: rawData.challengeSignals,
  });
  if (!detection) {
    return baseResult;
  }

  if (!ctx.requestHumanHandoff) {
    const urlOnlyDetection = detectBrowserChallenge({ url: rawData.url });
    if (urlOnlyDetection?.tier === 'tier1') {
      return {
        ...baseResult,
        message: `${baseResult.message} Note: ${urlOnlyDetection.reason}. On Desktop Host, pause and ask the user to solve this verification challenge directly in the visible Desktop browser window, then continue once they confirm.`,
      };
    }
    return baseResult;
  }

  const tabId = rawData.activeTabId;
  const existingSuppression =
    tabId && ctx.autoHandoffSuppression
      ? ctx.autoHandoffSuppression.get(tabId, detection.origin)
      : undefined;
  if (existingSuppression) {
    return {
      ...baseResult,
      message: `${baseResult.message} Auto-handoff suppressed for ${detection.host} (${existingSuppression.reason}); do not retry or re-request handoff unless the user asks.`,
    };
  }

  try {
    await ctx.requestHumanHandoff({
      autoTriggered: true,
      sourceTool: name,
      ...(toolCallId ? { toolCallId } : {}),
      origin: detection.origin,
      tabId,
      url: detection.origin,
      reason: detection.reason,
      prompt: buildAutoHandoffPrompt(detection),
    });
  } catch (err) {
    if (
      err instanceof ExecutionTargetError &&
      (err.code === 'APPROVAL_DENIED' || err.code === 'APPROVAL_TIMEOUT')
    ) {
      if (tabId) {
        ctx.autoHandoffSuppression?.record({
          tabId,
          origin: detection.origin,
          reason: err.code === 'APPROVAL_DENIED' ? 'denied' : 'timed_out',
          provider: detection.provider,
        });
      }
      return {
        ok: false,
        code: err.code,
        message:
          err.code === 'APPROVAL_DENIED'
            ? `Human Handoff for ${detection.reason} was declined by the user. Do not retry this site or re-request handoff unless the user asks.`
            : `Human Handoff for ${detection.reason} timed out. Do not retry this site or re-request handoff unless the user asks.`,
        data: {
          suppressed: true,
          provider: detection.provider,
          host: detection.host,
        },
      };
    }
    throw err;
  }

  // Direct target.browserSnapshot call bypasses dispatchBrowserTool so internal
  // post-handoff refreshes never recurse into auto-escalation.
  const refreshedRaw = await ctx.target!.browserSnapshot({
    ...(ctx.threadId !== undefined ? { threadId: ctx.threadId } : {}),
    ...(tabId ? { tabId } : {}),
    clearChallengeCache: true,
  });
  const refreshedClean = stripChallengeSignals(refreshedRaw);
  const refreshedData =
    name === 'browser_act' && actAction
      ? { action: actAction, ...refreshedClean }
      : refreshedClean;
  const resumedMessage = formatResumedMessage(name, refreshedClean, actAction);

  const postDetection = detectBrowserChallenge({
    url: refreshedRaw.url,
    title: refreshedRaw.title,
    challengeSignals: refreshedRaw.challengeSignals,
  });
  if (postDetection) {
    const refreshedTabId = refreshedClean.activeTabId || tabId;
    if (refreshedTabId) {
      ctx.autoHandoffSuppression?.record({
        tabId: refreshedTabId,
        origin: postDetection.origin,
        reason: 'still_blocked',
        provider: postDetection.provider,
      });
    }
    if (tabId && postDetection.origin !== detection.origin) {
      ctx.autoHandoffSuppression?.record({
        tabId,
        origin: detection.origin,
        reason: 'still_blocked',
        provider: detection.provider,
      });
    }
    return {
      ok: true,
      code,
      message: `${resumedMessage} Warning: ${postDetection.reason} is still active after Human Handoff; auto-handoff is now suppressed for ${postDetection.host}. Do not retry in a loop.`,
      data: {
        ...refreshedData,
        stillBlocked: true,
      },
    };
  }

  return {
    ok: true,
    code,
    message: resumedMessage,
    data: refreshedData,
  };
}

export async function handleBrowserRequestHandoff(
  args: BrowserRequestHandoffInput,
  ctx: ComputerToolContext,
  toolCallId?: string,
): Promise<ComputerToolResult> {
  if (!ctx.requestHumanHandoff) {
    return {
      ok: false,
      code: 'BROWSER_UNAVAILABLE',
      message:
        'Human Handoff live takeover is only available in Cloud Sandbox. On Desktop Host, ask the user to authenticate directly in the visible browser window.',
    };
  }
  const target = ctx.target!;
  const defaultThreadId = ctx.threadId;
  const before = stripChallengeSignals(
    await target.browserSnapshot(
      defaultThreadId !== undefined ? { threadId: defaultThreadId } : {},
    ),
  );
  await ctx.requestHumanHandoff({
    reason: args.reason,
    prompt: args.prompt,
    tabId: before.activeTabId,
    url: before.url,
    title: before.title,
    ...(toolCallId ? { toolCallId } : {}),
  });
  const after = stripChallengeSignals(
    await target.browserSnapshot({
      ...(defaultThreadId !== undefined ? { threadId: defaultThreadId } : {}),
      tabId: before.activeTabId,
      clearChallengeCache: true,
    }),
  );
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
