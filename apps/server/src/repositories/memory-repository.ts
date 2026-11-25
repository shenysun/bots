import { randomUUID } from 'node:crypto';
import type { BotDto, ThreadDto } from '@bots/protocol';
import {
  buildResetBotValues,
  DEFAULT_BOT_CAPABILITIES,
  DEFAULT_PRIME_BOT_CONFIG,
} from './bot-defaults.js';
import {
  InMemoryChatRunStore,
  type ChatRunRecord,
  type ClaimChatRunInput,
  type ClaimChatRunResult,
  type FailStaleChatRunsInput,
  type FinishChatRunInput,
} from './chat-runs-store.js';
import { InMemoryDesktopHostStore } from './memory-desktop-hosts.js';
import { InMemorySandboxStore } from './memory-sandboxes.js';
import { InMemoryTranscriptStore } from './memory-transcript.js';
import {
  DefaultBotProtectedError,
  EmailAlreadyExistsError,
  type AuthSessionRecord,
  type BotsRepository,
  type BotUpdatePatch,
  type CloudSandboxRecord,
  type CloudSandboxStatus,
  type CreateDerivedBotInput,
  type CreateDerivedBotResult,
  type CreateUserWithDefaultBotInput,
  type CreateUserWithDefaultBotResult,
  type DesktopHostRecord,
  type ThreadRecord,
  type TranscriptEntryInsert,
  type UpsertCloudSandboxInput,
  type UpsertDesktopHostInput,
  type UserRecord,
} from './types.js';

interface StoredBot extends BotDto {
  deletedAt: Date | null;
}

interface StoredThread extends ThreadRecord {
  deletedAt: Date | null;
}

export class InMemoryBotsRepository implements BotsRepository {
  private readonly usersById = new Map<string, UserRecord>();
  private readonly userIdByEmail = new Map<string, string>();
  private readonly sessionsById = new Map<string, AuthSessionRecord>();
  private readonly sandboxes = new InMemorySandboxStore();
  private readonly desktopHosts = new InMemoryDesktopHostStore();
  private readonly transcript = new InMemoryTranscriptStore();
  private readonly sessionIdByTokenHash = new Map<string, string>();
  private readonly botsById = new Map<string, StoredBot>();
  private readonly threadsById = new Map<string, StoredThread>();
  private readonly chatRuns: InMemoryChatRunStore;

  constructor() {
    this.chatRuns = new InMemoryChatRunStore(async (threadId, userId) => {
      const thread = this.threadsById.get(threadId);
      return (
        thread !== undefined &&
        thread.userId === userId &&
        thread.deletedAt === null
      );
    });
  }

  async createUserWithDefaultBotAndThread(
    input: CreateUserWithDefaultBotInput,
  ): Promise<CreateUserWithDefaultBotResult> {
    const normalizedEmail = input.email.trim().toLowerCase();
    if (this.userIdByEmail.has(normalizedEmail)) {
      throw new EmailAlreadyExistsError(normalizedEmail);
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const userId = randomUUID();
    const botId = randomUUID();
    const threadId = randomUUID();

    const user: UserRecord = {
      id: userId,
      email: normalizedEmail,
      passwordHash: input.passwordHash,
      displayName: input.displayName,
      createdAt: nowIso,
    };

    const defaultBot: StoredBot = {
      id: botId,
      userId,
      ...DEFAULT_PRIME_BOT_CONFIG,
      isDefault: true,
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const initialThread: StoredThread = {
      id: threadId,
      botId,
      userId,
      title: 'Welcome to Bots',
      sdkSessionId: null,
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.usersById.set(userId, user);
    this.userIdByEmail.set(normalizedEmail, userId);
    this.botsById.set(botId, defaultBot);
    this.threadsById.set(threadId, initialThread);

    const { deletedAt: _bDel, ...botDto } = defaultBot;
    const { deletedAt: _tDel, sdkSessionId: _tSdk, ...threadDto } = initialThread;

    return {
      user: { ...user },
      defaultBot: botDto,
      initialThread: threadDto,
    };
  }

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    const userId = this.userIdByEmail.get(email.trim().toLowerCase());
    if (!userId) return null;
    const user = this.usersById.get(userId);
    return user ? { ...user } : null;
  }

  async findUserById(userId: string): Promise<UserRecord | null> {
    const user = this.usersById.get(userId);
    return user ? { ...user } : null;
  }

  async createSession(input: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<AuthSessionRecord> {
    const session: AuthSessionRecord = {
      id: randomUUID(),
      userId: input.userId,
      tokenHash: input.tokenHash,
      expiresAt: input.expiresAt,
      revokedAt: null,
      createdAt: new Date(),
    };
    this.sessionsById.set(session.id, session);
    this.sessionIdByTokenHash.set(session.tokenHash, session.id);
    return { ...session };
  }

  async findActiveSessionByTokenHash(
    tokenHash: string,
  ): Promise<AuthSessionRecord | null> {
    const sessionId = this.sessionIdByTokenHash.get(tokenHash);
    if (!sessionId) return null;
    const session = this.sessionsById.get(sessionId);
    if (!session) return null;
    if (session.revokedAt !== null) return null;
    if (session.expiresAt.getTime() <= Date.now()) return null;
    return { ...session };
  }

  async revokeSession(sessionId: string): Promise<void> {
    const session = this.sessionsById.get(sessionId);
    if (!session) return;
    this.sessionsById.set(sessionId, {
      ...session,
      revokedAt: new Date(),
    });
  }

  async listBotsByUserId(userId: string): Promise<BotDto[]> {
    const result: BotDto[] = [];
    for (const bot of this.botsById.values()) {
      if (bot.userId === userId && bot.deletedAt === null) {
        const { deletedAt: _del, ...dto } = bot;
        result.push(dto);
      }
    }
    return result.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.createdAt.localeCompare(b.createdAt);
    });
  }

  async findBotByIdForUser(
    botId: string,
    userId: string,
  ): Promise<BotDto | null> {
    const bot = this.botsById.get(botId);
    if (!bot || bot.userId !== userId || bot.deletedAt !== null) {
      return null;
    }
    const { deletedAt: _del, ...dto } = bot;
    return dto;
  }

  async createDerivedBotWithInitialThread(
    input: CreateDerivedBotInput,
  ): Promise<CreateDerivedBotResult> {
    const nowIso = new Date().toISOString();
    const botId = randomUUID();
    const threadId = randomUUID();

    const storedBot: StoredBot = {
      id: botId,
      userId: input.userId,
      name: input.name,
      description: input.description ?? '',
      avatar: input.avatar ?? 'bot',
      systemPrompt: input.systemPrompt,
      memoryNotes: input.memoryNotes ?? DEFAULT_BOT_CAPABILITIES.memoryNotes,
      executionEnabled:
        input.executionEnabled ?? DEFAULT_BOT_CAPABILITIES.executionEnabled,
      webSearchEnabled:
        input.webSearchEnabled ?? DEFAULT_BOT_CAPABILITIES.webSearchEnabled,
      targetPreference:
        input.targetPreference ?? DEFAULT_BOT_CAPABILITIES.targetPreference,
      isDefault: false,
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const initialThread: StoredThread = {
      id: threadId,
      botId,
      userId: input.userId,
      title: input.initialThreadTitle ?? 'New Thread',
      sdkSessionId: null,
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.botsById.set(botId, storedBot);
    this.threadsById.set(threadId, initialThread);

    const { deletedAt: _bDel, ...botDto } = storedBot;
    const { deletedAt: _tDel, sdkSessionId: _tSdk, ...threadDto } = initialThread;
    return { bot: botDto, initialThread: threadDto };
  }

  async updateBot(
    botId: string,
    userId: string,
    patch: BotUpdatePatch,
  ): Promise<BotDto | null> {
    const existing = this.botsById.get(botId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return null;
    }
    const updated: StoredBot = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined
        ? { description: patch.description }
        : {}),
      ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
      ...(patch.systemPrompt !== undefined
        ? { systemPrompt: patch.systemPrompt }
        : {}),
      ...(patch.memoryNotes !== undefined
        ? { memoryNotes: patch.memoryNotes }
        : {}),
      ...(patch.executionEnabled !== undefined
        ? { executionEnabled: patch.executionEnabled }
        : {}),
      ...(patch.webSearchEnabled !== undefined
        ? { webSearchEnabled: patch.webSearchEnabled }
        : {}),
      ...(patch.targetPreference !== undefined
        ? { targetPreference: patch.targetPreference }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    this.botsById.set(botId, updated);
    const { deletedAt: _del, ...dto } = updated;
    return dto;
  }

  async resetBotToDefaults(
    botId: string,
    userId: string,
  ): Promise<BotDto | null> {
    const existing = this.botsById.get(botId);
    if (!existing || existing.userId !== userId || existing.deletedAt !== null) {
      return null;
    }
    const defaults = buildResetBotValues(existing.isDefault);
    const updated: StoredBot = {
      ...existing,
      ...defaults,
      updatedAt: new Date().toISOString(),
    };
    this.botsById.set(botId, updated);
    const { deletedAt: _del, ...dto } = updated;
    return dto;
  }

  async listThreadsByBotId(botId: string, userId: string): Promise<ThreadDto[]> {
    const result: ThreadDto[] = [];
    for (const thread of this.threadsById.values()) {
      if (
        thread.botId === botId &&
        thread.userId === userId &&
        thread.deletedAt === null
      ) {
        const { deletedAt: _del, sdkSessionId: _sdk, ...dto } = thread;
        result.push(dto);
      }
    }
    return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async createThread(input: {
    botId: string;
    userId: string;
    title?: string;
  }): Promise<ThreadRecord | null> {
    const bot = await this.findBotByIdForUser(input.botId, input.userId);
    if (!bot) {
      return null;
    }
    const nowIso = new Date().toISOString();
    const thread: StoredThread = {
      id: randomUUID(),
      botId: input.botId,
      userId: input.userId,
      title: input.title ?? 'New Thread',
      sdkSessionId: null,
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.threadsById.set(thread.id, thread);
    const { deletedAt: _del, ...record } = thread;
    return record;
  }

  async findThreadByIdForUser(
    threadId: string,
    userId: string,
  ): Promise<ThreadRecord | null> {
    const thread = this.threadsById.get(threadId);
    if (!thread || thread.userId !== userId || thread.deletedAt !== null) {
      return null;
    }
    const { deletedAt: _del, ...record } = thread;
    return record;
  }

  async updateThreadSdkSessionId(
    threadId: string,
    userId: string,
    sdkSessionId: string,
  ): Promise<ThreadRecord | null> {
    const thread = this.threadsById.get(threadId);
    if (!thread || thread.userId !== userId || thread.deletedAt !== null) {
      return null;
    }
    const updated: StoredThread = {
      ...thread,
      sdkSessionId,
      updatedAt: new Date().toISOString(),
    };
    this.threadsById.set(threadId, updated);
    const { deletedAt: _del, ...record } = updated;
    return record;
  }

  async updateThreadTitle(
    threadId: string,
    userId: string,
    title: string,
  ): Promise<ThreadRecord | null> {
    const thread = this.threadsById.get(threadId);
    if (!thread || thread.userId !== userId || thread.deletedAt !== null) {
      return null;
    }
    const updated: StoredThread = {
      ...thread,
      title,
      updatedAt: new Date().toISOString(),
    };
    this.threadsById.set(threadId, updated);
    const { deletedAt: _del, ...record } = updated;
    return record;
  }

  async softDeleteThread(
    threadId: string,
    userId: string,
  ): Promise<{ botId: string; threadId: string } | null> {
    const thread = this.threadsById.get(threadId);
    if (!thread || thread.userId !== userId || thread.deletedAt !== null) {
      return null;
    }
    this.threadsById.set(threadId, {
      ...thread,
      deletedAt: new Date(),
      updatedAt: new Date().toISOString(),
    });
    return { botId: thread.botId, threadId: thread.id };
  }

  async deleteBot(botId: string, userId: string): Promise<boolean> {
    const bot = this.botsById.get(botId);
    if (!bot || bot.userId !== userId || bot.deletedAt !== null) {
      return false;
    }
    if (bot.isDefault) {
      throw new DefaultBotProtectedError();
    }
    this.botsById.set(botId, {
      ...bot,
      deletedAt: new Date(),
      updatedAt: new Date().toISOString(),
    });
    return true;
  }

  async appendTranscriptEntries(input: {
    projectKey: string;
    sessionId: string;
    subpath: string;
    entries: TranscriptEntryInsert[];
  }): Promise<void> {
    this.transcript.appendEntries(input);
  }

  async loadTranscriptEntries(input: {
    sessionId: string;
    subpath: string;
  }): Promise<string[] | null> {
    return this.transcript.loadEntries(input);
  }

  async listTranscriptSubkeys(sessionId: string): Promise<string[]> {
    return this.transcript.listSubkeys(sessionId);
  }

  async listTranscriptSessions(
    projectKey: string,
  ): Promise<Array<{ sessionId: string; mtime: number }>> {
    return this.transcript.listSessions(projectKey);
  }

  async deleteTranscriptEntries(input: {
    sessionId: string;
    subpath: string;
  }): Promise<void> {
    this.transcript.deleteEntries(input);
  }

  async findCloudSandboxByUserId(
    userId: string,
  ): Promise<CloudSandboxRecord | null> {
    return this.sandboxes.findByUserId(userId);
  }

  async upsertCloudSandbox(
    input: UpsertCloudSandboxInput,
  ): Promise<CloudSandboxRecord> {
    return this.sandboxes.upsert(input);
  }

  async updateCloudSandboxStatus(
    userId: string,
    status: CloudSandboxStatus,
  ): Promise<CloudSandboxRecord | null> {
    return this.sandboxes.updateStatus(userId, status);
  }

  async touchCloudSandboxActivity(userId: string): Promise<void> {
    this.sandboxes.touchActivity(userId);
  }

  async deleteCloudSandboxByUserId(userId: string): Promise<void> {
    this.sandboxes.deleteByUserId(userId);
  }

  async listDesktopHostsByUserId(userId: string): Promise<DesktopHostRecord[]> {
    return this.desktopHosts.listByUserId(userId);
  }

  async findDesktopHost(
    userId: string,
    machineId: string,
  ): Promise<DesktopHostRecord | null> {
    return this.desktopHosts.find(userId, machineId);
  }

  async upsertDesktopHost(
    input: UpsertDesktopHostInput,
  ): Promise<DesktopHostRecord> {
    return this.desktopHosts.upsert(input);
  }

  async updateDesktopHostRemoteUse(
    userId: string,
    machineId: string,
    enabled: boolean,
  ): Promise<DesktopHostRecord | null> {
    return this.desktopHosts.updateRemoteUse(userId, machineId, enabled);
  }

  async touchDesktopHostLastSeen(
    userId: string,
    machineId: string,
    seenAt?: Date,
  ): Promise<void> {
    this.desktopHosts.touchLastSeen(userId, machineId, seenAt);
  }

  async deleteDesktopHost(userId: string, machineId: string): Promise<boolean> {
    return this.desktopHosts.delete(userId, machineId);
  }

  async close(): Promise<void> {
    // No external resources to close
  }

  claimChatRun(input: ClaimChatRunInput): Promise<ClaimChatRunResult> {
    return this.chatRuns.claimChatRun(input);
  }

  findChatRunById(runId: string): Promise<ChatRunRecord | null> {
    return this.chatRuns.findChatRunById(runId);
  }

  findRunningChatRunByThreadId(
    threadId: string,
  ): Promise<ChatRunRecord | null> {
    return this.chatRuns.findRunningChatRunByThreadId(threadId);
  }

  finishChatRun(runId: string, input: FinishChatRunInput): Promise<void> {
    return this.chatRuns.finishChatRun(runId, input);
  }

  touchChatRunHeartbeats(
    runIds: readonly string[],
    heartbeatAt: Date,
  ): Promise<void> {
    return this.chatRuns.touchChatRunHeartbeats(runIds, heartbeatAt);
  }

  failStaleChatRuns(input: FailStaleChatRunsInput): Promise<ChatRunRecord[]> {
    return this.chatRuns.failStaleChatRuns(input);
  }
}
