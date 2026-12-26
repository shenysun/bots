import { computed, ref } from 'vue';
import type {
  BotsClient,
  CreateSecretInput,
  UpdateSecretInput,
} from '@bots/client-core';

export interface SecretsUiControl {
  readonly error: string | null;
  readonly busyBotIds: Readonly<Record<string, boolean>>;
  readonly deletingIds: Readonly<Record<string, boolean>>;
  readonly refreshSecrets?: () => Promise<void>;
  readonly createSecret: (input: CreateSecretInput) => Promise<boolean>;
  readonly updateSecret: (input: UpdateSecretInput) => Promise<boolean>;
  readonly deleteSecret: (secretId: string) => Promise<boolean>;
  readonly setBotSecrets: (botId: string, secretIds: string[]) => Promise<boolean>;
}

export type SecretsClientLike = Pick<
  BotsClient,
  'listSecrets' | 'createSecret' | 'updateSecret' | 'deleteSecret' | 'setBotSecrets'
>;

export function useSecretActions(getClient: () => SecretsClientLike) {
  const secretError = ref<string | null>(null);
  const busySecretBotIds = ref<Readonly<Record<string, boolean>>>({});
  const deletingSecretIds = ref<Readonly<Record<string, boolean>>>({});

  async function handleRefreshSecrets(): Promise<void> {
    secretError.value = null;
    try {
      await getClient().listSecrets();
    } catch (err) {
      secretError.value =
        err instanceof Error ? err.message : '加载执行密钥失败，请稍后重试';
    }
  }

  async function handleCreateSecret(input: CreateSecretInput): Promise<boolean> {
    secretError.value = null;
    try {
      await getClient().createSecret(input);
      return true;
    } catch (err) {
      secretError.value =
        err instanceof Error ? err.message : '创建执行密钥失败，请重试';
      return false;
    }
  }

  async function handleUpdateSecret(input: UpdateSecretInput): Promise<boolean> {
    secretError.value = null;
    try {
      await getClient().updateSecret(input);
      return true;
    } catch (err) {
      secretError.value =
        err instanceof Error ? err.message : '更新执行密钥失败，请重试';
      return false;
    }
  }

  async function handleDeleteSecret(secretId: string): Promise<boolean> {
    if (deletingSecretIds.value[secretId]) {
      return false;
    }
    secretError.value = null;
    deletingSecretIds.value = {
      ...deletingSecretIds.value,
      [secretId]: true,
    };
    try {
      await getClient().deleteSecret(secretId);
      return true;
    } catch (err) {
      secretError.value =
        err instanceof Error ? err.message : '删除执行密钥失败，请重试';
      return false;
    } finally {
      const { [secretId]: _removed, ...rest } = deletingSecretIds.value;
      deletingSecretIds.value = rest;
    }
  }

  async function handleSetBotSecrets(
    botId: string,
    secretIds: string[],
  ): Promise<boolean> {
    if (busySecretBotIds.value[botId]) {
      return false;
    }
    secretError.value = null;
    busySecretBotIds.value = {
      ...busySecretBotIds.value,
      [botId]: true,
    };
    try {
      await getClient().setBotSecrets(botId, secretIds);
      return true;
    } catch (err) {
      secretError.value =
        err instanceof Error ? err.message : '更新 Bot 密钥挂载失败，请重试';
      return false;
    } finally {
      const { [botId]: _removed, ...rest } = busySecretBotIds.value;
      busySecretBotIds.value = rest;
    }
  }

  const secretsUi = computed<SecretsUiControl>(() => ({
    error: secretError.value,
    busyBotIds: busySecretBotIds.value,
    deletingIds: deletingSecretIds.value,
    refreshSecrets: handleRefreshSecrets,
    createSecret: handleCreateSecret,
    updateSecret: handleUpdateSecret,
    deleteSecret: handleDeleteSecret,
    setBotSecrets: handleSetBotSecrets,
  }));

  return {
    secretsUi,
    secretError,
    busySecretBotIds,
    deletingSecretIds,
    handleRefreshSecrets,
    handleCreateSecret,
    handleUpdateSecret,
    handleDeleteSecret,
    handleSetBotSecrets,
  };
}
