import type { BotDto, ThreadDto, UserDto } from '@bots/protocol';

export interface UserRecord extends UserDto {
  passwordHash: string;
}

export interface AuthSessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
}

export interface CreateUserWithDefaultBotInput {
  email: string;
  passwordHash: string;
  displayName: string;
}

export interface CreateUserWithDefaultBotResult {
  user: UserRecord;
  defaultBot: BotDto;
  initialThread: ThreadDto;
}

export class EmailAlreadyExistsError extends Error {
  constructor(email: string) {
    super(`Email already registered: ${email}`);
    this.name = 'EmailAlreadyExistsError';
  }
}

export class DefaultBotProtectedError extends Error {
  constructor() {
    super('Default main Bot cannot be deleted');
    this.name = 'DefaultBotProtectedError';
  }
}

export interface BotsRepository {
  createUserWithDefaultBotAndThread(
    input: CreateUserWithDefaultBotInput,
  ): Promise<CreateUserWithDefaultBotResult>;

  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserById(userId: string): Promise<UserRecord | null>;

  createSession(input: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<AuthSessionRecord>;

  findActiveSessionByTokenHash(tokenHash: string): Promise<AuthSessionRecord | null>;
  revokeSession(sessionId: string): Promise<void>;

  listBotsByUserId(userId: string): Promise<BotDto[]>;
  findBotByIdForUser(botId: string, userId: string): Promise<BotDto | null>;
  listThreadsByBotId(botId: string, userId: string): Promise<ThreadDto[]>;
  deleteBot(botId: string, userId: string): Promise<boolean>;

  close(): Promise<void>;
}
