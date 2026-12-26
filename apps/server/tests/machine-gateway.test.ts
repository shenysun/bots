import { describe, expect, it } from 'vitest';
import { parseMachineFrame } from '../src/ws/machine-gateway.js';

describe('machine-gateway parseMachineFrame', () => {
  it('preserves recognized error codes including NETWORK_BLOCKED on machine.call.result', () => {
    const raw = JSON.stringify({
      type: 'machine.call.result',
      callId: 'call-1',
      generation: 1,
      ok: false,
      error: {
        code: 'NETWORK_BLOCKED',
        message: 'Blocked metadata endpoint 169.254.169.254',
      },
    });

    expect(parseMachineFrame(raw)).toEqual({
      type: 'machine.call.result',
      callId: 'call-1',
      generation: 1,
      ok: false,
      error: {
        code: 'NETWORK_BLOCKED',
        message: 'Blocked metadata endpoint 169.254.169.254',
      },
    });
  });

  it('normalizes an unrecognized non-empty string error.code to EXECUTION_ERROR without dropping the frame', () => {
    const raw = Buffer.from(
      JSON.stringify({
        type: 'machine.call.result',
        callId: 'call-future',
        generation: 2,
        ok: false,
        error: {
          code: 'FUTURE_POLICY_ERROR',
          message: 'Blocked by newer desktop client policy',
        },
      }),
      'utf8',
    );

    expect(parseMachineFrame(raw)).toEqual({
      type: 'machine.call.result',
      callId: 'call-future',
      generation: 2,
      ok: false,
      error: {
        code: 'EXECUTION_ERROR',
        message: 'Blocked by newer desktop client policy',
      },
    });
  });

  it('rejects empty, whitespace-only, or malformed non-string error.code payloads', () => {
    for (const invalidCode of ['', '   ', 123, null, undefined, {}, [], true]) {
      const raw = JSON.stringify({
        type: 'machine.call.result',
        callId: 'call-bad',
        generation: 1,
        ok: false,
        error: {
          code: invalidCode,
          message: 'Something failed',
        },
      });
      expect(
        parseMachineFrame(raw),
        `expected invalid error.code ${JSON.stringify(invalidCode)} to be rejected`,
      ).toBeNull();
    }

    // Also still rejects malformed frames even when error.code is an unknown string
    expect(
      parseMachineFrame(
        JSON.stringify({
          type: 'machine.call.result',
          callId: 'call-bad-msg',
          generation: 1,
          ok: false,
          error: {
            code: 'FUTURE_ERROR',
            message: 42,
          },
        }),
      ),
    ).toBeNull();
  });
});
