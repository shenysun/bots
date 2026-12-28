import type {
  BrowserChallengeProvider,
  BrowserChallengeSignals,
} from '@bots/protocol';
import { describe, expect, it, vi } from 'vitest';
import { HandoffRegistry } from '../src/execution/handoff-registry.js';
import {
  ExecutionTargetError,
  type BrowserActResult,
  type BrowserNavigateResult,
  type BrowserSnapshotResult,
  type ExecutionTarget,
} from '../src/execution/types.js';
import {
  BrowserSnapshotShape,
  createComputerToolDispatcher,
  type HumanHandoffRequest,
} from '../src/mcp/computer-mcp.js';
import { buildBotSystemPrompt } from '../src/orchestrator/system-prompt.js';

const CF_SIGNALS: BrowserChallengeSignals = {
  httpStatus: 403,
  wafHeaders: ['cf-mitigated:challenge'],
};

function makeNav(
  url: string,
  title = 'Example',
  tabId = 'tab-1',
  challengeSignals?: BrowserChallengeSignals,
): BrowserNavigateResult {
  return {
    url,
    title,
    activeTabId: tabId,
    tabs: [{ tabId, url, title, active: true }],
    ...(challengeSignals ? { challengeSignals } : {}),
  };
}

function makeSnap(
  url: string,
  title = 'Example',
  tabId = 'tab-1',
  challengeSignals?: BrowserChallengeSignals,
  snapshot = '- main "Content"',
): BrowserSnapshotResult {
  return {
    ...makeNav(url, title, tabId, challengeSignals),
    snapshot,
    truncated: false,
  };
}

function makeSuppressionHooks(registry: HandoffRegistry) {
  return {
    get: (tabId: string, origin: string) =>
      registry.getAutoHandoffSuppression('user-1', 'thread-1', tabId, origin),
    record: (input: {
      tabId: string;
      origin: string;
      reason: 'denied' | 'timed_out' | 'still_blocked';
      provider?: BrowserChallengeProvider;
    }) =>
      registry.suppressAutoHandoff({
        userId: 'user-1',
        threadId: 'thread-1',
        ...input,
      }),
  };
}

function createStubTarget(
  overrides: Partial<ExecutionTarget> = {},
): ExecutionTarget {
  return {
    shell: async () => {
      throw new Error('unused');
    },
    readFile: async () => {
      throw new Error('unused');
    },
    writeFile: async () => {
      throw new Error('unused');
    },
    editFile: async () => {
      throw new Error('unused');
    },
    listDirectory: async () => {
      throw new Error('unused');
    },
    findFiles: async () => {
      throw new Error('unused');
    },
    searchContent: async () => {
      throw new Error('unused');
    },
    browserNavigate: async (input) =>
      makeNav(input.url ?? 'https://example.com'),
    browserSnapshot: async () => makeSnap('https://example.com'),
    browserScreenshot: async () => ({
      url: 'https://example.com',
      title: 'Example',
      mimeType: 'image/jpeg',
      base64: 'ZmFrZQ==',
      width: 1280,
      height: 720,
    }),
    browserAct: async (input): Promise<BrowserActResult> => ({
      action: input.action,
      url: 'https://example.com',
      title: 'Example',
      activeTabId: 'tab-1',
    }),
    deletePath: async () => {
      throw new Error('unused');
    },
    ...overrides,
  };
}

describe('computer browser auto-handoff seam', () => {
  it('omits clearChallengeCache from BrowserSnapshotShape and strips it from model snapshot calls', async () => {
    expect('clearChallengeCache' in BrowserSnapshotShape).toBe(false);

    const snapshotSpy = vi.fn(async () => makeSnap('https://example.com'));
    const dispatcher = createComputerToolDispatcher({
      executionEnabled: true,
      target: createStubTarget({ browserSnapshot: snapshotSpy }),
      threadId: 'thread-1',
    });

    const result = await dispatcher.invoke('browser_snapshot', {
      tabId: 'tab-1',
      clearChallengeCache: true,
    });
    expect(result.ok).toBe(true);
    expect(snapshotSpy).toHaveBeenCalledWith({
      tabId: 'tab-1',
      threadId: 'thread-1',
    });
    const forwarded = (snapshotSpy.mock.calls[0] as unknown[] | undefined)?.[0];
    expect(forwarded).not.toHaveProperty('clearChallengeCache');
  });

  it('strips challengeSignals on every browser tool path and skips escalation for non-escalating tools/actions', async () => {
    const requestHumanHandoff = vi.fn(async () => {});
    const target = createStubTarget({
      browserNavigate: async (input) =>
        makeNav(
          input.url ?? 'https://example.com/news',
          'News',
          'tab-1',
          input.action === 'goto'
            ? { httpStatus: 200, wafHeaders: ['server:cloudflare'] }
            : CF_SIGNALS,
        ),
      browserSnapshot: async () =>
        makeSnap('https://example.com/news', 'News', 'tab-1', {
          httpStatus: 200,
        }),
      browserAct: async (input) => ({
        action: input.action,
        url: 'https://example.com/news',
        title: 'News',
        activeTabId: 'tab-1',
        challengeSignals: CF_SIGNALS,
      }),
    });

    const dispatcher = createComputerToolDispatcher({
      executionEnabled: true,
      target,
      threadId: 'thread-1',
      requestHumanHandoff,
    });

    const nav200 = await dispatcher.invoke('browser_navigate', {
      action: 'goto',
      url: 'https://example.com/news',
    });
    expect(nav200.ok).toBe(true);
    expect(nav200.data).not.toHaveProperty('challengeSignals');

    const snap200 = await dispatcher.invoke('browser_snapshot', {});
    expect(snap200.ok).toBe(true);
    expect(snap200.data).not.toHaveProperty('challengeSignals');

    for (const args of [
      {},
      { action: 'list_tabs' },
      { action: 'switch_tab', tabId: 'tab-1' },
      { action: 'close_tab', tabId: 'tab-1' },
      { action: 'new_tab' },
    ]) {
      const res = await dispatcher.invoke('browser_navigate', args);
      expect(res.ok).toBe(true);
      expect(res.data).not.toHaveProperty('challengeSignals');
    }

    for (const args of [
      { action: 'hover', ref: 'e1' },
      { action: 'scroll', direction: 'down' },
    ]) {
      const res = await dispatcher.invoke('browser_act', args);
      expect(res.ok).toBe(true);
      expect(res.data).not.toHaveProperty('challengeSignals');
    }

    const shot = await dispatcher.invoke('browser_screenshot', {});
    expect(shot.ok).toBe(true);
    expect(requestHumanHandoff).not.toHaveBeenCalled();
  });

  it('auto-escalates browser_navigate, browser_act, and browser_snapshot on Cloud Sandbox with sanitized host-only handoff, toolCallId binding, and clearChallengeCache refresh without recursion', async () => {
    const handoffRequests: HumanHandoffRequest[] = [];
    const snapshotCalls: unknown[] = [];
    let snapshotIndex = 0;

    const target = createStubTarget({
      browserNavigate: async () =>
        makeNav(
          'https://shop.example.com/checkout?token=secret999#frag',
          'SECRET_TITLE_DO_NOT_LEAK',
          'tab-nav',
          CF_SIGNALS,
        ),
      browserAct: async (input) => ({
        action: input.action,
        url: 'https://pay.example.com/submit?card=hidden',
        title: 'Human Verification',
        activeTabId: 'tab-act',
        challengeSignals: {
          httpStatus: 403,
          wafHeaders: ['x-amzn-waf-action:captcha'],
        },
      }),
      browserSnapshot: async (input) => {
        snapshotCalls.push(input);
        snapshotIndex += 1;
        if (snapshotIndex === 1) {
          return makeSnap(
            'https://shop.example.com/dashboard',
            'Shop Dashboard',
            'tab-nav',
            { httpStatus: 200 },
            '- heading "Dashboard"',
          );
        }
        if (snapshotIndex === 2) {
          return makeSnap(
            'https://pay.example.com/receipt',
            'Receipt',
            'tab-act',
            { httpStatus: 200 },
            '- heading "Receipt"',
          );
        }
        if (snapshotIndex === 3) {
          return makeSnap(
            'https://portal.example.com/account?sid=abc',
            'Just a moment...',
            'tab-snap',
            { httpStatus: 403, wafHeaders: ['server:cloudflare'] },
            '- text "Checking"',
          );
        }
        return makeSnap(
          'https://portal.example.com/account',
          'Account',
          'tab-snap',
          { httpStatus: 200 },
          '- heading "Account"',
        );
      },
    });

    const dispatcher = createComputerToolDispatcher({
      executionEnabled: true,
      target,
      threadId: 'thread-1',
      requestHumanHandoff: async (req) => {
        handoffRequests.push(req);
      },
    });

    const navRes = await dispatcher.invoke(
      'browser_navigate',
      {
        action: 'goto',
        url: 'https://shop.example.com/checkout?token=secret999#frag',
      },
      { toolCallId: 'tc-nav-1' },
    );
    expect(navRes.ok).toBe(true);
    expect(navRes.code).toBe('BROWSER_NAVIGATED');
    expect(navRes.data).toMatchObject({
      url: 'https://shop.example.com/dashboard',
      title: 'Shop Dashboard',
      activeTabId: 'tab-nav',
    });
    expect(navRes.data).not.toHaveProperty('challengeSignals');
    expect(navRes.data).not.toHaveProperty('stillBlocked');
    expect(handoffRequests[0]).toEqual({
      autoTriggered: true,
      sourceTool: 'browser_navigate',
      toolCallId: 'tc-nav-1',
      origin: 'https://shop.example.com',
      tabId: 'tab-nav',
      url: 'https://shop.example.com',
      reason: 'Cloudflare verification required on shop.example.com',
      prompt: expect.stringContaining('shop.example.com'),
    });
    const serializedReq0 = JSON.stringify(handoffRequests[0]);
    expect(serializedReq0).not.toContain('token=secret999');
    expect(serializedReq0).not.toContain('#frag');
    expect(serializedReq0).not.toContain('SECRET_TITLE_DO_NOT_LEAK');
    expect(snapshotCalls[0]).toEqual({
      threadId: 'thread-1',
      tabId: 'tab-nav',
      clearChallengeCache: true,
    });

    const actRes = await dispatcher.invoke(
      'browser_act',
      { action: 'click', ref: 'e1' },
      { toolCallId: 'tc-act-1' },
    );
    expect(actRes.ok).toBe(true);
    expect(actRes.code).toBe('BROWSER_ACTED');
    expect(actRes.data).toMatchObject({
      action: 'click',
      url: 'https://pay.example.com/receipt',
      title: 'Receipt',
      activeTabId: 'tab-act',
    });
    expect(actRes.data).not.toHaveProperty('challengeSignals');
    expect(handoffRequests[1]).toMatchObject({
      autoTriggered: true,
      sourceTool: 'browser_act',
      toolCallId: 'tc-act-1',
      origin: 'https://pay.example.com',
      tabId: 'tab-act',
      url: 'https://pay.example.com',
    });
    expect(snapshotCalls[1]).toEqual({
      threadId: 'thread-1',
      tabId: 'tab-act',
      clearChallengeCache: true,
    });

    const snapRes = await dispatcher.invoke(
      'browser_snapshot',
      { tabId: 'tab-snap' },
      { toolCallId: 'tc-snap-1' },
    );
    expect(snapRes.ok).toBe(true);
    expect(snapRes.code).toBe('BROWSER_SNAPSHOT');
    expect(snapRes.data).toMatchObject({
      url: 'https://portal.example.com/account',
      title: 'Account',
      activeTabId: 'tab-snap',
      snapshot: '- heading "Account"',
    });
    expect(snapRes.data).not.toHaveProperty('challengeSignals');
    expect(handoffRequests).toHaveLength(3);
    expect(handoffRequests[2]).toMatchObject({
      autoTriggered: true,
      sourceTool: 'browser_snapshot',
      toolCallId: 'tc-snap-1',
      origin: 'https://portal.example.com',
      tabId: 'tab-snap',
      url: 'https://portal.example.com',
    });
    expect(snapshotCalls[3]).toEqual({
      threadId: 'thread-1',
      tabId: 'tab-snap',
      clearChallengeCache: true,
    });
  });

  it('handles stillBlocked anti-loop on resume, records suppression, and suppresses subsequent calls on the same tab+origin', async () => {
    const registry = new HandoffRegistry();
    const requestHumanHandoff = vi.fn(async () => {});
    const target = createStubTarget({
      browserNavigate: async () =>
        makeNav(
          'https://wall.example.com/item?id=42',
          'Just a moment...',
          'tab-1',
          CF_SIGNALS,
        ),
      browserSnapshot: async () =>
        makeSnap(
          'https://wall.example.com/item?id=42',
          'Just a moment...',
          'tab-1',
          CF_SIGNALS,
        ),
    });

    const dispatcher = createComputerToolDispatcher({
      executionEnabled: true,
      target,
      threadId: 'thread-1',
      requestHumanHandoff,
      autoHandoffSuppression: makeSuppressionHooks(registry),
    });

    const first = await dispatcher.invoke('browser_navigate', {
      action: 'goto',
      url: 'https://wall.example.com/item?id=42',
    });
    expect(first.ok).toBe(true);
    expect(first.data).toMatchObject({
      url: 'https://wall.example.com/item?id=42',
      stillBlocked: true,
    });
    expect(first.data).not.toHaveProperty('challengeSignals');
    expect(requestHumanHandoff).toHaveBeenCalledTimes(1);
    expect(
      registry.getAutoHandoffSuppression(
        'user-1',
        'thread-1',
        'tab-1',
        'https://wall.example.com',
      ),
    ).toMatchObject({ reason: 'still_blocked', provider: 'cloudflare' });

    const second = await dispatcher.invoke('browser_navigate', {
      action: 'goto',
      url: 'https://wall.example.com/other',
    });
    expect(second.ok).toBe(true);
    expect(second.data).not.toHaveProperty('challengeSignals');
    expect(second.message.toLowerCase()).toContain('suppress');
    expect(requestHumanHandoff).toHaveBeenCalledTimes(1);

    registry.dispose();
  });

  it('suppresses with structured error on APPROVAL_DENIED and APPROVAL_TIMEOUT, and does not suppress on Run Stop cancellation', async () => {
    const registry = new HandoffRegistry();
    const suppressionHooks = makeSuppressionHooks(registry);
    const makeBlockedTarget = (url: string) =>
      createStubTarget({
        browserNavigate: async () =>
          makeNav(url, 'Just a moment...', 'tab-1', CF_SIGNALS),
      });

    const denyRes = await createComputerToolDispatcher({
      executionEnabled: true,
      target: makeBlockedTarget('https://deny.example.com/page'),
      threadId: 'thread-1',
      autoHandoffSuppression: suppressionHooks,
      requestHumanHandoff: async () => {
        throw new ExecutionTargetError('APPROVAL_DENIED', 'User declined');
      },
    }).invoke('browser_navigate', {
      action: 'goto',
      url: 'https://deny.example.com/page',
    });
    expect(denyRes).toMatchObject({
      ok: false,
      code: 'APPROVAL_DENIED',
      data: {
        suppressed: true,
        provider: 'cloudflare',
        host: 'deny.example.com',
      },
    });
    expect(
      registry.getAutoHandoffSuppression(
        'user-1',
        'thread-1',
        'tab-1',
        'https://deny.example.com',
      ),
    ).toMatchObject({ reason: 'denied', provider: 'cloudflare' });

    const timeoutRes = await createComputerToolDispatcher({
      executionEnabled: true,
      target: makeBlockedTarget('https://timeout.example.com/page'),
      threadId: 'thread-1',
      autoHandoffSuppression: suppressionHooks,
      requestHumanHandoff: async () => {
        throw new ExecutionTargetError('APPROVAL_TIMEOUT', 'Timed out');
      },
    }).invoke('browser_navigate', {
      action: 'goto',
      url: 'https://timeout.example.com/page',
    });
    expect(timeoutRes).toMatchObject({
      ok: false,
      code: 'APPROVAL_TIMEOUT',
      data: {
        suppressed: true,
        provider: 'cloudflare',
        host: 'timeout.example.com',
      },
    });
    expect(
      registry.getAutoHandoffSuppression(
        'user-1',
        'thread-1',
        'tab-1',
        'https://timeout.example.com',
      ),
    ).toMatchObject({ reason: 'timed_out', provider: 'cloudflare' });

    const abortRes = await createComputerToolDispatcher({
      executionEnabled: true,
      target: makeBlockedTarget('https://abort.example.com/page'),
      threadId: 'thread-1',
      autoHandoffSuppression: suppressionHooks,
      requestHumanHandoff: async () => {
        throw new ExecutionTargetError('EXECUTION_ERROR', 'Execution aborted');
      },
    }).invoke('browser_navigate', {
      action: 'goto',
      url: 'https://abort.example.com/page',
    });
    expect(abortRes.ok).toBe(false);
    expect(abortRes.code).toBe('EXECUTION_ERROR');
    expect(
      registry.getAutoHandoffSuppression(
        'user-1',
        'thread-1',
        'tab-1',
        'https://abort.example.com',
      ),
    ).toBeUndefined();

    registry.dispose();
  });

  it('never recurses on browser_request_handoff internal snapshots, passes clearChallengeCache on after, and forwards toolCallId', async () => {
    const handoffRequests: HumanHandoffRequest[] = [];
    const snapshotInputs: unknown[] = [];
    const target = createStubTarget({
      browserSnapshot: async (input) => {
        snapshotInputs.push(input);
        return makeSnap(
          'https://bank.example.com/cdn-cgi/challenge-platform/h/b',
          'Just a moment...',
          'tab-bank',
          CF_SIGNALS,
        );
      },
    });

    const dispatcher = createComputerToolDispatcher({
      executionEnabled: true,
      target,
      threadId: 'thread-7',
      requestHumanHandoff: async (req) => {
        handoffRequests.push(req);
      },
    });

    const res = await dispatcher.invoke(
      'browser_request_handoff',
      { reason: 'Manual verification', prompt: 'Please sign in.' },
      { toolCallId: 'tc-manual-1' },
    );
    expect(res).toMatchObject({
      ok: true,
      code: 'HANDOFF_RESUMED',
      data: {
        resumed: true,
        url: 'https://bank.example.com/cdn-cgi/challenge-platform/h/b',
        title: 'Just a moment...',
      },
    });
    expect(res.data).not.toHaveProperty('challengeSignals');
    expect(handoffRequests).toHaveLength(1);
    expect(handoffRequests[0]?.toolCallId).toBe('tc-manual-1');
    expect(handoffRequests[0]?.autoTriggered).toBeUndefined();
    expect(snapshotInputs).toEqual([
      { threadId: 'thread-7' },
      { threadId: 'thread-7', tabId: 'tab-bank', clearChallengeCache: true },
    ]);
  });

  it('appends non-blocking Desktop Host guidance only for Tier-1 URL challenges and never triggers Live View', async () => {
    const target = createStubTarget({
      browserNavigate: async (input) =>
        makeNav(
          input.url ?? 'https://example.com',
          'Just a moment...',
          'tab-d1',
          input.url?.includes('header-only') ? CF_SIGNALS : undefined,
        ),
    });

    const desktop = createComputerToolDispatcher({
      executionEnabled: true,
      target,
      threadId: 'thread-d1',
    });

    const urlWall = await desktop.invoke('browser_navigate', {
      action: 'goto',
      url: 'https://shop.example.com/cdn-cgi/challenge-platform/h/b?secret=1',
    });
    expect(urlWall.ok).toBe(true);
    expect(urlWall.data).not.toHaveProperty('challengeSignals');
    expect(urlWall.message).toContain(
      'Cloudflare verification required on shop.example.com',
    );
    expect(urlWall.message).toContain('Desktop browser window');

    const nonUrl = await desktop.invoke('browser_navigate', {
      action: 'goto',
      url: 'https://shop.example.com/header-only',
    });
    expect(nonUrl.ok).toBe(true);
    expect(nonUrl.data).not.toHaveProperty('challengeSignals');
    expect(nonUrl.message).not.toContain('Desktop browser window');
  });

  it('documents automatic bot-wall handoff and anti-retry/anti-re-request policy in system prompt', () => {
    const now = new Date().toISOString();
    const prompt = buildBotSystemPrompt(
      {
        id: 'bot-1',
        userId: 'user-1',
        name: 'Prime',
        description: '',
        avatar: 'sparkles',
        systemPrompt: 'You are Prime.',
        memoryNotes: '',
        executionEnabled: true,
        webSearchEnabled: true,
        targetPreference: 'auto',
        skillIds: [],
        secretIds: [],
        isDefault: true,
        createdAt: now,
        updatedAt: now,
      },
      { workspaceContext: { kind: 'cloud_sandbox', botId: 'bot-1' } },
    );
    expect(prompt).toContain('automatically trigger Human Handoff');
    expect(prompt).toContain('browser_request_handoff');
    expect(prompt).toContain('NEVER retry');
    expect(prompt).toContain('NEVER re-request Human Handoff');
  });
});
