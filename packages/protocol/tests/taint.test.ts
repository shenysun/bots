import { describe, expect, it } from 'vitest';
import {
  AttentionItemSchema,
  ChatToolApprovalRequestedPayloadSchema,
  MachineApprovalRequestedFrameSchema,
  TaintSourceSchema,
  ToolApprovalMetadataSchema,
  isApprovalSessionExemptible,
  isSessionExemptibleApprovalCategory,
  type ExecutionApprovalCategory,
  type TaintSource,
} from '../src/index.js';

const NOW = '2026-12-26T05:15:00.000Z';

describe('TaintSource protocol contract', () => {
  it('round-trips valid TaintSource values and rejects malformed values', () => {
    const validSources: readonly TaintSource[] = [
      'webhook',
      'browser',
      'web',
      'external_mcp',
    ];
    for (const source of validSources) {
      expect(TaintSourceSchema.parse(source)).toBe(source);
    }

    for (const invalid of ['', 'shell', 'attachment', 'unknown', null, 42, true, {}]) {
      expect(TaintSourceSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('supports optional taintSource on ToolApprovalMetadata, ChatToolApprovalRequestedPayload, and AttentionItem while rejecting malformed values', () => {
    const baseMetadata = {
      approvalId: 'apr-1',
      category: 'shell' as const,
      machineId: 'mach-1',
      machineLabel: 'MacBook Pro',
      toolName: 'shell',
      summary: 'ls -la',
      expiresAt: NOW,
    };
    expect(ToolApprovalMetadataSchema.parse(baseMetadata)).toEqual(baseMetadata);
    expect(
      ToolApprovalMetadataSchema.parse({ ...baseMetadata, taintSource: 'web' }),
    ).toEqual({ ...baseMetadata, taintSource: 'web' });
    expect(
      ToolApprovalMetadataSchema.safeParse({
        ...baseMetadata,
        taintSource: 'invalid_source',
      }).success,
    ).toBe(false);
    expect(
      ToolApprovalMetadataSchema.safeParse({
        ...baseMetadata,
        taintSource: 123,
      }).success,
    ).toBe(false);

    const baseChatEvent = {
      sessionId: 'sess-1',
      runId: 'run-1',
      toolCallId: 'tc-1',
      approvalId: 'apr-1',
      category: 'external_mcp' as const,
      machineId: 'mcp:conn-1',
      machineLabel: 'GitHub',
      toolName: 'create_issue',
      summary: 'create_issue',
      expiresAt: NOW,
    };
    expect(ChatToolApprovalRequestedPayloadSchema.parse(baseChatEvent)).toEqual(
      baseChatEvent,
    );
    expect(
      ChatToolApprovalRequestedPayloadSchema.parse({
        ...baseChatEvent,
        taintSource: 'external_mcp',
      }),
    ).toEqual({ ...baseChatEvent, taintSource: 'external_mcp' });
    expect(
      ChatToolApprovalRequestedPayloadSchema.safeParse({
        ...baseChatEvent,
        taintSource: 'bad',
      }).success,
    ).toBe(false);
    expect(
      ChatToolApprovalRequestedPayloadSchema.safeParse({
        ...baseChatEvent,
        taintSource: false,
      }).success,
    ).toBe(false);

    const baseAttention = {
      kind: 'execution_approval' as const,
      approvalId: 'apr-1',
      sessionId: 'sess-1',
      runId: 'run-1',
      machineId: 'mach-1',
      machineLabel: 'MacBook Pro',
      toolName: 'write_file',
      category: 'file_write' as const,
      summary: 'write_file a.txt',
      expiresAt: NOW,
      createdAt: NOW,
    };
    expect(AttentionItemSchema.parse(baseAttention)).toEqual(baseAttention);
    expect(
      AttentionItemSchema.parse({ ...baseAttention, taintSource: 'webhook' }),
    ).toEqual({ ...baseAttention, taintSource: 'webhook' });
    expect(
      AttentionItemSchema.safeParse({
        ...baseAttention,
        taintSource: 'other',
      }).success,
    ).toBe(false);
    expect(
      AttentionItemSchema.safeParse({
        ...baseAttention,
        taintSource: null,
      }).success,
    ).toBe(false);

    // MachineApprovalRequestedFrameSchema must NOT expose taintSource
    expect('taintSource' in MachineApprovalRequestedFrameSchema.shape).toBe(
      false,
    );
  });

  it('computes isApprovalSessionExemptible from category and optional taintSource while preserving isSessionExemptibleApprovalCategory', () => {
    const exemptible: readonly ExecutionApprovalCategory[] = [
      'file_write',
      'shell',
      'external_mcp',
      'browser_action',
    ];
    const nonExemptible: readonly ExecutionApprovalCategory[] = [
      'human_handoff',
      'routine_write',
      'file_delete',
    ];
    const sources: readonly TaintSource[] = [
      'webhook',
      'browser',
      'web',
      'external_mcp',
    ];

    for (const category of exemptible) {
      expect(isSessionExemptibleApprovalCategory(category)).toBe(true);
      expect(isApprovalSessionExemptible(category)).toBe(true);
      expect(isApprovalSessionExemptible(category, undefined)).toBe(true);
      for (const source of sources) {
        expect(isApprovalSessionExemptible(category, source)).toBe(false);
      }
    }

    for (const category of nonExemptible) {
      expect(isSessionExemptibleApprovalCategory(category)).toBe(false);
      expect(isApprovalSessionExemptible(category)).toBe(false);
      for (const source of sources) {
        expect(isApprovalSessionExemptible(category, source)).toBe(false);
      }
    }
  });
});
