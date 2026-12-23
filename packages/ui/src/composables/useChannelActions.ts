import { ref } from 'vue';
import type {
  BotsClient,
  CreateChannelInput,
  CreateChannelPairingInput,
  TestChannelInput,
  TestChannelResult,
} from '@bots/client-core';
import type { ChannelPairingCodeDto } from '@bots/protocol';

export function useChannelActions(getClient: () => BotsClient) {
  const channelError = ref<string | null>(null);

  async function handleCreateChannel(
    input: CreateChannelInput,
  ): Promise<boolean> {
    channelError.value = null;
    try {
      await getClient().createChannel(input);
      return true;
    } catch (err) {
      channelError.value =
        err instanceof Error ? err.message : '添加渠道失败，请重试';
      return false;
    }
  }

  function handleTestChannel(
    input: TestChannelInput,
  ): Promise<TestChannelResult> {
    return getClient().testChannel(input);
  }

  async function handleToggleChannel(
    channelId: string,
    enabled: boolean,
  ): Promise<void> {
    channelError.value = null;
    try {
      await getClient().updateChannel({ channelId, enabled });
    } catch (err) {
      channelError.value =
        err instanceof Error ? err.message : '更新渠道状态失败，请重试';
    }
  }

  async function handleDeleteChannel(channelId: string): Promise<void> {
    channelError.value = null;
    try {
      await getClient().deleteChannel(channelId);
    } catch (err) {
      channelError.value =
        err instanceof Error ? err.message : '删除渠道失败，请重试';
    }
  }

  async function handleCreatePairingCode(
    input: CreateChannelPairingInput,
  ): Promise<ChannelPairingCodeDto | null> {
    channelError.value = null;
    try {
      return await getClient().createChannelPairingCode(input);
    } catch (err) {
      channelError.value =
        err instanceof Error ? err.message : '生成配对码失败，请重试';
      return null;
    }
  }

  async function handleToggleBindingNotify(
    bindingId: string,
    notifyProactive: boolean,
  ): Promise<void> {
    channelError.value = null;
    try {
      await getClient().updateChannelBinding({ bindingId, notifyProactive });
    } catch (err) {
      channelError.value =
        err instanceof Error ? err.message : '更新绑定通知设置失败，请重试';
    }
  }

  async function handleUnbindChannel(bindingId: string): Promise<void> {
    channelError.value = null;
    try {
      await getClient().deleteChannelBinding(bindingId);
    } catch (err) {
      channelError.value =
        err instanceof Error ? err.message : '解绑会话失败，请重试';
    }
  }

  return {
    channelError,
    handleCreateChannel,
    handleTestChannel,
    handleToggleChannel,
    handleDeleteChannel,
    handleCreatePairingCode,
    handleToggleBindingNotify,
    handleUnbindChannel,
  };
}
