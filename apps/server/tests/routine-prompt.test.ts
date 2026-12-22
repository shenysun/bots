import type { SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';
import {
  stripRoutineMeta,
  wrapPromptWithRoutineMeta,
} from '../src/routines/routine-prompt.js';
import { projectTranscriptToMessages } from '../src/transcript/projection.js';

describe('Routine prompt metadata & transcript projection', () => {
  it('round-trips RoutineTriggerMeta with Unicode and special characters', () => {
    const meta = {
      routineId: 'rt-42',
      routineName: '每日巡检 "Prod" <alert>',
      triggerKind: 'webhook' as const,
      triggeredAt: '2026-12-22T09:00:00.000Z',
    };
    const wrapped = wrapPromptWithRoutineMeta('Inspect latest alert.', meta);
    expect(wrapped).toContain('<bots_routine');
    expect(wrapped).toContain('Inspect latest alert.');

    const stripped = stripRoutineMeta(wrapped);
    expect(stripped.cleanText).toBe('Inspect latest alert.');
    expect(stripped.routineMeta).toEqual(meta);
  });

  it('leaves ordinary user messages untouched', () => {
    expect(stripRoutineMeta('Hello world')).toEqual({
      cleanText: 'Hello world',
    });
  });

  it('projects routineMeta onto ChatMessageDto for string and content-block user entries', () => {
    const meta = {
      routineId: 'rt-1',
      routineName: 'Morning Brief',
      triggerKind: 'schedule' as const,
      triggeredAt: '2026-12-22T09:00:00.000Z',
    };
    const wrapped = wrapPromptWithRoutineMeta('Summarize open PRs.', meta);

    const entries: SessionStoreEntry[] = [
      {
        type: 'user',
        uuid: 'u-1',
        timestamp: '2026-12-22T09:00:00.000Z',
        message: { role: 'user', content: wrapped },
      },
      {
        type: 'assistant',
        uuid: 'a-1',
        timestamp: '2026-12-22T09:00:05.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '3 PRs are open.' }],
        },
      },
      {
        type: 'user',
        uuid: 'u-2',
        timestamp: '2026-12-22T10:00:00.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: wrapped }],
        },
      },
    ];

    const projected = projectTranscriptToMessages(entries);
    expect(projected).toHaveLength(3);
    expect(projected[0]).toMatchObject({
      id: 'u-1',
      role: 'user',
      content: 'Summarize open PRs.',
      routineMeta: meta,
    });
    expect(projected[1]).toMatchObject({
      id: 'a-1',
      role: 'assistant',
      content: '3 PRs are open.',
    });
    expect(projected[2]).toMatchObject({
      id: 'u-2',
      role: 'user',
      content: 'Summarize open PRs.',
      routineMeta: meta,
    });
  });
});
