import type { WsEventFrame } from '@bots/protocol';
import type { WsConnectionRegistry } from '../ws/connection.js';

export interface RoutineSummaryCapture {
  resolve(runId: string): string | null;
  detach(): void;
}

export function normalizeRoutineSummary(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const normalized = raw.replace(/\s+/g, ' ').trim();
  return normalized.length > 0 ? normalized : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

function extractMessageContent(
  payload: Record<string, unknown>,
  field: 'message' | 'completedMessage',
): string | null {
  const message = asRecord(payload[field]);
  return typeof message?.['content'] === 'string'
    ? normalizeRoutineSummary(message['content'])
    : null;
}

/**
 * Registers a short-lived user-event tap before `startRoutineTurn` so final
 * assistant text is captured race-free by `runId` without touching
 * `SessionOrchestrator`.
 */
export function createRoutineSummaryCapture(
  registry: WsConnectionRegistry,
  userId: string,
  sessionId: string,
): RoutineSummaryCapture {
  const completedByRunId = new Map<string, string>();
  const lastRelayStepByRunId = new Map<string, string>();
  let unsubscribe: (() => void) | null = registry.subscribeUserEvents(
    (eventUserId: string, frame: WsEventFrame) => {
      if (
        eventUserId !== userId ||
        (frame.event !== 'chat.run.completed' &&
          frame.event !== 'chat.relay.step')
      ) {
        return;
      }
      const payload = asRecord(frame.payload);
      if (
        !payload ||
        payload['sessionId'] !== sessionId ||
        typeof payload['runId'] !== 'string'
      ) {
        return;
      }
      const runId = payload['runId'];
      if (frame.event === 'chat.run.completed') {
        const text = extractMessageContent(payload, 'message');
        if (text !== null) {
          completedByRunId.set(runId, text);
        }
        return;
      }
      const text = extractMessageContent(payload, 'completedMessage');
      if (text !== null) {
        lastRelayStepByRunId.set(runId, text);
      }
    },
  );

  return {
    resolve(runId: string): string | null {
      return (
        completedByRunId.get(runId) ?? lastRelayStepByRunId.get(runId) ?? null
      );
    },
    detach(): void {
      if (unsubscribe) {
        const fn = unsubscribe;
        unsubscribe = null;
        fn();
      }
    },
  };
}
