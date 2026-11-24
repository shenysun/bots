import path from 'node:path';
import { assertPathLength } from './guards.js';
import { ExecutionTargetError } from './types.js';

export const WORKSPACE_ROOT = '/home/user/workspace';
export const BOTS_WORKSPACE_DIR = `${WORKSPACE_ROOT}/bots`;
export const SHARED_WORKSPACE_DIR = `${WORKSPACE_ROOT}/shared`;

export function assertValidBotIdSegment(botId: string): void {
  if (
    !botId ||
    botId.includes('/') ||
    botId.includes('\\') ||
    botId === '.' ||
    botId === '..' ||
    botId.includes('\0')
  ) {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      `Invalid botId for workspace path: ${botId}`,
    );
  }
}

export function getBotWorkspaceDir(botId: string): string {
  assertValidBotIdSegment(botId);
  return `${BOTS_WORKSPACE_DIR}/${botId}`;
}

export function getSharedWorkspaceDir(): string {
  return SHARED_WORKSPACE_DIR;
}

function isInsideDir(targetPath: string, dirPath: string): boolean {
  return targetPath === dirPath || targetPath.startsWith(`${dirPath}/`);
}

/**
 * Resolves a relative or absolute POSIX path within the user's sandbox workspace.
 * - Relative paths resolve against `/home/user/workspace/bots/<botId>`.
 * - Paths escaping `/home/user/workspace` are rejected with PATH_ESCAPE.
 * - Paths targeting another Bot's private directory `/home/user/workspace/bots/<otherId>`
 *   are rejected with PATH_ESCAPE; cross-Bot collaboration goes through `/home/user/workspace/shared`.
 */
export function resolveWorkspacePath(
  rawPath: string,
  botId: string,
  workspaceRoot: string = WORKSPACE_ROOT,
): string {
  assertPathLength(rawPath);
  if (rawPath.includes('\0')) {
    throw new ExecutionTargetError(
      'VALIDATION_ERROR',
      'Path must not contain null bytes.',
    );
  }

  const botDir = `${workspaceRoot}/bots/${botId}`;
  assertValidBotIdSegment(botId);

  const normalized = rawPath.startsWith('/')
    ? path.posix.resolve(rawPath)
    : path.posix.resolve(botDir, rawPath);

  if (!isInsideDir(normalized, workspaceRoot)) {
    throw new ExecutionTargetError(
      'PATH_ESCAPE',
      `Path "${rawPath}" escapes workspace root "${workspaceRoot}".`,
    );
  }

  const botsPrefix = `${workspaceRoot}/bots/`;
  if (normalized.startsWith(botsPrefix)) {
    const rest = normalized.slice(botsPrefix.length);
    const targetBotId = rest.split('/')[0];
    if (targetBotId && targetBotId !== botId) {
      throw new ExecutionTargetError(
        'PATH_ESCAPE',
        `Path "${rawPath}" cannot access another Bot's private workspace. Use "${workspaceRoot}/shared" for cross-Bot collaboration.`,
      );
    }
  }

  return normalized;
}
