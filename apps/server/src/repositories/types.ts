import type {
  BotDto,
  DesktopHostDto,
  DesktopPlatform,
  ThreadDto,
  UserDto,
} from '@bots/protocol';
import type {
  BotUpdatePatch,
  CreateDerivedBotInput,
  CreateDerivedBotResult,
} from './bot-defaults.js';
import type { ChatRunStore } from './chat-runs-store.js';

export type {
  BotUpdatePatch,
  CreateDerivedBotInput,
  CreateDerivedBotResult,
};

export interface UserRecord extends UserDto {
  passwordHash: string;
}

export interface ThreadRecord extends ThreadDto {
  sdkSessionId: string | null;
}

export interface TranscriptEntryInsert {
  entryType: string;
  entryKey: string | null;
  entryJson: string;
}

export interface AuthSessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
}

export type CloudSandboxStatus =
  | 'ready'
  | 'sleeping'
  | 'recreating'
  | 'unavailable';

export interface CloudSandboxRecord {
  userId: string;
  sandboxId: string;
  workspaceRoot: string;
  status: CloudSandboxStatus;
  lastActiveAt: Date;
  statusUpdatedAt: Date;
  createdAt: Date;
}

export interface UpsertCloudSandboxInput {
  userId: string;
  sandboxId: string;
  workspaceRoot: string;
  status: CloudSandboxStatus;
}

export type DesktopHostRecord = Omit<DesktopHostDto, 'online'> & {
  userId: string;
};

export interface UpsertDesktopHostInput {
  userId: string;
  machineId: string;
  label: string;
  platform: DesktopPlatform;
  arch: string;
  appVersion: string;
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

export interface BotsRepository extends ChatRunStore {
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
  createDerivedBotWithInitialThread(
    input: CreateDerivedBotInput,
  ): Promise<CreateDerivedBotResult>;
  updateBot(
    botId: string,
    userId: string,
    patch: BotUpdatePatch,
  ): Promise<BotDto | null>;
  resetBotToDefaults(botId: string, userId: string): Promise<BotDto | null>;
  listThreadsByBotId(botId: string, userId: string): Promise<ThreadDto[]>;
  createThread(input: {
    botId: string;
    userId: string;
    title?: string;
  }): Promise<ThreadRecord | null>;
  findThreadByIdForUser(
    threadId: string,
    userId: string,
  ): Promise<ThreadRecord | null>;
  updateThreadSdkSessionId(
    threadId: string,
    userId: string,
    sdkSessionId: string,
  ): Promise<ThreadRecord | null>;
  updateThreadTitle(
    threadId: string,
    userId: string,
    title: string,
  ): Promise<ThreadRecord | null>;
  softDeleteThread(
    threadId: string,
    userId: string,
  ): Promise<{ botId: string; threadId: string } | null>;
  deleteBot(botId: string, userId: string): Promise<boolean>;

  appendTranscriptEntries(input: {
    projectKey: string;
    sessionId: string;
    subpath: string;
    entries: TranscriptEntryInsert[];
  }): Promise<void>;
  loadTranscriptEntries(input: {
    sessionId: string;
    subpath: string;
  }): Promise<string[] | null>;
  listTranscriptSubkeys(sessionId: string): Promise<string[]>;
  listTranscriptSessions(
    projectKey: string,
  ): Promise<Array<{ sessionId: string; mtime: number }>>;
  deleteTranscriptEntries(input: {
    sessionId: string;
    subpath: string;
  }): Promise<void>;

  findCloudSandboxByUserId(userId: string): Promise<CloudSandboxRecord | null>;
  upsertCloudSandbox(
    input: UpsertCloudSandboxInput,
  ): Promise<CloudSandboxRecord>;
  updateCloudSandboxStatus(
    userId: string,
    status: CloudSandboxStatus,
  ): Promise<CloudSandboxRecord | null>;
  touchCloudSandboxActivity(userId: string): Promise<void>;
  deleteCloudSandboxByUserId(userId: string): Promise<void>;

  listDesktopHostsByUserId(userId: string): Promise<DesktopHostRecord[]>;
  findDesktopHost(
    userId: string,
    machineId: string,
  ): Promise<DesktopHostRecord | null>;
  upsertDesktopHost(input: UpsertDesktopHostInput): Promise<DesktopHostRecord>;
  updateDesktopHostRemoteUse(
    userId: string,
    machineId: string,
    enabled: boolean,
  ): Promise<DesktopHostRecord | null>;
  touchDesktopHostLastSeen(
    userId: string,
    machineId: string,
    seenAt?: Date,
  ): Promise<void>;
  deleteDesktopHost(userId: string, machineId: string): Promise<boolean>;

  close(): Promise<void>;
}
