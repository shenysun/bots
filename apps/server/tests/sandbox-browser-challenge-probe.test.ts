import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BrowserChallengeDomMarkerSchema,
  BrowserChallengeFrameSchema,
  BrowserChallengeSignalsSchema,
  BrowserChallengeWafHeaderSchema,
} from '@bots/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  createFakeLauncher,
  DEFAULT_GUARD_OPTS,
  loadBrowserCore,
} from './support/fake-sandbox-browser.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);
const BROWSER_HELPERS_PATH = path.join(
  REPO_ROOT,
  'infra/e2b-browser/browser-helpers.mjs',
);

interface BrowserHelpersModule {
  ALLOWED_WAF_HEADERS: readonly string[];
  ALLOWED_CHALLENGE_FRAMES: readonly string[];
  ALLOWED_DOM_MARKERS: readonly string[];
  extractAllowlistedWafHeaders(
    headers: Record<string, unknown> | null | undefined,
  ): string[];
  matchChallengeFrameUrl(rawUrl: string | null | undefined): string | null;
  extractMainFrameResponseMeta(
    response: unknown,
    fallbackUrl?: string,
  ): { status?: number; wafHeaders: string[]; url: string } | null;
  probeChallengeSignals(
    page: unknown,
    cachedResponse: { status?: number; wafHeaders: string[]; url: string } | null,
  ): Promise<Record<string, unknown> | undefined>;
}

async function loadHelpers(): Promise<BrowserHelpersModule> {
  return (await import(
    pathToFileURL(BROWSER_HELPERS_PATH).href
  )) as BrowserHelpersModule;
}

interface FakeDomElement {
  nodeType: number;
  src?: string;
  attributes?: Record<string, string>;
  style?: { display?: string; visibility?: string; opacity?: string };
  rect?: { width: number; height: number };
  parentElement: FakeDomElement | null;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { width: number; height: number };
}

function makeFakeElement(opts: {
  src?: string;
  attributes?: Record<string, string>;
  display?: string;
  visibility?: string;
  opacity?: string;
  width?: number;
  height?: number;
  parentElement?: FakeDomElement | null;
}): FakeDomElement {
  const attrs = opts.attributes ?? {};
  const rect = { width: opts.width ?? 300, height: opts.height ?? 78 };
  const style = {
    display: opts.display ?? 'block',
    visibility: opts.visibility ?? 'visible',
    opacity: opts.opacity ?? '1',
  };
  return {
    nodeType: 1,
    src: opts.src,
    attributes: attrs,
    style,
    rect,
    parentElement: opts.parentElement ?? null,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name)
        ? (attrs[name] ?? null)
        : null;
    },
    getBoundingClientRect() {
      return rect;
    },
  };
}

function createFakeDomPage(options: {
  url?: string;
  selectorMap?: Record<string, FakeDomElement[]>;
  frames?: Array<{
    url: string;
    isMain?: boolean;
    parentFrame?: unknown;
    frameElement?: () => Promise<unknown>;
  }>;
}) {
  const selectorMap = options.selectorMap ?? {};
  const mainFrameObj = {
    url: () => options.url ?? 'https://protected.example.com/',
    parentFrame: () => null,
  };
  const childFrames = (options.frames ?? []).map((f) => ({
    url: () => f.url,
    parentFrame: () => (f.isMain ? null : (f.parentFrame ?? mainFrameObj)),
    ...(f.frameElement ? { frameElement: f.frameElement } : {}),
  }));

  const fakeDocument = {
    querySelectorAll(selector: string) {
      const results: FakeDomElement[] = [];
      for (const part of selector.split(',').map((s) => s.trim())) {
        const matched = selectorMap[part];
        if (matched) results.push(...matched);
      }
      return results;
    },
  };
  const fakeWindow = {
    getComputedStyle(el: FakeDomElement) {
      return (
        el.style ?? { display: 'block', visibility: 'visible', opacity: '1' }
      );
    },
  };

  return {
    url: () => options.url ?? 'https://protected.example.com/',
    mainFrame: () => mainFrameObj,
    frames: () => [mainFrameObj, ...childFrames],
    async evaluate<T>(fn: (...args: unknown[]) => T, ...args: unknown[]): Promise<T> {
      const g = globalThis as unknown as Record<string, unknown>;
      const prevDoc = g.document;
      const prevWin = g.window;
      g.document = fakeDocument;
      g.window = fakeWindow;
      try {
        return fn(...args);
      } finally {
        if (prevDoc === undefined) delete g.document;
        else g.document = prevDoc;
        if (prevWin === undefined) delete g.window;
        else g.window = prevWin;
      }
    },
  };
}

describe('Cloud Sandbox browser challenge probe helpers', () => {
  it('maintains exact enum token parity with @bots/protocol', async () => {
    const helpers = await loadHelpers();

    expect([...helpers.ALLOWED_WAF_HEADERS].sort()).toEqual(
      [...BrowserChallengeWafHeaderSchema.options].sort(),
    );
    expect([...helpers.ALLOWED_CHALLENGE_FRAMES].sort()).toEqual(
      [...BrowserChallengeFrameSchema.options].sort(),
    );
    expect([...helpers.ALLOWED_DOM_MARKERS].sort()).toEqual(
      [...BrowserChallengeDomMarkerSchema.options].sort(),
    );
  });

  it('extracts only allowlisted WAF header tokens and strips cookies, authorization, and arbitrary headers', async () => {
    const helpers = await loadHelpers();

    const tokens = helpers.extractAllowlistedWafHeaders({
      'CF-Mitigated': 'challenge',
      Server: 'cloudflare',
      'X-Amzn-Waf-Action': 'CAPTCHA',
      'x-datadome': 'protected',
      'X-PX-Blocked': '1',
      'X-Sucuri-Block': 'true',
      'Set-Cookie': 'session=super-secret-cookie',
      Cookie: 'auth=top-secret',
      Authorization: 'Bearer sk-secret-token',
      'X-Custom-Header': 'internal-only',
    });

    expect(tokens).toEqual(
      expect.arrayContaining([
        'cf-mitigated:challenge',
        'server:cloudflare',
        'x-amzn-waf-action:captcha',
        'x-datadome:protected',
        'x-px-blocked',
        'x-sucuri-block',
      ]),
    );
    expect(tokens).toHaveLength(6);
    expect(JSON.stringify(tokens)).not.toContain('secret');
    expect(JSON.stringify(tokens)).not.toContain('cookie');
    expect(JSON.stringify(tokens)).not.toContain('Bearer');

    expect(
      helpers.extractAllowlistedWafHeaders({
        server: 'ddos-guard',
        'x-amzn-waf-action': 'challenge',
        'x-px-blocked': '0',
        'x-sucuri-block': 'false',
      }),
    ).toEqual(['server:ddos-guard', 'x-amzn-waf-action:challenge']);

    expect(
      helpers.extractAllowlistedWafHeaders({ server: 'AkamaiGHost' }),
    ).toEqual(['server:akamaighost']);
  });

  it('matches canonical challenge frame URLs and rejects reCAPTCHA v3 anchor and arbitrary iframes', async () => {
    const helpers = await loadHelpers();

    expect(
      helpers.matchChallengeFrameUrl(
        'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv',
      ),
    ).toBe('cloudflare_turnstile');
    expect(
      helpers.matchChallengeFrameUrl(
        'https://www.google.com/recaptcha/api2/bframe?hl=en&k=sitekey',
      ),
    ).toBe('recaptcha_bframe');
    expect(
      helpers.matchChallengeFrameUrl(
        'https://www.recaptcha.net/recaptcha/enterprise/bframe?hl=en',
      ),
    ).toBe('recaptcha_bframe');
    expect(
      helpers.matchChallengeFrameUrl(
        'https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=challenge',
      ),
    ).toBe('hcaptcha_challenge');
    expect(
      helpers.matchChallengeFrameUrl(
        'https://geo.captcha-delivery.com/captcha/?initialCid=123',
      ),
    ).toBe('datadome');
    expect(
      helpers.matchChallengeFrameUrl(
        'https://client-api.arkoselabs.com/fc/gc/?token=abc',
      ),
    ).toBe('arkose');
    expect(
      helpers.matchChallengeFrameUrl(
        'https://abc123.token.awswaf.com/abc/challenge.html',
      ),
    ).toBe('aws_waf');
    expect(
      helpers.matchChallengeFrameUrl(
        'https://shop.example.com/_Incapsula_Resource?SWCW=1',
      ),
    ).toBe('incapsula');

    // Invisible reCAPTCHA v3 anchor iframe and arbitrary URLs must never match
    expect(
      helpers.matchChallengeFrameUrl(
        'https://www.google.com/recaptcha/api2/anchor?ar=1&k=sitekey&size=invisible',
      ),
    ).toBeNull();
    expect(
      helpers.matchChallengeFrameUrl('https://embeds.example.com/secret?token=xyz'),
    ).toBeNull();
    expect(helpers.matchChallengeFrameUrl('about:blank')).toBeNull();
    expect(helpers.matchChallengeFrameUrl('javascript:void(0)')).toBeNull();
  });

  it('filters hidden, zero-size, opacity-0, and invisible-badge CAPTCHA widgets and iframes while emitting visibly rendered ones', async () => {
    const helpers = await loadHelpers();

    const hiddenParent = makeFakeElement({ display: 'none' });
    const hiddenPage = createFakeDomPage({
      selectorMap: {
        '.cf-turnstile': [makeFakeElement({ width: 0, height: 0 })],
        '.g-recaptcha': [
          makeFakeElement({ visibility: 'hidden' }),
          makeFakeElement({ opacity: '0' }),
          makeFakeElement({ attributes: { 'data-size': 'invisible' } }),
          makeFakeElement({ parentElement: hiddenParent }),
        ],
        '.h-captcha': [makeFakeElement({ display: 'none' })],
        '.grecaptcha-badge': [makeFakeElement({ width: 256, height: 60 })],
        'iframe[src]': [
          makeFakeElement({
            src: 'https://www.google.com/recaptcha/api2/bframe?hl=en',
            width: 0,
            height: 0,
          }),
          makeFakeElement({
            src: 'https://newassets.hcaptcha.com/captcha/v1/x/hcaptcha.html',
            opacity: '0',
          }),
          makeFakeElement({
            src: 'https://challenges.cloudflare.com/turnstile/v0/api',
            visibility: 'hidden',
          }),
        ],
      },
      frames: [
        {
          url: 'https://www.google.com/recaptcha/api2/bframe?hl=en',
          frameElement: async () => ({
            evaluate: async () => false,
            dispose: async () => undefined,
          }),
        },
        {
          url: 'https://client-api.arkoselabs.com/fc/gc/',
          frameElement: async () => {
            throw new Error('Blocked cross-origin frame access');
          },
        },
      ],
    });

    const hiddenSignals = await helpers.probeChallengeSignals(hiddenPage, null);
    expect(hiddenSignals).toBeUndefined();

    // Now test visibly rendered widgets & challenge iframes
    const visiblePage = createFakeDomPage({
      selectorMap: {
        '.cf-turnstile': [makeFakeElement({ width: 300, height: 65 })],
        '.g-recaptcha': [makeFakeElement({ width: 304, height: 78 })],
        '.h-captcha': [makeFakeElement({ width: 303, height: 78 })],
        '#challenge-running': [makeFakeElement({ width: 600, height: 40 })],
        'iframe[src]': [
          makeFakeElement({
            src: 'https://www.google.com/recaptcha/api2/bframe?hl=en&secret=1',
            width: 400,
            height: 580,
          }),
          makeFakeElement({
            src: 'https://random-ad.example.com/banner?token=abc',
            width: 728,
            height: 90,
          }),
        ],
      },
      frames: [
        {
          url: 'https://client-api.arkoselabs.com/fc/gc/?token=secret-arkose',
          frameElement: async () => ({
            evaluate: async () => true,
            dispose: async () => undefined,
          }),
        },
      ],
    });

    const visibleSignals = await helpers.probeChallengeSignals(visiblePage, {
      status: 403,
      wafHeaders: ['server:cloudflare'],
      url: 'https://protected.example.com/',
    });

    expect(visibleSignals).toBeDefined();
    const parsed = BrowserChallengeSignalsSchema.parse(visibleSignals);
    expect(parsed.httpStatus).toBe(403);
    expect(parsed.wafHeaders).toEqual(['server:cloudflare']);
    expect(parsed.domMarkers).toEqual(
      expect.arrayContaining([
        'cf_challenge_running',
        'cf_turnstile',
        'recaptcha_widget',
        'hcaptcha_widget',
      ]),
    );
    expect(parsed.challengeFrames).toEqual(
      expect.arrayContaining(['recaptcha_bframe', 'arkose']),
    );
    expect(JSON.stringify(parsed)).not.toContain('secret');
    expect(JSON.stringify(parsed)).not.toContain('random-ad');
  });

  it('degrades cleanly on minimal fake pages without evaluate, frames, or mainFrame', async () => {
    const helpers = await loadHelpers();

    const minimalPage = {
      url: () => 'https://minimal.example.com/page',
    };
    const signals = await helpers.probeChallengeSignals(minimalPage, {
      status: 200,
      wafHeaders: [],
      url: 'https://minimal.example.com/page',
    });
    expect(signals).toEqual({ httpStatus: 200 });

    const brokenEvaluatePage = {
      url: () => 'https://broken.example.com/page',
      evaluate: async () => {
        throw new Error('Execution context was destroyed');
      },
      frames: () => {
        throw new Error('Target closed');
      },
    };
    const fallbackSignals = await helpers.probeChallengeSignals(
      brokenEvaluatePage,
      null,
    );
    expect(fallbackSignals).toBeUndefined();
  });

  it('probes new_tab(url)/back/forward and fill/type/press/select/wait, omits close_tab, clears on origin change and set_mode:view, and preserves live DOM after clearChallengeCache', async () => {
    const core = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'infra/e2b-browser/browser-core.mjs')).href
    )) as {
      createBrowserDaemonHandler: (opts: Record<string, unknown>) => {
        handleRpc: (req: { method: string; args?: Record<string, unknown> }) => Promise<{
          ok: boolean;
          result?: Record<string, unknown>;
        }>;
        startLiveSession: (
          cmd: Record<string, unknown>,
          onEvent: (e: Record<string, unknown>) => void,
        ) => Promise<{
          sendCommand: (cmd: Record<string, unknown>) => Promise<void>;
          stop: (reason?: string) => Promise<void>;
        }>;
        dispose: () => Promise<void>;
      };
    };

    const makePage = () => {
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      const loc = {
        click: async () => undefined,
        fill: async () => undefined,
        pressSequentially: async () => undefined,
        press: async () => undefined,
        selectOption: async () => undefined,
        hover: async () => undefined,
        waitFor: async () => undefined,
      };
      const p = {
        currentUrl: 'about:blank',
        closed: false,
        domMarkers: [] as string[],
        nextResp: undefined as unknown,
        url() { return p.currentUrl; },
        async title() { return 'Test'; },
        async goto(url: string) { p.currentUrl = url; return p.nextResp; },
        async goBack() { return p.nextResp; },
        async goForward() { return p.nextResp; },
        async reload() { return p.nextResp; },
        async close() { p.closed = true; },
        isClosed() { return p.closed; },
        on(ev: string, fn: (...args: unknown[]) => void) {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
        },
        off(ev: string, fn: (...args: unknown[]) => void) {
          listeners.set(ev, (listeners.get(ev) ?? []).filter((f) => f !== fn));
        },
        emit(ev: string, ...args: unknown[]) {
          for (const fn of listeners.get(ev) ?? []) fn(...args);
        },
        async ariaSnapshot() { return '- document'; },
        getByRef() { return loc; },
        keyboard: { press: async () => undefined, type: async () => undefined },
        mouse: { wheel: async () => undefined },
        async evaluate() { return { domMarkers: p.domMarkers, iframeSrcs: [] }; },
      };
      return p;
    };

    const pages = [makePage()];
    const handler = core.createBrowserDaemonHandler({
      guardProxyOptions: DEFAULT_GUARD_OPTS,
      launchPersistentContext: async () => ({
        pages: () => pages.filter((p) => !p.closed),
        newPage: async () => {
          const np = makePage();
          np.nextResp = {
            status: () => 403,
            url: () => 'https://gate.example.com/start',
            headers: () => ({ 'x-amzn-waf-action': 'captcha' }),
          };
          pages.push(np);
          return np;
        },
        newCDPSession: async () => ({
          on: () => undefined,
          off: () => undefined,
          send: async () => ({}),
          detach: async () => undefined,
        }),
        close: async () => undefined,
      }),
    });

    // new_tab with URL probes
    const opened = await handler.handleRpc({
      method: 'browser_navigate',
      args: { action: 'new_tab', url: 'https://gate.example.com/start', threadId: 't-m' },
    });
    expect(opened.result?.challengeSignals).toEqual({
      httpStatus: 403,
      wafHeaders: ['x-amzn-waf-action:captcha'],
    });
    const tabId = opened.result!.activeTabId as string;
    const activePage = pages[1]!;

    // back, forward, and interactive act actions (fill, type, press, select, wait) all probe
    for (const req of [
      { method: 'browser_navigate', args: { action: 'back', threadId: 't-m', tabId } },
      { method: 'browser_navigate', args: { action: 'forward', threadId: 't-m', tabId } },
      { method: 'browser_act', args: { action: 'fill', ref: 'e1', text: 'a', threadId: 't-m', tabId } },
      { method: 'browser_act', args: { action: 'type', text: 'b', threadId: 't-m', tabId } },
      { method: 'browser_act', args: { action: 'press', key: 'Enter', threadId: 't-m', tabId } },
      { method: 'browser_act', args: { action: 'select', ref: 'e1', value: 'v', threadId: 't-m', tabId } },
      { method: 'browser_act', args: { action: 'wait', ref: 'e1', threadId: 't-m', tabId } },
    ]) {
      const res = await handler.handleRpc(req);
      expect(res.ok).toBe(true);
      expect(res.result?.challengeSignals).toEqual({
        httpStatus: 403,
        wafHeaders: ['x-amzn-waf-action:captcha'],
      });
    }

    // clearChallengeCache: true clears stale 403/WAF headers while still probing live DOM markers
    activePage.domMarkers = ['aws_waf_captcha'];
    const refreshed = await handler.handleRpc({
      method: 'browser_snapshot',
      args: { threadId: 't-m', tabId, clearChallengeCache: true },
    });
    expect(refreshed.result?.challengeSignals).toEqual({
      domMarkers: ['aws_waf_captcha'],
    });

    // set_mode: 'view' releases takeover lock and clears cached response
    activePage.domMarkers = [];
    activePage.emit('response', {
      status: () => 403,
      url: () => 'https://gate.example.com/start',
      headers: () => ({ 'cf-mitigated': 'challenge' }),
    });
    const live = await handler.startLiveSession(
      { type: 'start', liveSessionId: 'live-m', threadId: 't-m', tabId, mode: 'takeover' },
      () => undefined,
    );
    await live.sendCommand({ type: 'set_mode', mode: 'view' });
    await live.stop('done');
    const afterView = await handler.handleRpc({
      method: 'browser_snapshot',
      args: { threadId: 't-m', tabId },
    });
    expect(afterView.result?.challengeSignals).toBeUndefined();

    // Origin change (same pathname, different host) clears cached response
    activePage.emit('response', {
      status: () => 403,
      url: () => 'https://gate.example.com/start',
      headers: () => ({ 'cf-mitigated': 'challenge' }),
    });
    activePage.currentUrl = 'https://other.example.com/start';
    const afterOrigin = await handler.handleRpc({
      method: 'browser_snapshot',
      args: { threadId: 't-m', tabId },
    });
    expect(afterOrigin.result?.challengeSignals).toBeUndefined();

    // close_tab omits challengeSignals
    const closed = await handler.handleRpc({
      method: 'browser_navigate',
      args: { action: 'close_tab', threadId: 't-m', tabId },
    });
    expect(closed.ok).toBe(true);
    expect(closed.result?.challengeSignals).toBeUndefined();

    await handler.dispose();
  });

  it('captures main-frame responses, scopes probing to page-loading/interactive/snapshot actions, and ignores subresources', async () => {
    const { createBrowserDaemonHandler } = await loadBrowserCore();
    const { launchPersistentContext, contexts } = createFakeLauncher();
    const handler = createBrowserDaemonHandler({
      launchPersistentContext,
      guardProxyOptions: DEFAULT_GUARD_OPTS,
    });

    await handler.handleRpc({ method: 'browser_navigate', args: { action: 'list_tabs', threadId: 't-probe' } });
    const page = contexts[0]!.openPages[0]!;
    const mainFrame = { parentFrame: () => null };
    const subFrame = { parentFrame: () => mainFrame };
    page.mainFrame = () => mainFrame;
    const evalSpy = vi.fn(async () => ({ domMarkers: ['cf_challenge_running'], iframeSrcs: [] }));
    page.evaluate = evalSpy;
    page.nextResponse = {
      status: () => 403,
      url: () => 'https://cf.example.com/wall',
      headers: () => ({ 'cf-mitigated': 'challenge', server: 'cloudflare', 'set-cookie': 'secret=1', authorization: 'Bearer secret' }),
    };

    const gotoRes = await handler.handleRpc({ method: 'browser_navigate', args: { action: 'goto', url: 'https://cf.example.com/wall', threadId: 't-probe' } });
    expect(gotoRes.result?.challengeSignals).toEqual({
      httpStatus: 403,
      wafHeaders: ['cf-mitigated:challenge', 'server:cloudflare'],
      domMarkers: ['cf_challenge_running'],
    });

    // Subframe and non-document fetch responses must not overwrite cached main-frame metadata
    page.emit?.('response', {
      status: () => 503, url: () => 'https://cf.example.com/wall', frame: () => subFrame,
      headers: () => ({ 'x-datadome': 'protected' }),
      request: () => ({ isNavigationRequest: () => true, resourceType: () => 'document' }),
    });
    page.emit?.('response', {
      status: () => 429, url: () => 'https://cf.example.com/wall', frame: () => mainFrame,
      headers: () => ({ 'x-px-blocked': '1' }),
      request: () => ({ isNavigationRequest: () => false, resourceType: () => 'fetch' }),
    });
    const snap = await handler.handleRpc({ method: 'browser_snapshot', args: { threadId: 't-probe' } });
    expect(snap.result?.challengeSignals).toMatchObject({ httpStatus: 403, wafHeaders: ['cf-mitigated:challenge', 'server:cloudflare'] });

    // Non-probing actions omit probing entirely
    evalSpy.mockClear();
    const nonProbing = await Promise.all([
      handler.handleRpc({ method: 'browser_navigate', args: { action: 'list_tabs', threadId: 't-probe' } }),
      handler.handleRpc({ method: 'browser_navigate', args: { action: 'new_tab', threadId: 't-probe' } }),
      handler.handleRpc({ method: 'browser_navigate', args: { action: 'switch_tab', tabId: 'tab-1', threadId: 't-probe' } }),
      handler.handleRpc({ method: 'browser_act', args: { action: 'hover', ref: 'e1', threadId: 't-probe' } }),
      handler.handleRpc({ method: 'browser_act', args: { action: 'scroll', direction: 'down', threadId: 't-probe' } }),
      handler.handleRpc({ method: 'browser_screenshot', args: { threadId: 't-probe' } }),
    ]);
    for (const r of nonProbing) {
      expect(r.ok).toBe(true);
      expect(r.result?.challengeSignals).toBeUndefined();
    }
    expect(evalSpy).not.toHaveBeenCalled();

    const clickRes = await handler.handleRpc({ method: 'browser_act', args: { action: 'click', ref: 'e1', threadId: 't-probe' } });
    const reloadRes = await handler.handleRpc({ method: 'browser_navigate', args: { action: 'reload', threadId: 't-probe' } });
    expect(clickRes.result?.challengeSignals).toBeDefined();
    expect(reloadRes.result?.challengeSignals).toBeDefined();
    expect(evalSpy).toHaveBeenCalledTimes(2);
    await handler.dispose();
  });

  it('clears cached lastMainFrameResponse on origin/path change, releaseTakeoverLock, and snapshot clearChallengeCache: true', async () => {
    const { createBrowserDaemonHandler } = await loadBrowserCore();
    const { launchPersistentContext, contexts } = createFakeLauncher();
    const handler = createBrowserDaemonHandler({
      launchPersistentContext,
      guardProxyOptions: DEFAULT_GUARD_OPTS,
    });

    await handler.handleRpc({ method: 'browser_navigate', args: { action: 'list_tabs', threadId: 't-clr' } });
    const page = contexts[0]!.openPages[0]!;
    const cfResp = { status: () => 403, url: () => 'https://bank.example.com/challenge', headers: () => ({ 'cf-mitigated': 'challenge' }) };
    page.nextResponse = cfResp;
    const nav = await handler.handleRpc({ method: 'browser_navigate', args: { action: 'goto', url: 'https://bank.example.com/challenge', threadId: 't-clr' } });
    const tabId = nav.result!.activeTabId as string;
    expect(nav.result?.challengeSignals).toEqual({ httpStatus: 403, wafHeaders: ['cf-mitigated:challenge'] });

    // 1) clearChallengeCache: true synchronously clears cached 403 even without Live View
    const cleared = await handler.handleRpc({ method: 'browser_snapshot', args: { threadId: 't-clr', tabId, clearChallengeCache: true } });
    expect(cleared.result?.challengeSignals).toBeUndefined();

    // 2) releaseTakeoverLock clears cached 403 when takeover ends
    page.emit?.('response', cfResp);
    const live = await handler.startLiveSession(
      { type: 'start', liveSessionId: 'live-clr', threadId: 't-clr', tabId, mode: 'takeover' },
      () => undefined,
    );
    await live.stop('handoff_completed');
    const postTakeover = await handler.handleRpc({ method: 'browser_snapshot', args: { threadId: 't-clr', tabId } });
    expect(postTakeover.result?.challengeSignals).toBeUndefined();

    // 3) Origin or pathname change clears cached 403
    page.emit?.('response', cfResp);
    page.currentUrl = 'https://bank.example.com/dashboard';
    const postPath = await handler.handleRpc({ method: 'browser_snapshot', args: { threadId: 't-clr', tabId } });
    expect(postPath.result?.challengeSignals).toBeUndefined();

    await handler.dispose();
  });
});
