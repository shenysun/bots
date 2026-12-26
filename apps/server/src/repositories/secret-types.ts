import type {
  BotDto,
  ExecutionSecretDto,
  ExecutionSecretTargetScope,
} from '@bots/protocol';

export class DuplicateSecretNameError extends Error {
  constructor(name: string) {
    super(`Execution secret name already exists: ${name}`);
    this.name = 'DuplicateSecretNameError';
  }
}

export class SecretNotFoundError extends Error {
  readonly missingSecretIds: readonly string[];

  constructor(missingSecretIds: readonly string[]) {
    super(`Execution secret(s) not found: ${missingSecretIds.join(', ')}`);
    this.name = 'SecretNotFoundError';
    this.missingSecretIds = [...missingSecretIds];
  }
}

export interface ExecutionSecretRecord extends ExecutionSecretDto {
  userId: string;
  encryptedValue: string;
}

export interface CreateExecutionSecretInput {
  userId: string;
  name: string;
  description?: string;
  encryptedValue: string;
  targetScope?: ExecutionSecretTargetScope;
}

export interface UpdateExecutionSecretPatch {
  name?: string;
  description?: string;
  encryptedValue?: string;
  targetScope?: ExecutionSecretTargetScope;
}

export interface DeleteExecutionSecretResult {
  deleted: boolean;
  affectedBotIds: string[];
}

export interface SecretStore {
  listSecretsByUserId(userId: string): Promise<ExecutionSecretDto[]>;
  listSecretsByIds(
    userId: string,
    secretIds: readonly string[],
  ): Promise<ExecutionSecretDto[]>;
  listSecretRecordsByIds(
    userId: string,
    secretIds: readonly string[],
  ): Promise<ExecutionSecretRecord[]>;
  findSecretByIdForUser(
    secretId: string,
    userId: string,
  ): Promise<ExecutionSecretDto | null>;
  createSecret(input: CreateExecutionSecretInput): Promise<ExecutionSecretDto>;
  updateSecret(
    secretId: string,
    userId: string,
    patch: UpdateExecutionSecretPatch,
  ): Promise<ExecutionSecretDto | null>;
  deleteSecret(
    secretId: string,
    userId: string,
  ): Promise<DeleteExecutionSecretResult>;
  setBotSecrets(
    botId: string,
    userId: string,
    secretIds: readonly string[],
  ): Promise<BotDto | null>;
  listBotIdsBySecretId(userId: string, secretId: string): Promise<string[]>;
}
