import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_CREATE_MCP_TOOL,
  ARTIFACT_CREATE_TOOL_NAME,
  ARTIFACT_MAX_CONTENT_BYTES,
  ARTIFACT_UPDATE_TOOL_NAME,
  ArtifactKindSchema,
  ArtifactRevisionDtoSchema,
  ArtifactSummaryDtoSchema,
  ArtifactsDeleteParamsSchema,
  ArtifactsDeleteResultSchema,
  ArtifactsDeletedPayloadSchema,
  ArtifactsGetParamsSchema,
  ArtifactsGetResultSchema,
  ArtifactsListParamsSchema,
  ArtifactsListResultSchema,
  ArtifactsPinParamsSchema,
  ArtifactsPinResultSchema,
  ArtifactsUpdatedPayloadSchema,
  ErrorCodeSchema,
  parseArtifactToolResult,
} from '../src/index.js';

const SAMPLE_SUMMARY = {
  id: 'art-1',
  title: 'Sales Dashboard',
  kind: 'html' as const,
  currentVersion: 2,
  pinned: true,
  summary: 'Updated Q3 numbers',
  sourceSessionId: 'bot-1',
  creatorBotId: 'bot-1',
  lastAuthorBotId: 'bot-2',
  createdAt: '2026-04-01T00:00:00.000Z',
  updatedAt: '2026-04-02T00:00:00.000Z',
};

describe('@bots/protocol artifacts', () => {
  it('validates artifact kinds and rejects unsupported kinds', () => {
    expect(ArtifactKindSchema.parse('html')).toBe('html');
    expect(ArtifactKindSchema.parse('markdown')).toBe('markdown');
    expect(ArtifactKindSchema.parse('svg')).toBe('svg');
    expect(ArtifactKindSchema.parse('mermaid')).toBe('mermaid');
    expect(ArtifactKindSchema.safeParse('python').success).toBe(false);
  });

  it('includes all artifact error codes in ErrorCodeSchema', () => {
    expect(ErrorCodeSchema.parse('ARTIFACT_NOT_FOUND')).toBe('ARTIFACT_NOT_FOUND');
    expect(ErrorCodeSchema.parse('ARTIFACT_VERSION_NOT_FOUND')).toBe(
      'ARTIFACT_VERSION_NOT_FOUND',
    );
    expect(ErrorCodeSchema.parse('ARTIFACT_CONTENT_TOO_LARGE')).toBe(
      'ARTIFACT_CONTENT_TOO_LARGE',
    );
    expect(ErrorCodeSchema.parse('ARTIFACT_INVALID_KIND')).toBe(
      'ARTIFACT_INVALID_KIND',
    );
  });

  it('enforces the 256 KB UTF-8 byte ceiling on revision content', () => {
    const exactLimit = 'a'.repeat(ARTIFACT_MAX_CONTENT_BYTES);
    expect(
      ArtifactRevisionDtoSchema.safeParse({
        artifactId: 'art-1',
        version: 1,
        content: exactLimit,
        summary: null,
        authorBotId: 'bot-1',
        createdAt: '2026-04-01T00:00:00.000Z',
      }).success,
    ).toBe(true);

    // Multi-byte UTF-8 characters (3 bytes each) exceeding 256 KB even with < 256k chars
    const overLimitUtf8 = '中'.repeat(Math.floor(ARTIFACT_MAX_CONTENT_BYTES / 3) + 1);
    expect(
      ArtifactRevisionDtoSchema.safeParse({
        artifactId: 'art-1',
        version: 1,
        content: overLimitUtf8,
        summary: null,
        authorBotId: 'bot-1',
        createdAt: '2026-04-01T00:00:00.000Z',
      }).success,
    ).toBe(false);
  });

  it('validates WS RPC payloads and metadata-only broadcast events', () => {
    expect(ArtifactSummaryDtoSchema.parse(SAMPLE_SUMMARY).id).toBe('art-1');
    expect(ArtifactsListParamsSchema.parse({ pinnedOnly: true }).pinnedOnly).toBe(
      true,
    );
    expect(
      ArtifactsListResultSchema.parse({ artifacts: [SAMPLE_SUMMARY] }).artifacts,
    ).toHaveLength(1);

    expect(
      ArtifactsGetParamsSchema.parse({ artifactId: 'art-1', version: 2 }),
    ).toEqual({ artifactId: 'art-1', version: 2 });
    expect(
      ArtifactsGetResultSchema.parse({
        artifact: SAMPLE_SUMMARY,
        revision: {
          artifactId: 'art-1',
          version: 2,
          content: '<h1>Hello</h1>',
          summary: 'v2',
          authorBotId: 'bot-2',
          createdAt: '2026-04-02T00:00:00.000Z',
        },
        availableVersions: [1, 2],
      }).availableVersions,
    ).toEqual([1, 2]);

    expect(
      ArtifactsPinParamsSchema.parse({ artifactId: 'art-1', pinned: false }),
    ).toEqual({ artifactId: 'art-1', pinned: false });
    expect(
      ArtifactsPinResultSchema.parse({ artifact: SAMPLE_SUMMARY }).artifact.pinned,
    ).toBe(true);

    expect(
      ArtifactsDeleteParamsSchema.parse({ artifactId: 'art-1' }).artifactId,
    ).toBe('art-1');
    expect(
      ArtifactsDeleteResultSchema.parse({ deleted: true, artifactId: 'art-1' })
        .deleted,
    ).toBe(true);

    const updated = ArtifactsUpdatedPayloadSchema.parse({
      artifact: SAMPLE_SUMMARY,
      sourceSessionId: 'bot-1',
      runId: 'run-42',
    });
    expect(updated.runId).toBe('run-42');
    expect('content' in updated).toBe(false);

    expect(
      ArtifactsDeletedPayloadSchema.parse({ artifactId: 'art-1' }).artifactId,
    ).toBe('art-1');
  });

  it('parses artifact_create and artifact_update tool call outputs for inline cards', () => {
    const payload = JSON.stringify({
      ok: true,
      data: {
        artifactId: 'art-1',
        title: 'Sales Dashboard',
        kind: 'html',
        version: 1,
        pinned: false,
      },
    });

    expect(parseArtifactToolResult(ARTIFACT_CREATE_TOOL_NAME, payload)).toEqual({
      artifactId: 'art-1',
      title: 'Sales Dashboard',
      kind: 'html',
      version: 1,
      pinned: false,
    });
    expect(parseArtifactToolResult(ARTIFACT_CREATE_MCP_TOOL, payload)?.version).toBe(
      1,
    );
    expect(parseArtifactToolResult(ARTIFACT_UPDATE_TOOL_NAME, payload)?.title).toBe(
      'Sales Dashboard',
    );
    expect(parseArtifactToolResult('artifact_get', payload)).toBeNull();
    expect(
      parseArtifactToolResult(
        ARTIFACT_CREATE_TOOL_NAME,
        JSON.stringify({ ok: false, code: 'ARTIFACT_CONTENT_TOO_LARGE' }),
      ),
    ).toBeNull();
  });
});
