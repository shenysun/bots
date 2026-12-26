import type {
  BrowserContextLike,
  BrowserFrameLike,
  BrowserLocatorLike,
  BrowserPageLike,
  BrowserRequestLike,
  BrowserRouteHandler,
  BrowserRouteLike,
} from '../../src/main/executor/browser-helpers.js';

export interface FakePageOptions {
  url?: string;
  title?: string;
  ariaSnapshot?: string;
  jpegBuffer?: Buffer;
}

export function createMinimalJpeg(width: number, height: number): Buffer {
  // Minimal valid JPEG SOI + SOF0 segment carrying width & height
  return Buffer.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xc0, // SOF0
    0x00,
    0x11, // length = 17
    0x08, // precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03, // components
    0x01,
    0x11,
    0x00,
    0x02,
    0x11,
    0x00,
    0x03,
    0x11,
    0x00,
    0xff,
    0xd9, // EOI
  ]);
}

export class FakePage implements BrowserPageLike {
  private currentUrl: string;
  private currentTitle: string;
  private closed = false;
  private readonly closeListeners = new Set<() => void>();
  ariaSnapshotText: string;
  jpegBuffer: Buffer;
  readonly actions: string[] = [];
  readonly history: string[] = [];
  private historyIndex = 0;

  constructor(options: FakePageOptions = {}) {
    this.currentUrl = options.url ?? 'about:blank';
    this.currentTitle = options.title ?? '';
    this.ariaSnapshotText =
      options.ariaSnapshot ?? '- heading "Example" [level=1] [ref=e1]';
    this.jpegBuffer = options.jpegBuffer ?? createMinimalJpeg(1280, 800);
    this.history.push(this.currentUrl);
  }

  url(): string {
    return this.currentUrl;
  }

  async title(): Promise<string> {
    return this.currentTitle;
  }

  isClosed(): boolean {
    return this.closed;
  }

  async goto(url: string): Promise<unknown> {
    this.actions.push(`goto:${url}`);
    this.currentUrl = url;
    this.currentTitle = `Title of ${url}`;
    this.history.splice(this.historyIndex + 1);
    this.history.push(url);
    this.historyIndex = this.history.length - 1;
    return null;
  }

  async goBack(): Promise<unknown> {
    this.actions.push('back');
    if (this.historyIndex > 0) {
      this.historyIndex -= 1;
      this.currentUrl = this.history[this.historyIndex] ?? this.currentUrl;
      this.currentTitle = `Title of ${this.currentUrl}`;
    }
    return null;
  }

  async goForward(): Promise<unknown> {
    this.actions.push('forward');
    if (this.historyIndex < this.history.length - 1) {
      this.historyIndex += 1;
      this.currentUrl = this.history[this.historyIndex] ?? this.currentUrl;
      this.currentTitle = `Title of ${this.currentUrl}`;
    }
    return null;
  }

  async reload(): Promise<unknown> {
    this.actions.push('reload');
    return null;
  }

  async bringToFront(): Promise<void> {
    this.actions.push('bringToFront');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const listener of [...this.closeListeners]) {
      listener();
    }
  }

  on(event: 'close', listener: () => void): void {
    if (event === 'close') {
      this.closeListeners.add(listener);
    }
  }

  async ariaSnapshot(): Promise<string> {
    this.actions.push('ariaSnapshot');
    return this.ariaSnapshotText;
  }

  async screenshot(options?: {
    type?: 'jpeg' | 'png';
    quality?: number;
    fullPage?: boolean;
  }): Promise<Buffer> {
    this.actions.push(
      `screenshot:${options?.type ?? 'png'}:${options?.quality ?? ''}:${options?.fullPage ? 'full' : 'view'}`,
    );
    return this.jpegBuffer;
  }

  getByRef(ref: string): BrowserLocatorLike {
    const actions = this.actions;
    return {
      click: async () => {
        actions.push(`click:${ref}`);
      },
      fill: async (value: string) => {
        actions.push(`fill:${ref}:${value}`);
      },
      pressSequentially: async (text: string) => {
        actions.push(`type:${ref}:${text}`);
      },
      press: async (key: string) => {
        actions.push(`press:${ref}:${key}`);
      },
      selectOption: async (value: string) => {
        actions.push(`select:${ref}:${value}`);
        return [value];
      },
      hover: async () => {
        actions.push(`hover:${ref}`);
      },
      waitFor: async () => {
        actions.push(`waitFor:${ref}`);
      },
    };
  }

  keyboard = {
    press: async (key: string) => {
      this.actions.push(`keyboard.press:${key}`);
    },
    type: async (text: string) => {
      this.actions.push(`keyboard.type:${text}`);
    },
  };

  mouse = {
    wheel: async (deltaX: number, deltaY: number) => {
      this.actions.push(`mouse.wheel:${deltaX},${deltaY}`);
    },
  };
}

export interface FakeRouteDispatchResult {
  readonly aborted: boolean;
  readonly errorCode?: string;
  readonly continued: boolean;
}

export class FakeContext implements BrowserContextLike {
  readonly openPages: FakePage[] = [];
  readonly routeHandlers: Array<{
    readonly url: string;
    readonly handler: BrowserRouteHandler;
  }> = [];
  private readonly closeListeners = new Set<() => void>();
  closed = false;
  closeHandler?: () => Promise<void>;

  constructor(initialPages = 1) {
    for (let i = 0; i < initialPages; i += 1) {
      this.openPages.push(new FakePage());
    }
  }

  pages(): BrowserPageLike[] {
    return this.openPages.filter((page) => !page.isClosed());
  }

  async newPage(): Promise<BrowserPageLike> {
    const page = new FakePage();
    this.openPages.push(page);
    return page;
  }

  async route(url: string, handler: BrowserRouteHandler): Promise<void> {
    this.routeHandlers.push({ url, handler });
  }

  async dispatchRequest(
    page: FakePage,
    url: string,
    options?: {
      readonly isNavigationRequest?: boolean;
      readonly isSubFrame?: boolean;
    },
  ): Promise<FakeRouteDispatchResult> {
    const handler = this.routeHandlers.at(-1)?.handler;
    if (!handler) {
      return { aborted: false, continued: true };
    }
    let aborted = false;
    let errorCode: string | undefined;
    let continued = false;
    const route: BrowserRouteLike = {
      abort: async (code?: string) => {
        aborted = true;
        errorCode = code;
      },
      continue: async () => {
        continued = true;
      },
    };
    const parentFrame: BrowserFrameLike = {
      page: () => page,
      parentFrame: () => null,
    };
    const frame: BrowserFrameLike = {
      page: () => page,
      parentFrame: () => (options?.isSubFrame ? parentFrame : null),
    };
    const request: BrowserRequestLike = {
      url: () => url,
      isNavigationRequest: () => options?.isNavigationRequest ?? true,
      frame: () => frame,
    };
    await handler(route, request);
    return { aborted, errorCode, continued };
  }

  on(event: 'close', listener: () => void): void {
    if (event === 'close') {
      this.closeListeners.add(listener);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (this.closeHandler) {
      await this.closeHandler();
    }
    this.closed = true;
    for (const page of this.openPages) {
      await page.close();
    }
    for (const listener of [...this.closeListeners]) {
      listener();
    }
  }

  simulateManualClose(): void {
    this.closed = true;
    for (const page of this.openPages) {
      void page.close();
    }
    for (const listener of [...this.closeListeners]) {
      listener();
    }
  }
}
