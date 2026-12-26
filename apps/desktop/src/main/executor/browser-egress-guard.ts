import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { isIP } from 'node:net';
import {
  checkBrowserEgressUrl,
  classifyEgressIp,
  type EgressCheckResult,
} from '@bots/protocol';
import {
  normalizeBrowserError,
  type BrowserContextLike,
  type BrowserFrameLike,
  type BrowserPageLike,
  type BrowserRequestLike,
  type BrowserRouteLike,
} from './browser-helpers.js';
import { assertAborted, DesktopToolError } from './types.js';

export type DesktopDnsLookup = (
  hostname: string,
  options: { readonly all: true; readonly verbatim: true },
) => Promise<readonly LookupAddress[]>;

export const defaultDesktopDnsLookup: DesktopDnsLookup = (hostname, options) =>
  dnsLookup(hostname, options);

const BLOCKED_BY_CLIENT_RE = /ERR_BLOCKED_BY_CLIENT|blockedbyclient/i;
const DEFAULT_BLOCKED_REASON =
  'Network request blocked by desktop_metadata_only egress policy.';

function isHttpUrl(rawUrl: string): boolean {
  try {
    const { protocol } = new URL(rawUrl);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

function stripHostnameBrackets(hostname: string): string {
  const trimmed = hostname.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isBlockedByClientError(error: unknown): boolean {
  return error instanceof Error && BLOCKED_BY_CLIENT_RE.test(error.message);
}

function tryGetRequestFrame(
  request: BrowserRequestLike,
): BrowserFrameLike | null {
  try {
    return request.frame();
  } catch {
    return null;
  }
}

function tryGetRequestPage(
  request: BrowserRequestLike,
): BrowserPageLike | null {
  const frame = tryGetRequestFrame(request);
  if (!frame) {
    return null;
  }
  try {
    return frame.page();
  } catch {
    return null;
  }
}

function isMainFrameNavigation(request: BrowserRequestLike): boolean {
  if (!request.isNavigationRequest()) {
    return false;
  }
  const frame = tryGetRequestFrame(request);
  if (!frame) {
    return true;
  }
  try {
    return frame.parentFrame() === null;
  } catch {
    return true;
  }
}

async function safeRouteAbort(
  route: BrowserRouteLike,
  errorCode: string,
): Promise<void> {
  try {
    await route.abort(errorCode);
  } catch {
    // Ignore errors when the page/context closes mid-route.
  }
}

async function safeRouteContinue(route: BrowserRouteLike): Promise<void> {
  try {
    await route.continue();
  } catch {
    // Ignore errors when the page/context closes mid-route.
  }
}

async function resetPageToBlank(page: BrowserPageLike): Promise<void> {
  if (page.isClosed()) {
    return;
  }
  await page.goto('about:blank').catch(() => undefined);
}

export async function checkDesktopBrowserEgressUrl(
  rawUrl: string,
  lookup: DesktopDnsLookup = defaultDesktopDnsLookup,
): Promise<EgressCheckResult> {
  const staticCheck = checkBrowserEgressUrl(rawUrl, 'desktop_metadata_only');
  if (!staticCheck.allowed) {
    return staticCheck;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allowed: true };
  }

  const host = stripHostnameBrackets(parsed.hostname).replace(/\.+$/, '');
  if (!host || isIP(host) !== 0) {
    return { allowed: true };
  }

  let addresses: readonly LookupAddress[];
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    // Fail open on transient/proxy DNS lookup errors (ENOTFOUND/EAI_AGAIN) so corporate-proxy users resolve externally.
    return { allowed: true };
  }

  for (const entry of addresses) {
    const ipCheck = classifyEgressIp(entry.address, 'desktop_metadata_only');
    if (!ipCheck.allowed) {
      return {
        allowed: false,
        reason: `Network egress to "${host}" (resolved to ${entry.address}) is blocked by desktop_metadata_only policy.`,
      };
    }
  }
  return { allowed: true };
}

export class DesktopBrowserEgressGuard {
  private readonly lookup: DesktopDnsLookup;
  private readonly blockedByPage = new WeakMap<BrowserPageLike, string>();
  private fallbackBlockedReason: string | null = null;
  private readonly pendingRouteChecks = new Set<Promise<void>>();

  constructor(lookup: DesktopDnsLookup = defaultDesktopDnsLookup) {
    this.lookup = lookup;
  }

  async assertUrlAllowed(url: string): Promise<void> {
    const check = await checkDesktopBrowserEgressUrl(url, this.lookup);
    if (!check.allowed) {
      throw new DesktopToolError('NETWORK_BLOCKED', check.reason);
    }
  }

  async attachToContext(context: BrowserContextLike): Promise<void> {
    await context.route('**/*', (route, request) => {
      const task = this.handleRoute(route, request);
      this.pendingRouteChecks.add(task);
      void task.finally(() => {
        this.pendingRouteChecks.delete(task);
      });
      return task;
    });
  }

  async runGuardedNavigation(
    page: BrowserPageLike,
    action: string,
    signal: AbortSignal | undefined,
    op: () => Promise<unknown>,
  ): Promise<void> {
    this.clearBlocked(page);
    try {
      await op();
    } catch (err) {
      assertAborted(signal);
      await this.flushPendingRouteChecks();
      const recorded = this.consumeBlocked(page);
      if (recorded || isBlockedByClientError(err)) {
        await this.resetPageIfUnsafe(page);
        throw new DesktopToolError(
          'NETWORK_BLOCKED',
          recorded ?? DEFAULT_BLOCKED_REASON,
        );
      }
      throw normalizeBrowserError(err, `Browser navigation "${action}" failed.`);
    }
    await this.flushPendingRouteChecks();
    await this.assertPostOperationAllowed(page, true);
  }

  async runGuardedAction<T>(
    page: BrowserPageLike,
    action: string,
    signal: AbortSignal | undefined,
    op: () => Promise<T>,
  ): Promise<T> {
    const beforeUrl = page.url();
    this.clearBlocked(page);
    let result: T;
    try {
      result = await op();
    } catch (err) {
      assertAborted(signal);
      await this.flushPendingRouteChecks();
      const recorded = this.consumeBlocked(page);
      if (recorded || isBlockedByClientError(err)) {
        await this.resetPageIfUnsafe(page);
        throw new DesktopToolError(
          'NETWORK_BLOCKED',
          recorded ?? DEFAULT_BLOCKED_REASON,
        );
      }
      throw normalizeBrowserError(err, `Browser action "${action}" failed.`);
    }
    await this.flushPendingRouteChecks();
    const urlChanged = page.url() !== beforeUrl;
    await this.assertPostOperationAllowed(page, urlChanged);
    return result;
  }

  private async handleRoute(
    route: BrowserRouteLike,
    request: BrowserRequestLike,
  ): Promise<void> {
    const url = request.url();
    if (!isHttpUrl(url)) {
      await safeRouteContinue(route);
      return;
    }
    const check = await checkDesktopBrowserEgressUrl(url, this.lookup);
    if (!check.allowed) {
      if (isMainFrameNavigation(request)) {
        const page = tryGetRequestPage(request);
        if (page) {
          this.blockedByPage.set(page, check.reason);
        } else {
          this.fallbackBlockedReason = check.reason;
        }
      }
      await safeRouteAbort(route, 'blockedbyclient');
      return;
    }
    await safeRouteContinue(route);
  }

  private clearBlocked(page: BrowserPageLike): void {
    this.blockedByPage.delete(page);
    this.fallbackBlockedReason = null;
  }

  private consumeBlocked(page: BrowserPageLike): string | null {
    const pageReason = this.blockedByPage.get(page);
    if (pageReason) {
      this.blockedByPage.delete(page);
      this.fallbackBlockedReason = null;
      return pageReason;
    }
    const fallback = this.fallbackBlockedReason;
    this.fallbackBlockedReason = null;
    return fallback;
  }

  private async flushPendingRouteChecks(): Promise<void> {
    if (this.pendingRouteChecks.size > 0) {
      await Promise.allSettled([...this.pendingRouteChecks]);
    }
  }

  private async assertPostOperationAllowed(
    page: BrowserPageLike,
    runDnsLookup: boolean,
  ): Promise<void> {
    const recorded = this.consumeBlocked(page);
    if (recorded) {
      await this.resetPageIfUnsafe(page);
      throw new DesktopToolError('NETWORK_BLOCKED', recorded);
    }
    if (page.isClosed()) {
      return;
    }
    const currentUrl = page.url();
    if (!isHttpUrl(currentUrl)) {
      return;
    }
    const check = runDnsLookup
      ? await checkDesktopBrowserEgressUrl(currentUrl, this.lookup)
      : checkBrowserEgressUrl(currentUrl, 'desktop_metadata_only');
    if (!check.allowed) {
      await resetPageToBlank(page);
      throw new DesktopToolError('NETWORK_BLOCKED', check.reason);
    }
  }

  private async resetPageIfUnsafe(page: BrowserPageLike): Promise<void> {
    if (page.isClosed()) {
      return;
    }
    const currentUrl = page.url();
    if (currentUrl.startsWith('chrome-error://')) {
      await resetPageToBlank(page);
      return;
    }
    if (!isHttpUrl(currentUrl)) {
      return;
    }
    const check = await checkDesktopBrowserEgressUrl(currentUrl, this.lookup);
    if (!check.allowed) {
      await resetPageToBlank(page);
    }
  }
}
