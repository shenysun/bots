import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_CREATE_MCP_TOOL,
  ARTIFACT_CREATE_TOOL_NAME,
  parseArtifactToolResult,
} from '@bots/protocol';
import {
  assertDifferential,
  normalizeValue,
  runDifferential,
} from '../kit/differential.js';

describe('differential testing helper', () => {
  it('passes when baseline and candidate produce identical outputs', async () => {
    const report = await runDifferential({
      inputs: [1, 2, 3],
      baseline: (n) => ({ doubled: n * 2, parity: n % 2 === 0 ? 'even' : 'odd' }),
      candidate: (n) => ({ doubled: n + n, parity: n % 2 === 0 ? 'even' : 'odd' }),
    });

    expect(report.passed).toBe(true);
    expect(report.total).toBe(3);
    expect(report.matched).toBe(3);
    expect(report.approved).toBe(0);
    expect(report.unexpected).toBe(0);
  });

  it('passes when volatile timestamps, UUIDs, ignored keys, and whitespace are normalized', async () => {
    interface RawOutput {
      readonly id: string;
      readonly createdAt: string;
      readonly requestId: string;
      readonly summary: string;
      readonly items: readonly { readonly id: string; readonly text: string }[];
    }

    const report = await runDifferential<string, RawOutput, unknown>({
      inputs: ['alpha', 'beta'],
      baseline: (label) => ({
        id: '11111111-1111-4111-8111-111111111111',
        createdAt: '2026-01-01T00:00:00.000Z',
        requestId: 'req-old-1',
        summary: `  Result   for\n\t${label}  `,
        items: [
          {
            id: '22222222-2222-4222-8222-222222222222',
            text: `item  ${label}`,
          },
        ],
      }),
      candidate: (label) => ({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        createdAt: '2026-12-23T08:15:30.123Z',
        requestId: 'req-new-99',
        summary: `Result for ${label}`,
        items: [
          {
            id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            text: `item ${label}`,
          },
        ],
      }),
      normalize: (output) =>
        normalizeValue(output, {
          ignoreKeys: ['requestId'],
          normalizeIsoTimestamps: true,
          normalizeUuids: true,
          collapseWhitespace: true,
        }),
    });

    expect(report.passed).toBe(true);
    expect(report.matched).toBe(2);
    expect(report.unexpected).toBe(0);
  });

  it('passes when differences match the explicit approved-differences allowlist', async () => {
    const report = await runDifferential({
      inputs: ['case-a', 'case-b'],
      baseline: (name) => ({
        name,
        engine: 'legacy-v1',
        meta: { latencyMs: 12 },
      }),
      candidate: (name) => ({
        name,
        engine: 'next-v2',
        meta: { latencyMs: 8 },
      }),
      approvedDifferences: [
        {
          reason: 'Expected engine identifier bump from legacy-v1 to next-v2',
          path: '$.engine',
          match: ({ baseline, candidate }) =>
            baseline === 'legacy-v1' && candidate === 'next-v2',
        },
        {
          reason: 'Latency metric is informational',
          path: /^\$\.meta\.latencyMs$/,
        },
      ],
    });

    expect(report.passed).toBe(true);
    expect(report.matched).toBe(0);
    expect(report.approved).toBe(2);
    expect(report.unexpected).toBe(0);
    expect(report.cases[0]?.status).toBe('approved-diff');
    expect(report.cases[0]?.approvedDiffs.map((d) => d.approvedBy)).toEqual([
      'Expected engine identifier bump from legacy-v1 to next-v2',
      'Latency metric is informational',
    ]);
  });

  it('fails with structured diff details on unexpected divergence', async () => {
    const report = await runDifferential({
      inputs: ['ok', 'drift'],
      baseline: (input) => ({
        status: 'ok',
        value: input === 'drift' ? 10 : 1,
      }),
      candidate: (input) => ({
        status: 'ok',
        value: input === 'drift' ? 99 : 1,
      }),
    });

    expect(report.passed).toBe(false);
    expect(report.matched).toBe(1);
    expect(report.unexpected).toBe(1);
    expect(report.cases[1]?.unexpectedDiffs).toEqual([
      { path: '$.value', baseline: 10, candidate: 99 },
    ]);

    await expect(
      assertDifferential({
        inputs: ['ok', 'drift'],
        baseline: (input) => ({ status: 'ok', value: input === 'drift' ? 10 : 1 }),
        candidate: (input) => ({ status: 'ok', value: input === 'drift' ? 99 : 1 }),
      }),
    ).rejects.toThrow(/\$\.value/);
  });

  it('reference check: parseArtifactToolResult matches across direct and MCP-prefixed tool names', async () => {
    const samples = [
      {
        envelope: {
          ok: true,
          data: {
            artifactId: 'art-1',
            title: 'Counter Widget',
            kind: 'html',
            version: 1,
            pinned: false,
          },
        },
      },
      {
        envelope: {
          ok: true,
          data: {
            artifactId: 'art-2',
            title: 'System Diagram',
            kind: 'mermaid',
            version: 3,
            pinned: true,
          },
        },
      },
      {
        envelope: { ok: false, code: 'VALIDATION_ERROR', message: 'bad input' },
      },
    ] as const;

    const report = await assertDifferential({
      inputs: samples,
      baseline: (sample) =>
        parseArtifactToolResult(ARTIFACT_CREATE_TOOL_NAME, sample.envelope),
      candidate: (sample) =>
        parseArtifactToolResult(
          ARTIFACT_CREATE_MCP_TOOL,
          JSON.stringify(sample.envelope),
        ),
    });

    expect(report.passed).toBe(true);
    expect(report.matched).toBe(samples.length);
  });
});
