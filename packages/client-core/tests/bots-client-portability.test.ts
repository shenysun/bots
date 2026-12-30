import { describe, expect, it, vi } from 'vitest';
import {
  PORTABILITY_MAX_BUNDLE_BYTES,
  PORTABILITY_ROUTES,
  PortabilityErrorDetailsSchema,
  type ExportPreviewResult,
  type ImportApplyResult,
  type ImportPreviewResult,
} from '@bots/protocol';
import { ClientApiError } from '../src/auth-client.js';
import { createBotsClient } from '../src/bots-client.js';
import {
  applyImport,
  downloadExport,
  previewExport,
  previewImport,
} from '../src/bots-client-portability.js';
import type { PlatformBridge } from '../src/platform-bridge.js';

function makeBridge(options: {
  token?: string | null;
  fetchImpl: typeof fetch;
}): PlatformBridge {
  return {
    fetch: options.fetchImpl,
    createWebSocket: () => {
      throw new Error('not used');
    },
    storage: {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    },
    randomUUID: () => 'uuid-1',
    ...(options.token !== undefined
      ? {
          sessionToken: {
            get: async () => options.token ?? null,
            set: async () => undefined,
            clear: async () => undefined,
          },
        }
      : {}),
  };
}

const SAMPLE_EXPORT_PREVIEW: ExportPreviewResult = {
  schemaVersion: 1,
  scope: 'workspace',
  filename: 'workspace-bundle.yaml',
  byteSize: 1024,
  maxBytes: PORTABILITY_MAX_BUNDLE_BYTES,
  blocked: false,
  counts: {
    bots: 2,
    skills: 1,
    groups: 1,
    routines: 1,
    connectors: 1,
    secrets: 1,
  },
  omitted: {
    archivedBots: 0,
    archivedGroups: 0,
    archivedGroupMembers: 0,
    emptyGroups: 0,
    emptyGroupRoutines: 0,
  },
  safetyFindings: [],
  limitErrors: [],
  warnings: [],
};

const SAMPLE_IMPORT_PREVIEW: ImportPreviewResult = {
  schemaVersion: 1,
  scope: 'bot',
  mode: 'clone',
  recommendedMode: 'clone',
  byteSize: 512,
  blocked: false,
  counts: {
    botsCreated: 1,
    botsUpdated: 0,
    skillsCreated: 1,
    skillsUpdated: 0,
    groupsCreated: 0,
    groupsUpdated: 0,
    routinesCreated: 0,
    routinesUpdated: 0,
  },
  skills: [
    {
      action: 'create',
      sourceSlug: 'pr-review',
      targetSlug: 'pr-review',
      name: 'PR Review',
      renamed: false,
    },
  ],
  bots: [
    {
      action: 'create',
      bundleKey: 'prime',
      sourceName: 'Prime',
      targetName: 'Prime (Copy)',
      isDefault: false,
      renamed: true,
      ambiguousFallback: false,
      addedSkills: ['pr-review'],
      unmountedSkills: [],
      keptSkills: [],
      preservedConnectorsCount: 0,
      preservedSecretsCount: 0,
    },
  ],
  groups: [],
  routines: [],
  connectors: [],
  secrets: [],
  webhookChecklist: [],
  safetyFindings: [],
  limitErrors: [],
  validationErrors: [],
  warnings: [],
};

const SAMPLE_IMPORT_APPLY: ImportApplyResult = {
  schemaVersion: 1,
  scope: 'bot',
  mode: 'clone',
  counts: SAMPLE_IMPORT_PREVIEW.counts,
  skills: SAMPLE_IMPORT_PREVIEW.skills,
  bots: SAMPLE_IMPORT_PREVIEW.bots,
  groups: [],
  routines: [],
  connectors: [],
  secrets: [],
  webhookChecklist: [],
  warnings: [],
};

describe('bots-client-portability', () => {
  it('previewExport calls exact exportPreview route with Web cookie auth and query params', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify(SAMPLE_EXPORT_PREVIEW), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const bridge = makeBridge({ fetchImpl: fetchMock });

    const workspaceResult = await previewExport('https://api.example.com', bridge, {
      scope: 'workspace',
    });
    expect(workspaceResult).toEqual(SAMPLE_EXPORT_PREVIEW);

    const [wsUrl, wsInit] = fetchMock.mock.calls[0]!;
    expect(wsUrl).toBe(
      `https://api.example.com${PORTABILITY_ROUTES.exportPreview}?scope=workspace`,
    );
    expect(wsInit?.method).toBe('GET');
    expect(wsInit?.credentials).toBe('include');
    expect(wsInit?.headers).toEqual({});

    await previewExport('https://api.example.com', bridge, {
      scope: 'bot',
      botId: 'bot-42',
    });
    const [botUrl] = fetchMock.mock.calls[1]!;
    expect(botUrl).toBe(
      `https://api.example.com${PORTABILITY_ROUTES.exportPreview}?scope=bot&botId=bot-42`,
    );
  });

  it('rejects invalid export query shapes before hitting network', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const bridge = makeBridge({ fetchImpl: fetchMock });

    await expect(
      previewExport('https://api.example.com', bridge, { scope: 'bot' }),
    ).rejects.toThrow();
    await expect(
      previewExport('https://api.example.com', bridge, {
        scope: 'workspace',
        botId: 'bot-1',
      }),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('downloadExport uses Desktop Bearer auth, parses RFC 5987 filename, and returns YAML text + Blob', async () => {
    const yamlText = 'schemaVersion: 1\nscope: bot\nbots: []\n';
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(yamlText, {
        status: 200,
        headers: {
          'content-type': 'application/yaml; charset=utf-8',
          'content-disposition':
            'attachment; filename="fallback.yaml"; filename*=UTF-8\'\'prime-%E9%85%8D%E7%BD%AE.yaml',
        },
      }),
    );
    const bridge = makeBridge({ token: 'desktop-token-99', fetchImpl: fetchMock });

    const downloaded = await downloadExport(
      'https://api.example.com',
      bridge,
      { scope: 'bot', botId: 'bot-prime' },
      { signal: controller.signal },
    );

    expect(downloaded.text).toBe(yamlText);
    expect(downloaded.filename).toBe('prime-配置.yaml');
    expect(downloaded.contentType).toBe('application/yaml; charset=utf-8');
    expect(downloaded.blob).toBeInstanceOf(Blob);
    expect(await downloaded.blob.text()).toBe(yamlText);

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(
      `https://api.example.com${PORTABILITY_ROUTES.exportDownload}?scope=bot&botId=bot-prime`,
    );
    expect(init?.method).toBe('GET');
    expect(init?.credentials).toBe('omit');
    expect(init?.headers).toEqual({ authorization: 'Bearer desktop-token-99' });
    expect(init?.signal).toBe(controller.signal);
  });

  it('previewImport and applyImport POST JSON payloads to exact PORTABILITY_ROUTES', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(SAMPLE_IMPORT_PREVIEW), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(SAMPLE_IMPORT_APPLY), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    const bridge = makeBridge({ token: 'tok-import', fetchImpl: fetchMock });
    const yaml = 'schemaVersion: 1\nscope: bot\n';

    const preview = await previewImport('https://api.example.com', bridge, {
      content: yaml,
    });
    expect(preview).toEqual(SAMPLE_IMPORT_PREVIEW);

    const [previewUrl, previewInit] = fetchMock.mock.calls[0]!;
    expect(previewUrl).toBe(
      `https://api.example.com${PORTABILITY_ROUTES.importPreview}`,
    );
    expect(previewInit?.method).toBe('POST');
    expect(previewInit?.credentials).toBe('omit');
    expect(previewInit?.headers).toEqual({
      authorization: 'Bearer tok-import',
      'content-type': 'application/json',
    });
    expect(previewInit?.body).toBe(JSON.stringify({ content: yaml }));

    const applied = await applyImport('https://api.example.com', bridge, {
      content: yaml,
      mode: 'clone',
    });
    expect(applied).toEqual(SAMPLE_IMPORT_APPLY);

    const [applyUrl, applyInit] = fetchMock.mock.calls[1]!;
    expect(applyUrl).toBe(
      `https://api.example.com${PORTABILITY_ROUTES.importApply}`,
    );
    expect(applyInit?.method).toBe('POST');
    expect(applyInit?.body).toBe(
      JSON.stringify({ content: yaml, mode: 'clone' }),
    );
  });

  it('preserves structured error details for VALIDATION_ERROR, PAYLOAD_TOO_LARGE, and RATE_LIMITED', async () => {
    const findingsDetails = {
      findings: [
        {
          kind: 'api_key',
          severity: 'block',
          entityType: 'bot',
          entityKey: 'prime',
          entityName: 'Prime',
          field: 'systemPrompt',
          count: 1,
          hint: 'Detected API key',
        },
      ],
    };

    const fetch422 = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'VALIDATION_ERROR',
            message: '检测到敏感凭据，已阻止导出',
            details: findingsDetails,
          },
        }),
        { status: 422, headers: { 'content-type': 'application/json' } },
      ),
    );
    const err422 = await downloadExport(
      'https://api.example.com',
      makeBridge({ fetchImpl: fetch422 }),
      { scope: 'workspace' },
    ).catch((e: unknown) => e);

    expect(err422).toBeInstanceOf(ClientApiError);
    expect(err422).toMatchObject({
      code: 'VALIDATION_ERROR',
      status: 422,
      message: '检测到敏感凭据，已阻止导出',
      details: findingsDetails,
    });

    const limitDetails = {
      limitErrors: [
        {
          code: 'bundle_too_large',
          message: 'Bundle exceeds 6 MiB limit',
          actual: PORTABILITY_MAX_BUNDLE_BYTES + 1,
          limit: PORTABILITY_MAX_BUNDLE_BYTES,
          unit: 'bytes',
          guidance: 'Export individual bots instead.',
        },
      ],
    };
    const fetch413 = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'PAYLOAD_TOO_LARGE',
            message: '配置包超过 6 MiB 上限',
            details: limitDetails,
          },
        }),
        { status: 413, headers: { 'content-type': 'application/json' } },
      ),
    );
    const err413 = await previewImport(
      'https://api.example.com',
      makeBridge({ fetchImpl: fetch413 }),
      { content: 'schemaVersion: 1' },
    ).catch((e: unknown) => e);
    expect(err413).toBeInstanceOf(ClientApiError);
    expect(err413).toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      status: 413,
      details: limitDetails,
    });

    const fetch429 = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'RATE_LIMITED',
            message: '已有导入任务正在执行',
            details: { retryAfterMs: 3000 },
          },
        }),
        { status: 429, headers: { 'content-type': 'application/json' } },
      ),
    );
    const err429 = await applyImport(
      'https://api.example.com',
      makeBridge({ fetchImpl: fetch429 }),
      { content: 'schemaVersion: 1', mode: 'merge' },
    ).catch((e: unknown) => e);
    expect(err429).toBeInstanceOf(ClientApiError);
    expect(err429).toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      details: { retryAfterMs: 3000 },
    });
  });

  it('rejects > 6 MiB import content client-side with structured PAYLOAD_TOO_LARGE ClientApiError without fetching', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const bridge = makeBridge({ fetchImpl: fetchMock });

    const oversizedAscii = 'a'.repeat(PORTABILITY_MAX_BUNDLE_BYTES + 1);
    const previewErr = await previewImport('https://api.example.com', bridge, {
      content: oversizedAscii,
    }).catch((e: unknown) => e);

    expect(previewErr).toBeInstanceOf(ClientApiError);
    expect(previewErr).toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      status: 413,
    });
    const parsedPreviewDetails = PortabilityErrorDetailsSchema.parse(
      (previewErr as ClientApiError).details,
    );
    expect(parsedPreviewDetails.limitErrors).toEqual([
      {
        code: 'bundle_too_large',
        message: expect.stringContaining('6 MiB'),
        actual: PORTABILITY_MAX_BUNDLE_BYTES + 1,
        limit: PORTABILITY_MAX_BUNDLE_BYTES,
        unit: 'bytes',
      },
    ]);

    // Multi-byte UTF-8: char length < 6 MiB, UTF-8 byte length > 6 MiB
    const multiByteChars = Math.floor(PORTABILITY_MAX_BUNDLE_BYTES / 3) + 1;
    const oversizedUtf8 = '中'.repeat(multiByteChars);
    expect(oversizedUtf8.length).toBeLessThan(PORTABILITY_MAX_BUNDLE_BYTES);
    const applyErr = await applyImport('https://api.example.com', bridge, {
      content: oversizedUtf8,
      mode: 'merge',
    }).catch((e: unknown) => e);

    expect(applyErr).toBeInstanceOf(ClientApiError);
    expect(applyErr).toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      status: 413,
    });
    const parsedApplyDetails = PortabilityErrorDetailsSchema.parse(
      (applyErr as ClientApiError).details,
    );
    expect(parsedApplyDetails.limitErrors).toEqual([
      {
        code: 'bundle_too_large',
        message: expect.stringContaining('6 MiB'),
        actual: multiByteChars * 3,
        limit: PORTABILITY_MAX_BUNDLE_BYTES,
        unit: 'bytes',
      },
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('exposes portability methods on BotsClient', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(SAMPLE_EXPORT_PREVIEW), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('schemaVersion: 1\nscope: workspace\n', {
          status: 200,
          headers: {
            'content-type': 'application/yaml',
            'content-disposition': 'attachment; filename="workspace.yaml"',
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(SAMPLE_IMPORT_PREVIEW), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(SAMPLE_IMPORT_APPLY), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

    const client = createBotsClient({
      baseUrl: 'https://api.example.com/',
      wsUrl: 'wss://api.example.com/ws',
      bridge: makeBridge({ fetchImpl: fetchMock }),
    });

    try {
      const ep = await client.previewExport({ scope: 'workspace' });
      expect(ep.counts.bots).toBe(2);

      const dl = await client.downloadExport({ scope: 'workspace' });
      expect(dl.filename).toBe('workspace.yaml');
      expect(dl.text).toContain('schemaVersion: 1');

      const ip = await client.previewImport({ content: dl.text });
      expect(ip.recommendedMode).toBe('clone');

      const ia = await client.applyImport({ content: dl.text, mode: 'clone' });
      expect(ia.counts.botsCreated).toBe(1);
    } finally {
      client.dispose();
    }
  });
});
