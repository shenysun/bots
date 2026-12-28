import type {
  BotsSessionStore,
  InferenceRunRequest,
  InferenceStreamEvent,
} from '@bots/server/testing';
import { describe, expect, it, vi } from 'vitest';
import { scanTextForSecrets } from '../kit/evidence-guard.js';
import { ScriptedInferenceRunner } from '../kit/scripted-inference.js';

function createRequest(
  userMessage: string,
  invokeComputer: InferenceRunRequest['computerTools']['invoke'],
): {
  readonly request: InferenceRunRequest;
  readonly appendSpy: ReturnType<typeof vi.fn>;
} {
  const appendSpy = vi.fn(async () => {});
  const sessionStore: BotsSessionStore = {
    append: appendSpy,
    load: vi.fn(async () => null),
  } as unknown as BotsSessionStore;

  const request: InferenceRunRequest = {
    sessionId: 'bot-1',
    bot: {
      id: 'bot-1',
      userId: 'user-1',
      name: 'Default Bot',
      description: 'Helper',
      avatar: 'bot',
      systemPrompt: 'Initial prompt',
      memoryNotes: '',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'prefer_desktop',
      preferredMachineId: null,
      modelTier: null,
      connectorIds: [],
      skillIds: [],
      secretIds: [],
      isDefault: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    userMessage,
    systemPrompt: 'Initial prompt',
    model: 'test-model',
    resumeSessionId: 'sdk-sess-1',
    claudeConfigDir: '/tmp/claude',
    sessionStore,
    disallowedTools: [],
    allowedTools: [],
    selfConfigMcpServer: {} as InferenceRunRequest['selfConfigMcpServer'],
    selfConfigTools: {
      invoke: vi.fn(async () => ({
        ok: true,
        code: 'OK',
        message: 'ok',
      })),
    },
    computerMcpServer: {} as InferenceRunRequest['computerMcpServer'],
    computerTools: { invoke: invokeComputer },
  };

  return { request, appendSpy };
}

async function collectEvents(
  runner: ScriptedInferenceRunner,
  request: InferenceRunRequest,
): Promise<InferenceStreamEvent[]> {
  const events: InferenceStreamEvent[] = [];
  for await (const event of runner.runTurn(request)) {
    events.push(event);
  }
  return events;
}

describe('ScriptedInferenceRunner browser directives', () => {
  it('invokes browser_navigate(action: goto) for [e2e:browser-navigate] and formats success and failure', async () => {
    const invoke = vi.fn(async () => ({
      ok: true,
      code: 'BROWSER_NAVIGATED',
      message: 'Browser on http://127.0.0.1:41234/login (1 open tab(s)).',
      data: {
        url: 'http://127.0.0.1:41234/login',
        title: 'Fixture Sign In',
        activeTabId: 'tab-1',
        tabs: [
          {
            tabId: 'tab-1',
            url: 'http://127.0.0.1:41234/login',
            title: 'Fixture Sign In',
            active: true,
          },
        ],
      },
    }));
    const runner = new ScriptedInferenceRunner(0);
    const { request } = createRequest(
      '[e2e:browser-navigate] http://127.0.0.1:41234/login',
      invoke,
    );
    const events = await collectEvents(runner, request);

    const toolStarted = events.find((e) => e.type === 'tool_started');
    expect(toolStarted).toMatchObject({
      name: 'mcp__computer__browser_navigate',
      input: { action: 'goto', url: 'http://127.0.0.1:41234/login' },
    });
    expect(invoke).toHaveBeenCalledWith(
      'browser_navigate',
      {
        action: 'goto',
        url: 'http://127.0.0.1:41234/login',
      },
      {
        toolCallId:
          toolStarted?.type === 'tool_started' ? toolStarted.toolCallId : '',
      },
    );
    expect(events.find((e) => e.type === 'tool_completed')).toMatchObject({
      name: 'mcp__computer__browser_navigate',
      isError: false,
    });
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'Browser navigated: http://127.0.0.1:41234/login | title=Fixture Sign In',
    );

    const failInvoke = vi.fn(async () => ({
      ok: false,
      code: 'BROWSER_UNAVAILABLE',
      message: 'No supported browser could be launched.',
    }));
    const failRun = createRequest(
      '[e2e:browser-navigate] http://127.0.0.1:41234/login',
      failInvoke,
    );
    const failEvents = await collectEvents(runner, failRun.request);
    expect(failEvents.find((e) => e.type === 'tool_completed')).toMatchObject({
      name: 'mcp__computer__browser_navigate',
      isError: true,
    });
    const failCompleted = failEvents.find((e) => e.type === 'completed');
    expect(
      failCompleted?.type === 'completed' && failCompleted.message.content,
    ).toBe(
      'Browser navigate failed (BROWSER_UNAVAILABLE): No supported browser could be launched.',
    );
  });

  it('invokes browser_snapshot({}) for [e2e:browser-snapshot] and returns verbatim ARIA snapshot text', async () => {
    const ariaSnapshot = [
      '- main:',
      '  - heading "Fixture Sign In" [level=1]',
      '  - textbox "Username" [ref=e2]',
      '  - textbox "Passcode" [ref=e3]',
      '  - button "Sign In" [ref=e4]',
    ].join('\n');
    const invoke = vi.fn(async () => ({
      ok: true,
      code: 'BROWSER_SNAPSHOT',
      message: 'Captured ARIA snapshot.',
      data: {
        url: 'http://127.0.0.1:41234/login',
        title: 'Fixture Sign In',
        activeTabId: 'tab-1',
        tabs: [],
        snapshot: ariaSnapshot,
        truncated: false,
      },
    }));
    const runner = new ScriptedInferenceRunner(0);
    const { request } = createRequest('[e2e:browser-snapshot]', invoke);
    const events = await collectEvents(runner, request);

    const toolStarted = events.find((e) => e.type === 'tool_started');
    expect(toolStarted).toMatchObject({
      name: 'mcp__computer__browser_snapshot',
      input: {},
    });
    expect(invoke).toHaveBeenCalledWith(
      'browser_snapshot',
      {},
      {
        toolCallId:
          toolStarted?.type === 'tool_started' ? toolStarted.toolCallId : '',
      },
    );
    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      `Browser snapshot: http://127.0.0.1:41234/login | title=Fixture Sign In | truncated=false\n${ariaSnapshot}`,
    );

    const failInvoke = vi.fn(async () => ({
      ok: false,
      code: 'EXECUTION_ERROR',
      message: 'Snapshot timed out',
    }));
    const failRun = createRequest('[e2e:browser-snapshot]', failInvoke);
    const failEvents = await collectEvents(runner, failRun.request);
    const failCompleted = failEvents.find((e) => e.type === 'completed');
    expect(
      failCompleted?.type === 'completed' && failCompleted.message.content,
    ).toBe('Browser snapshot failed (EXECUTION_ERROR): Snapshot timed out');
  });

  it('invokes browser_screenshot({}) for [e2e:browser-screenshot] without emitting base64 in chat or persisted tool output', async () => {
    const fakeBase64 = 'FAKE_JPEG_BASE64_PAYLOAD_SHOULD_NOT_APPEAR_IN_TEXT';
    const invoke = vi.fn(async () => ({
      ok: true,
      code: 'BROWSER_SCREENSHOT',
      message: 'Captured 1280x800 screenshot.',
      data: {
        url: 'http://127.0.0.1:41234/dashboard',
        title: 'Fixture Dashboard',
        mimeType: 'image/jpeg',
        width: 1280,
        height: 800,
      },
      images: [{ data: fakeBase64, mimeType: 'image/jpeg' }],
    }));
    const runner = new ScriptedInferenceRunner(0);
    const { request, appendSpy } = createRequest(
      '[e2e:browser-screenshot]',
      invoke,
    );
    const events = await collectEvents(runner, request);

    const toolStarted = events.find((e) => e.type === 'tool_started');
    expect(invoke).toHaveBeenCalledWith(
      'browser_screenshot',
      {},
      {
        toolCallId:
          toolStarted?.type === 'tool_started' ? toolStarted.toolCallId : '',
      },
    );
    const toolCompleted = events.find((e) => e.type === 'tool_completed');
    expect(toolCompleted).toMatchObject({
      name: 'mcp__computer__browser_screenshot',
      isError: false,
    });
    expect(JSON.stringify(toolCompleted)).not.toContain(fakeBase64);

    const completed = events.find((e) => e.type === 'completed');
    expect(completed?.type === 'completed' && completed.message.content).toBe(
      'Browser screenshot: 1280x800 image/jpeg images=1',
    );
    expect(JSON.stringify(appendSpy.mock.calls)).not.toContain(fakeBase64);

    const failInvoke = vi.fn(async () => ({
      ok: false,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Screenshot too large',
    }));
    const failRun = createRequest('[e2e:browser-screenshot]', failInvoke);
    const failEvents = await collectEvents(runner, failRun.request);
    const failCompleted = failEvents.find((e) => e.type === 'completed');
    expect(
      failCompleted?.type === 'completed' && failCompleted.message.content,
    ).toBe('Browser screenshot failed (PAYLOAD_TOO_LARGE): Screenshot too large');
  });

  it('invokes browser_act for [e2e:browser-act] with optional value, handles APPROVAL_DENIED, and stays EvidenceGuard-safe', async () => {
    const runner = new ScriptedInferenceRunner(0);

    const fillInvoke = vi.fn(async () => ({
      ok: true,
      code: 'BROWSER_ACTED',
      message: 'Executed browser action "fill".',
      data: {
        action: 'fill',
        url: 'http://127.0.0.1:41234/login',
        title: 'Fixture Sign In',
        activeTabId: 'tab-1',
      },
    }));
    const fillRun = createRequest(
      '[e2e:browser-act] fill | e3 | fixture-passcode-117',
      fillInvoke,
    );
    const fillEvents = await collectEvents(runner, fillRun.request);

    const fillStarted = fillEvents.find((e) => e.type === 'tool_started');
    expect(fillStarted).toMatchObject({
      name: 'mcp__computer__browser_act',
      input: { action: 'fill', ref: 'e3', text: 'fixture-passcode-117' },
    });
    expect(fillInvoke).toHaveBeenCalledWith(
      'browser_act',
      {
        action: 'fill',
        ref: 'e3',
        text: 'fixture-passcode-117',
      },
      {
        toolCallId:
          fillStarted?.type === 'tool_started' ? fillStarted.toolCallId : '',
      },
    );
    const fillCompleted = fillEvents.find((e) => e.type === 'completed');
    expect(
      fillCompleted?.type === 'completed' && fillCompleted.message.content,
    ).toBe('Browser acted: fill on http://127.0.0.1:41234/login');
    expect(
      scanTextForSecrets(
        JSON.stringify(fillRun.appendSpy.mock.calls),
        'browser-act-fill',
      ),
    ).toEqual([]);

    const clickInvoke = vi.fn(async () => ({
      ok: true,
      code: 'BROWSER_ACTED',
      message: 'Executed browser action "click".',
      data: {
        action: 'click',
        url: 'http://127.0.0.1:41234/dashboard',
        title: 'Fixture Dashboard',
        activeTabId: 'tab-1',
      },
    }));
    const clickRun = createRequest('[e2e:browser-act] click | e4', clickInvoke);
    const clickEvents = await collectEvents(runner, clickRun.request);

    const clickStarted = clickEvents.find((e) => e.type === 'tool_started');
    expect(clickInvoke).toHaveBeenCalledWith(
      'browser_act',
      {
        action: 'click',
        ref: 'e4',
      },
      {
        toolCallId:
          clickStarted?.type === 'tool_started' ? clickStarted.toolCallId : '',
      },
    );
    const clickCompleted = clickEvents.find((e) => e.type === 'completed');
    expect(
      clickCompleted?.type === 'completed' && clickCompleted.message.content,
    ).toBe('Browser acted: click on http://127.0.0.1:41234/dashboard');

    const deniedInvoke = vi.fn(async () => ({
      ok: false,
      code: 'APPROVAL_DENIED',
      message: 'User denied the approval request',
    }));
    const deniedRun = createRequest(
      '[e2e:browser-act] click | e4',
      deniedInvoke,
    );
    const deniedEvents = await collectEvents(runner, deniedRun.request);

    expect(deniedEvents.find((e) => e.type === 'tool_completed')).toMatchObject(
      {
        name: 'mcp__computer__browser_act',
        isError: true,
      },
    );
    const deniedCompleted = deniedEvents.find((e) => e.type === 'completed');
    expect(
      deniedCompleted?.type === 'completed' && deniedCompleted.message.content,
    ).toBe(
      'Browser act failed (APPROVAL_DENIED): User denied the approval request',
    );
    expect(
      scanTextForSecrets(
        JSON.stringify(deniedRun.appendSpy.mock.calls),
        'browser-act-denied',
      ),
    ).toEqual([]);
  });
});
