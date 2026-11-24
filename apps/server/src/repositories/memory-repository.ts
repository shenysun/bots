import { randomUUID } from 'node:crypto';
import type { BotDto, ThreadDto } from '@bots/protocol';
import {
  DefaultBotProtectedError,
  EmailAlreadyExistsError,
  type AuthSessionRecord,
  type BotsRepository,
  type CreateUserWithDefaultBotInput,
  type CreateUserWithDefaultBotResult,
  type UserRecord,
} from './types.js';

interface StoredBot extends BotDto {
  deletedAt: Date | null;
}

interface StoredThread extends ThreadDto {
  deletedAt: Date | null;
}

export class InMemoryBotsRepository implements BotsRepository {
  private readonly usersById = new Map<string, UserRecord>();
  private readonly userIdByEmail = new Map<string, string>();
  private readonly sessionsById = new Map<string, AuthSessionRecord>();
  private readonly sessionIdByTokenHash = new Map<string, string>();
  private readonly botsById = new Map<string, StoredBot>();
  private readonly threadsById = new Map<string, StoredThread>();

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
      name: 'Prime',
      description:
        'Your personal main Bot. Ask me anything or tell me how to evolve.',
      avatar: 'sparkles',
      systemPrompt:
        'You are Prime, the user’s default personal Bot. Be concise, helpful, and collaborative.',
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
      deletedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.usersById.set(userId, user);
    this.userIdByEmail.set(normalizedEmail, userId);
    this.botsById.set(botId, defaultBot);
    this.threadsById.set(threadId, initialThread);

    const { deletedAt: _bDel, ...botDto } = defaultBot;
    const { deletedAt: _tDel, ...threadDto } = initialThread;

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

  async listThreadsByBotId(botId: string, userId: string): Promise<ThreadDto[]> {
    const result: ThreadDto[] = [];
    for (const thread of this.threadsById.values()) {
      if (
        thread.botId === botId &&
        thread.userId === userId &&
        thread.deletedAt === null
      ) {
        const { deletedAt: _del, ...dto } = thread;
        result.push(dto);
      }
    }
    return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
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

  async close(): Promise<void> {
    // No external resources to close
  }
}
