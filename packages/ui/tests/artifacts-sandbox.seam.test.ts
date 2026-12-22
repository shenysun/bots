import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_CREATE_MCP_TOOL,
  ARTIFACT_UPDATE_MCP_TOOL,
  type ArtifactSummaryDto,
  type ArtifactsUpdatedPayload,
  type ChatMessageDto,
} from '@bots/protocol';
import type { ActiveSessionRun } from '@bots/client-core';
import {
  ARTIFACT_HTML_CSP,
  buildSandboxedHtmlSrcdoc,
  buildSandboxedSvgSrcdoc,
  sanitizeArtifactSvg,
} from '../src/utils/artifactSandbox.js';
import {
  extractArtifactToolCards,
  shouldAutoOpenArtifactUpdate,
} from '../src/utils/artifactCards.js';

function makeSummary(overrides?: Partial<ArtifactSummaryDto>): ArtifactSummaryDto {
  const now = '2026-04-01T00:00:00.000Z';
  return {
    id: 'art-1',
    title: 'Sales Chart',
    kind: 'html',
    currentVersion: 1,
    pinned: false,
    summary: null,
    sourceSessionId: 'bot-1',
    creatorBotId: 'bot-1',
    lastAuthorBotId: 'bot-1',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Artifact sandbox & card projection utilities', () => {
  it('injects strict zero-network CSP meta tag into full HTML documents and fragments', () => {
    const fullDoc = '<!DOCTYPE html><html><head><title>Demo</title></head><body><h1>Hi</h1></body></html>';
    const wrappedDoc = buildSandboxedHtmlSrcdoc(fullDoc);
    expect(wrappedDoc).toContain('http-equiv="Content-Security-Policy"');
    expect(wrappedDoc).toContain(ARTIFACT_HTML_CSP);
    expect(wrappedDoc.indexOf(ARTIFACT_HTML_CSP)).toBeLessThan(wrappedDoc.indexOf('<title>Demo</title>'));

    const fragment = '<div id="app">Hello</div><script>document.getElementById("app").textContent="OK"</script>';
    const wrappedFragment = buildSandboxedHtmlSrcdoc(fragment);
    expect(wrappedFragment).toContain('http-equiv="Content-Security-Policy"');
    expect(wrappedFragment).toContain(ARTIFACT_HTML_CSP);
    expect(wrappedFragment).toContain(fragment);
  });

  it('sanitizes SVG by stripping scripts, inline event handlers, and foreignObject', () => {
    const hostileSvg = [
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">',
      '<script>alert("xss")</script>',
      '<foreignObject width="100" height="100"><body xmlns="http://www.w3.org/1999/xhtml"><script>alert(2)</script></body></foreignObject>',
      '<rect width="50" height="50" onclick="alert(3)" fill="teal" />',
      '</svg>',
    ].join('');

    const sanitized = sanitizeArtifactSvg(hostileSvg);
    expect(sanitized.toLowerCase()).not.toContain('<script');
    expect(sanitized.toLowerCase()).not.toContain('foreignobject');
    expect(sanitized.toLowerCase()).not.toContain('onload=');
    expect(sanitized.toLowerCase()).not.toContain('onclick=');
    expect(sanitized).toContain('<rect');

    const srcdoc = buildSandboxedSvgSrcdoc(hostileSvg);
    expect(srcdoc).toContain("default-src 'none'");
    expect(srcdoc.toLowerCase()).not.toContain('<script');
    expect(srcdoc.toLowerCase()).not.toContain('foreignobject');
  });

  it('projects completed artifact_create and artifact_update toolCalls into inline cards', () => {
    const msg: ChatMessageDto = {
      id: 'msg-1',
      role: 'assistant',
      content: 'Created your chart.',
      createdAt: '2026-04-01T00:00:00.000Z',
      toolCalls: [
        {
          id: 'tc-1',
          name: ARTIFACT_CREATE_MCP_TOOL,
          summary: 'Sales Chart',
          status: 'completed',
          output: JSON.stringify({
            ok: true,
            data: {
              artifactId: 'art-1',
              title: 'Sales Chart',
              kind: 'html',
              version: 1,
              pinned: false,
            },
          }),
        },
        {
          id: 'tc-2',
          name: ARTIFACT_UPDATE_MCP_TOOL,
          summary: 'Sales Chart',
          status: 'completed',
          isError: true,
          output: JSON.stringify({ ok: false, code: 'VALIDATION_ERROR', message: 'bad' }),
        },
        {
          id: 'tc-3',
          name: ARTIFACT_UPDATE_MCP_TOOL,
          summary: 'Sales Chart',
          status: 'running',
          output: JSON.stringify({
            ok: true,
            data: {
              artifactId: 'art-1',
              title: 'Sales Chart',
              kind: 'html',
              version: 2,
              pinned: false,
            },
          }),
        },
        {
          id: 'tc-4',
          name: ARTIFACT_UPDATE_MCP_TOOL,
          summary: 'Sales Chart v2',
          status: 'completed',
          output: JSON.stringify({
            ok: true,
            data: {
              artifactId: 'art-1',
              title: 'Sales Chart v2',
              kind: 'html',
              version: 2,
              pinned: false,
            },
          }),
        },
      ],
    };

    const cards = extractArtifactToolCards(msg);
    expect(cards).toEqual([
      {
        artifactId: 'art-1',
        title: 'Sales Chart',
        kind: 'html',
        version: 1,
        pinned: false,
      },
      {
        artifactId: 'art-1',
        title: 'Sales Chart v2',
        kind: 'html',
        version: 2,
        pinned: false,
      },
    ]);
  });

  it('enforces desktop-only, active-session, active-runId auto-open rules', () => {
    const activeRun: ActiveSessionRun = {
      runId: 'run-active',
      botId: 'bot-1',
      prompt: {
        id: 'p-1',
        role: 'user',
        content: 'Build chart',
        createdAt: '2026-04-01T00:00:00.000Z',
      },
      lastSeq: 1,
      status: 'streaming',
      thinking: '',
      content: '',
      toolCalls: [],
      subagents: [],
    };

    const matchingEvent: ArtifactsUpdatedPayload = {
      artifact: makeSummary(),
      sourceSessionId: 'bot-1',
      runId: 'run-active',
    };

    expect(
      shouldAutoOpenArtifactUpdate({
        event: matchingEvent,
        selectedSessionId: 'bot-1',
        activeRun,
        isDesktop: true,
      }),
    ).toBe(true);

    // Mobile never auto-opens
    expect(
      shouldAutoOpenArtifactUpdate({
        event: matchingEvent,
        selectedSessionId: 'bot-1',
        activeRun,
        isDesktop: false,
      }),
    ).toBe(false);

    // Inactive session never auto-opens
    expect(
      shouldAutoOpenArtifactUpdate({
        event: { ...matchingEvent, sourceSessionId: 'bot-2' },
        selectedSessionId: 'bot-1',
        activeRun,
        isDesktop: true,
      }),
    ).toBe(false);

    // Background Routine run (different runId or missing runId) never auto-opens
    expect(
      shouldAutoOpenArtifactUpdate({
        event: { ...matchingEvent, runId: 'run-routine-bg' },
        selectedSessionId: 'bot-1',
        activeRun,
        isDesktop: true,
      }),
    ).toBe(false);

    expect(
      shouldAutoOpenArtifactUpdate({
        event: { artifact: makeSummary(), sourceSessionId: 'bot-1' },
        selectedSessionId: 'bot-1',
        activeRun,
        isDesktop: true,
      }),
    ).toBe(false);
  });
});
