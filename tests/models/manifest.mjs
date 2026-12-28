export const TLC_TOOL = {
  version: '1.8.0',
  url: 'https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar',
  // Immutable self-hosted mirror so upstream tag re-uploads cannot break CI.
  fallbackUrl: 'https://github.com/shenysun/bots/releases/download/tools-tlc-v1.8.0/tla2tools.jar',
  sha256: '660e7b331afbf57249801377f8352d12d953c838bf94e1dedd6b4c42bc6766c8',
  jarRelPath: 'tests/models/.tools/tla2tools.jar',
};

export const GAP_LEDGER_REL_PATH = 'tests/models/GAP_LEDGER.md';

export const MODELS = [
  {
    id: 'execution-approval',
    name: 'Execution Approval Lifecycle',
    tlaFile: 'tests/models/specs/ExecutionApproval.tla',
    positiveConfig: {
      name: 'ExecutionApproval_positive',
      cfgFile: 'tests/models/specs/ExecutionApproval.cfg',
    },
    negativeConfigs: [
      {
        name: 'ExecutionApproval_negative',
        cfgFile: 'tests/models/specs/ExecutionApproval_negative.cfg',
        expectedInvariant: 'NoSideEffectWithoutApproval',
      },
      {
        name: 'ExecutionApproval_exemption_ttl_negative',
        cfgFile: 'tests/models/specs/ExecutionApproval_exemption_ttl_negative.cfg',
        expectedInvariant: 'NoExecutionUnderExpiredExemption',
      },
      {
        name: 'ExecutionApproval_taint_negative',
        cfgFile: 'tests/models/specs/ExecutionApproval_taint_negative.cfg',
        expectedInvariant: 'NoExemptionBypassWhileTainted',
      },
    ],
    anchors: [
      {
        file: 'apps/server/src/execution/approval-coordinator.ts',
        description: 'Pre-request abort guard in requestApproval',
        pattern: "if (input.signal?.aborted) {\n      throw new ExecutionTargetError('EXECUTION_ERROR', 'Execution aborted');",
      },
      {
        file: 'apps/server/src/execution/approval-coordinator.ts',
        description: 'Session exemption scope key tuple in exemptionKey',
        pattern:
          'function exemptionKey(s: ExemptionScope): string {\n  return JSON.stringify([s.userId, s.sessionId, s.machineId, s.category]);\n}',
      },
      {
        file: 'apps/server/src/execution/approval-coordinator.ts',
        description: 'Idle TTL eviction guard in hasSessionExemption',
        pattern:
          'if (this.now() - record.lastUsedAt >= this.exemptionIdleTtlMs) {\n      this.exemptions.delete(key);\n      return false;\n    }',
      },
      {
        file: 'apps/server/src/execution/approval-coordinator.ts',
        description: 'Tainted turn bypasses session exemption in requestApproval',
        pattern:
          'if (input.taintSource) {\n      return this.awaitInteractiveApproval(input, category, input.taintSource);\n    }',
      },
      {
        file: 'apps/server/src/execution/approval-coordinator.ts',
        description: 'Session exemption check and TTL refresh in requestApproval',
        pattern:
          'if (\n      this.hasSessionExemption(\n        input.userId,\n        input.sessionId,\n        input.machineId,\n        category,\n      )\n    ) {\n      this.recordExemption({\n        userId: input.userId,\n        sessionId: input.sessionId,\n        machineId: input.machineId,\n        category,\n      });\n      return;\n    }',
      },
      {
        file: 'apps/server/src/execution/approval-coordinator.ts',
        description: 'Pending lookup & late-resolve guard in resolveApproval',
        pattern: 'const entry = this.pending.get(input.approvalId);\n    if (!entry) {',
      },
      {
        file: 'apps/server/src/execution/approval-coordinator.ts',
        description: 'Non-exemptible category rejection in resolveApproval',
        pattern:
          "if (\n      !isSessionExemptibleApprovalCategory(entry.category) &&\n      input.decision === 'allow_for_session'\n    ) {\n      return { resolved: false, approvalId: input.approvalId };\n    }",
      },
      {
        file: 'apps/server/src/execution/approval-coordinator.ts',
        description: 'Tainted pending approval rejects allow_for_session in resolveApproval',
        pattern:
          "if (entry.taintSource && input.decision === 'allow_for_session') {\n      return { resolved: false, approvalId: input.approvalId };\n    }",
      },
      {
        file: 'apps/server/src/execution/approval-coordinator.ts',
        description: 'Explicit deny clears session exemption in resolveApproval',
        pattern:
          "} else if (input.decision === 'deny') {\n      this.exemptions.delete(\n        exemptionKey({\n          userId: entry.userId,\n          sessionId: entry.sessionId,\n          machineId: entry.machineId,\n          category: entry.category,\n        }),\n      );\n    }",
      },
      {
        file: 'apps/server/src/execution/approval-coordinator.ts',
        description: 'Conditional exemption clearing in invalidateMachine',
        pattern:
          'if (options?.clearExemptions !== false) {\n      this.clearExemptions(userId, { machineId });\n    }',
      },
      {
        file: 'apps/server/src/execution/approval-coordinator.ts',
        description: 'Single-settlement atomic removal in settlePending',
        pattern: 'const entry = this.pending.get(approvalId);\n    if (!entry) return;\n    this.pending.delete(approvalId);',
      },
      {
        file: 'apps/server/src/execution/approval-coordinator.ts',
        description: 'Timeout settlement in awaitInteractiveApproval',
        pattern: "this.settlePending(\n            approvalId,\n            'timed_out',",
      },
      {
        file: 'apps/server/src/execution/approval-coordinator.ts',
        description: 'Abort cancellation settlement in awaitInteractiveApproval',
        pattern: "const onAbort = () =>\n        this.settlePending(\n          approvalId,\n          'cancelled',",
      },
      {
        file: 'apps/server/src/execution/desktop-target-adapter.ts',
        description: 'Approval gate precedes coordinator.call side effect',
        pattern:
          'await options.approvalGate?.({\n    tool,\n    args,\n    signal: combinedSignal,\n    ...(opts?.destructivePreview\n      ? { destructivePreview: opts.destructivePreview }\n      : {}),\n  });\n  const rawResult = await options.coordinator.call({',
      },
      {
        file: 'packages/protocol/src/domain.ts',
        description: 'Non-exemptible category policy in isSessionExemptibleApprovalCategory',
        pattern:
          "export function isSessionExemptibleApprovalCategory(\n  category: ExecutionApprovalCategory,\n): boolean {\n  return (\n    category !== 'human_handoff' &&\n    category !== 'routine_write' &&\n    category !== 'file_delete' &&\n    category !== 'run_budget'\n  );\n}",
      },
    ],
  },
  {
    id: 'machine-bridge',
    name: 'Machine Bridge Connection Generation Fencing & Tombstone Replay',
    tlaFile: 'tests/models/specs/MachineBridge.tla',
    positiveConfig: {
      name: 'MachineBridge_positive',
      cfgFile: 'tests/models/specs/MachineBridge.cfg',
    },
    negativeConfigs: [
      {
        name: 'MachineBridge_stale_result_negative',
        cfgFile: 'tests/models/specs/MachineBridge_stale_result_negative.cfg',
        expectedInvariant: 'NoStaleGenerationSettlement',
      },
      {
        name: 'MachineBridge_tombstone_negative',
        cfgFile: 'tests/models/specs/MachineBridge_tombstone_negative.cfg',
        expectedInvariant: 'AtMostOnceSideEffect',
      },
      {
        name: 'MachineBridge_revoke_race_negative',
        cfgFile: 'tests/models/specs/MachineBridge_revoke_race_negative.cfg',
        expectedInvariant: 'NoRevokedHostResurrection',
      },
    ],
    anchors: [
      {
        file: 'apps/server/src/ws/machine-registry.ts',
        description: 'Monotonic Connection Generation increment on register',
        pattern: 'const generation = ++this.nextGeneration;',
      },
      {
        file: 'apps/server/src/ws/machine-registry.ts',
        description: 'Releasing fence in unregisterIfMatch',
        pattern:
          'const key = keyOf(userId, machineId);\n    if (this.releasingByKey.has(key)) {\n      return false;\n    }\n    const current = this.connectionsByKey.get(key);',
      },
      {
        file: 'apps/server/src/ws/machine-registry.ts',
        description: 'Generation-fenced unregisterIfMatch guard',
        pattern: 'if (current.socket !== socket || current.generation !== generation) {\n      return false;\n    }',
      },
      {
        file: 'apps/server/src/ws/machine-registry.ts',
        description: 'Monotonic revokeEpoch increment in revokeMachine',
        pattern:
          'this.revokeEpochByKey.set(key, (this.revokeEpochByKey.get(key) ?? 0) + 1);',
      },
      {
        file: 'apps/server/src/ws/machine-registry.ts',
        description: 'Reference-matched two-phase release cleanup in revokeMachine',
        pattern:
          'if (this.connectionsByKey.get(key) === current) {\n        this.connectionsByKey.delete(key);\n      }\n      if (this.releasingByKey.get(key) === releasePromise) {\n        this.releasingByKey.delete(key);\n      }',
      },
      {
        file: 'apps/server/src/ws/machine-registry.ts',
        description: 'Releasing check hides revoking host in getConnection',
        pattern:
          'if (this.releasingByKey.has(key)) {\n      return null;\n    }\n    return this.connectionsByKey.get(key) ?? null;',
      },
      {
        file: 'apps/server/src/ws/machine-gateway.ts',
        description: 'Post-upsert isReleasing and revokeEpoch fence in handleHello',
        pattern:
          'state.deps.machineRegistry.isReleasing(\n      state.conn.userId,\n      frame.machineId,\n    ) ||\n    state.deps.machineRegistry.getRevokeEpoch(\n      state.conn.userId,\n      frame.machineId,\n    ) !== revokeEpochBefore',
      },
      {
        file: 'apps/server/src/ws/machine-gateway.ts',
        description: 'Abort superseded generation calls on reconnect',
        pattern: 'generation: superseded.generation,',
      },
      {
        file: 'apps/server/src/ws/machine-call-coordinator.ts',
        description: 'Generation-fenced result settlement in handleCallResult',
        pattern: 'pending.generation !== connection.generation ||\n      frame.generation !== connection.generation',
      },
      {
        file: 'packages/client-core/src/machine-call-dispatcher.ts',
        description: 'Inbound call generation fence on Desktop Host',
        pattern: 'if (frame.generation !== this.currentGeneration) {\n      return;\n    }',
      },
      {
        file: 'packages/client-core/src/machine-call-dispatcher.ts',
        description: 'Tombstone idempotent replay in handleCall',
        pattern: 'const existingTombstone = this.tombstones.get(frame.callId);\n    if (existingTombstone) {',
      },
      {
        file: 'packages/client-core/src/machine-call-dispatcher.ts',
        description: 'In-flight callId deduplication in handleCall',
        pattern: 'if (this.inFlight.has(frame.callId)) {\n      return;\n    }',
      },
    ],
  },
  {
    id: 'thread-run-lease',
    name: 'Thread Run-Lease Heartbeat/Expiry & Reconnect Snapshot Resync',
    tlaFile: 'tests/models/specs/ThreadRunLease.tla',
    positiveConfig: {
      name: 'ThreadRunLease_positive',
      cfgFile: 'tests/models/specs/ThreadRunLease.cfg',
    },
    negativeConfigs: [
      {
        name: 'ThreadRunLease_stale_resume_negative',
        cfgFile: 'tests/models/specs/ThreadRunLease_stale_resume_negative.cfg',
        expectedInvariant: 'NoResurrectStoppedRun',
      },
      {
        name: 'ThreadRunLease_stale_error_negative',
        cfgFile: 'tests/models/specs/ThreadRunLease_stale_error_negative.cfg',
        expectedInvariant: 'NoStaleErrorDuringActiveRun',
      },
    ],
    anchors: [
      {
        file: 'apps/server/src/repositories/chat-runs-store.ts',
        description: 'Single active run lock in claimChatRun',
        pattern: "const running = await findRunningChatRun(tx, input.sessionId);\n        if (running) {\n          return { outcome: 'busy', run: running };\n        }",
      },
      {
        file: 'apps/server/src/repositories/chat-runs-store.ts',
        description: 'Terminal-only update guard in finishChatRun',
        pattern: 'const live = and(\n      eq(botsChatRuns.id, runId),\n      eq(botsChatRuns.status, RUNNING),\n    );',
      },
      {
        file: 'apps/server/src/orchestrator/zombie-sweeper.ts',
        description: 'Heartbeat refresh precedes stale run sweep',
        pattern: 'await this.options.repository.touchChatRunHeartbeats(\n        this.host.activeRunIds(),\n        new Date(now),\n      );\n      const failed = await this.options.repository.failStaleChatRuns({',
      },
      {
        file: 'apps/server/src/orchestrator/run-buffer.ts',
        description: 'planRunReplay returns resume only while status is running',
        pattern: "return latest.status === 'running'\n    ? { kind: 'resume', runId: latest.runId }\n    : { kind: 'snapshot', runId: latest.runId, status: latest.status };",
      },
      {
        file: 'packages/client-core/src/session-sync.ts',
        description: 'In-flight subscribe token fence in SessionResynchronizer.retire',
        pattern: 'const mine = this.inFlight.get(sessionId)?.token === token;\n    if (mine) {\n      this.inFlight.delete(sessionId);\n    }',
      },
      {
        file: 'packages/client-core/src/session-sync.ts',
        description: 'Clear stale error badge on adopt',
        pattern: 'chatErrorBySessionId: { ...state.chatErrorBySessionId, [sessionId]: null },',
      },
      {
        file: 'packages/client-core/src/session-sync.ts',
        description: 'Snapshot realign clears activeRunBySessionId without resurrecting',
        pattern: 'activeRunBySessionId: omitKeys(activeRunBySessionId, [sessionId]),',
      },
    ],
  },
];
