import type {
  ChatMessageDto,
  DestructiveActionPreview,
} from '@bots/protocol';
import { describe, expect, it } from 'vitest';
import {
  applyRunEvent,
  EMPTY_RUN_PROJECTION,
  mergeProjectionToolCalls,
  stopRunningToolCalls,
  toRunEnvelope,
} from '../src/orchestrator/run-state.js';
import type { InferenceStreamEvent } from '../src/orchestrator/types.js';

describe('run-projection-helpers destructivePreview immutable cloning', () => {
  it('propagates and immutably deep-clones destructivePreview across applyRunEvent, toRunEnvelope, stopRunningToolCalls, and mergeProjectionToolCalls', () => {
    const sourcePreview: DestructiveActionPreview = {
      mode: 'permanent',
      targets: [{ path: '/Users/dev/archive', kind: 'dir' }],
      fileCount: 4,
      dirCount: 1,
      symlinkCount: 1,
      totalBytes: 4096,
      samplePaths: ['/Users/dev/archive/a.bin'],
      missingPaths: ['/Users/dev/archive/missing.bin'],
      truncated: false,
    };

    const reqEvent: InferenceStreamEvent = {
      type: 'tool_approval_requested',
      toolCallId: 'tc-del-1',
      approvalId: 'apr-del-1',
      category: 'file_delete',
      machineId: 'm-mac',
      machineLabel: 'MacBook Pro',
      toolName: 'delete_path',
      summary: 'PERMANENT DELETE 4 files, 1 dir, 1 symlink (4.0 KB): archive',
      expiresAt: '2026-12-25T10:05:00.000Z',
      destructivePreview: sourcePreview,
    };

    const envelope = toRunEnvelope(reqEvent, {
      sessionId: 'bot-1',
      runId: 'run-1',
    });
    expect(envelope?.event).toBe('chat.tool.approval.requested');
    const envelopePreview = (
      envelope?.payload as { destructivePreview?: DestructiveActionPreview }
    ).destructivePreview;
    expect(envelopePreview).toEqual(sourcePreview);

    const projected = applyRunEvent(EMPTY_RUN_PROJECTION, reqEvent);
    const projectedPreview = projected.toolCalls[0]?.approval?.destructivePreview;
    expect(projectedPreview).toEqual(sourcePreview);

    // Mutating the source event preview must NOT mutate the projection or envelope
    sourcePreview.targets[0]!.path = '/MUTATED';
    sourcePreview.targets.push({ path: '/EXTRA', kind: 'file' });
    sourcePreview.samplePaths.push('/LEAKED');
    sourcePreview.missingPaths.push('/GHOST');

    expect(projectedPreview?.targets).toEqual([
      { path: '/Users/dev/archive', kind: 'dir' },
    ]);
    expect(projectedPreview?.samplePaths).toEqual(['/Users/dev/archive/a.bin']);
    expect(projectedPreview?.missingPaths).toEqual([
      '/Users/dev/archive/missing.bin',
    ]);
    expect(envelopePreview?.targets).toEqual([
      { path: '/Users/dev/archive', kind: 'dir' },
    ]);

    // stopRunningToolCalls deep-clones destructivePreview
    const stopped = stopRunningToolCalls(
      projected.toolCalls,
      '2026-12-25T10:01:00.000Z',
    );
    const stoppedPreview = stopped[0]?.approval?.destructivePreview;
    expect(stoppedPreview).toEqual(projectedPreview);
    expect(stoppedPreview).not.toBe(projectedPreview);
    expect(stoppedPreview?.targets).not.toBe(projectedPreview?.targets);
    expect(stoppedPreview?.targets[0]).not.toBe(projectedPreview?.targets[0]);
    expect(stoppedPreview?.samplePaths).not.toBe(projectedPreview?.samplePaths);
    expect(stoppedPreview?.missingPaths).not.toBe(projectedPreview?.missingPaths);

    // applyRunEvent(tool_approval_resolved) deep-clones destructivePreview
    const resolved = applyRunEvent(projected, {
      type: 'tool_approval_resolved',
      toolCallId: 'tc-del-1',
      approvalId: 'apr-del-1',
      outcome: 'allow_once',
    });
    const resolvedPreview = resolved.toolCalls[0]?.approval?.destructivePreview;
    expect(resolvedPreview).toEqual(projectedPreview);
    expect(resolvedPreview).not.toBe(projectedPreview);
    expect(resolvedPreview?.samplePaths).not.toBe(projectedPreview?.samplePaths);

    // mergeProjectionToolCalls deep-clones destructivePreview in both empty and by-id merge paths
    const emptyCompleted: ChatMessageDto = {
      id: 'msg-del-empty',
      role: 'assistant',
      content: 'Deleted.',
      createdAt: '2026-12-25T10:02:00.000Z',
    };
    const mergedEmpty = mergeProjectionToolCalls(
      emptyCompleted,
      resolved.toolCalls,
    );
    const mergedEmptyPreview =
      mergedEmpty.toolCalls?.[0]?.approval?.destructivePreview;
    expect(mergedEmptyPreview).toEqual(resolvedPreview);
    expect(mergedEmptyPreview).not.toBe(resolvedPreview);
    expect(mergedEmptyPreview?.targets[0]).not.toBe(resolvedPreview?.targets[0]);

    const bareCompleted: ChatMessageDto = {
      id: 'msg-del-bare',
      role: 'assistant',
      content: 'Deleted.',
      toolCalls: [
        {
          id: 'tc-del-1',
          name: 'delete_path',
          status: 'completed',
          summary: 'delete_path',
        },
      ],
      createdAt: '2026-12-25T10:02:00.000Z',
    };
    const mergedById = mergeProjectionToolCalls(
      bareCompleted,
      resolved.toolCalls,
    );
    const mergedByIdPreview =
      mergedById.toolCalls?.[0]?.approval?.destructivePreview;
    expect(mergedByIdPreview).toEqual(resolvedPreview);
    expect(mergedByIdPreview).not.toBe(resolvedPreview);
    expect(mergedByIdPreview?.samplePaths).not.toBe(
      resolvedPreview?.samplePaths,
    );
  });
});
