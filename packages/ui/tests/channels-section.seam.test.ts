import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type {
  DesktopHostDto,
  BotDto,
  ChannelBindingDto,
  ChannelPairingCodeDto,
  ExternalChannelDto,
  GroupDto,
  UserDto,
} from '@bots/protocol';
import AccountSettingsDrawer from '../src/components/AccountSettingsDrawer.vue';
import ChannelsSection from '../src/components/ChannelsSection.vue';

const NOW = '2026-12-23T10:00:00.000Z';

const USER: UserDto = {
  id: 'u1',
  email: 'user@example.com',
  displayName: 'Alice',
  createdAt: NOW,
};

const BOT_PRIME: BotDto = {
  id: 'bot-prime',
  userId: 'u1',
  name: 'Prime',
  description: 'Default Bot',
  avatar: 'sparkles',
  systemPrompt: 'You are Prime.',
  memoryNotes: '',
  executionEnabled: true,
  webSearchEnabled: true,
  targetPreference: 'auto',
  skillIds: [],
  secretIds: [],
  isDefault: true,
  createdAt: NOW,
  updatedAt: NOW,
};

const GROUP_TEAM: GroupDto = {
  id: 'grp-1',
  userId: 'u1',
  name: 'Ops Team',
  description: 'Ops group',
  memberBotIds: ['bot-prime'],
  createdAt: NOW,
  updatedAt: NOW,
};

function makeBinding(
  overrides: Partial<ChannelBindingDto> = {},
): ChannelBindingDto {
  return {
    id: 'bind-1',
    channelId: 'ch-1',
    userId: 'u1',
    externalChatId: '10001',
    externalChatType: 'dm',
    externalChatTitle: 'Alice DM',
    ownerExternalUserId: '10001',
    targetType: 'bot',
    targetId: 'bot-prime',
    notifyProactive: false,
    inboundOnly: false,
    preferredMachineId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeChannel(
  overrides: Partial<ExternalChannelDto> = {},
): ExternalChannelDto {
  return {
    id: 'ch-1',
    userId: 'u1',
    provider: 'telegram',
    name: 'Personal TG',
    credentialHint: '@alice_bots_bot',
    enabled: true,
    status: 'connected',
    lastError: null,
    bindings: [makeBinding()],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('ChannelsSection UI seam', () => {
  const wrappers: Array<ReturnType<typeof mount>> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T10:00:00.000Z'));
  });

  afterEach(() => {
    for (const w of wrappers) {
      w.unmount();
    }
    wrappers.length = 0;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('renders channels with provider badge, @bot hint, status, lastError, and enable switch', async () => {
    const chOk = makeChannel({ id: 'ch-1', status: 'connected' });
    const chErr = makeChannel({
      id: 'ch-2',
      name: 'Backup TG',
      credentialHint: '@backup_bot',
      enabled: false,
      status: 'error',
      lastError: '401 Unauthorized',
      bindings: [],
    });

    const wrapper = mount(ChannelsSection, {
      props: {
        channels: [chOk, chErr],
        bots: [BOT_PRIME],
        groups: [GROUP_TEAM],
      },
    });
    wrappers.push(wrapper);

    expect(wrapper.get('[data-testid="channel-card-ch-1"]').text()).toContain('Telegram');
    expect(wrapper.get('[data-testid="channel-card-ch-1"]').text()).toContain('@alice_bots_bot');
    expect(wrapper.get('[data-testid="channel-card-ch-1"]').text()).toContain('已连接');
    expect(wrapper.get('[data-testid="channel-card-ch-2"]').text()).toContain('401 Unauthorized');

    await wrapper.get('[data-testid="channel-toggle-ch-1"]').trigger('click');
    expect(wrapper.emitted('toggleChannel')?.[0]).toEqual(['ch-1', false]);
  });

  it('validates inline add Telegram form, supports Test and Save with password-masked token', async () => {
    const testChannel = vi.fn().mockResolvedValue({
      ok: true,
      botUsername: 'test_bots_bot',
      botDisplayName: 'Test Bot',
    });
    const createChannel = vi.fn().mockResolvedValue(true);

    const wrapper = mount(ChannelsSection, {
      props: {
        channels: [],
        bots: [BOT_PRIME],
        groups: [GROUP_TEAM],
        testChannel,
        createChannel,
      },
    });
    wrappers.push(wrapper);

    await wrapper.get('[data-testid="channels-add-toggle"]').trigger('click');
    const tokenInput = wrapper.get('[data-testid="channel-form-token"]');
    expect(tokenInput.attributes('type')).toBe('password');

    // Submit empty form shows validation error without calling createChannel
    await wrapper.get('[data-testid="channel-form-save"]').trigger('click');
    expect(createChannel).not.toHaveBeenCalled();
    expect(wrapper.get('[data-testid="channel-form-error"]').text()).toContain('名称');

    await wrapper.get('[data-testid="channel-form-name"]').setValue('My TG');
    await tokenInput.setValue('123456:SECRET_TOKEN');

    // Test button calls testChannel and shows @botUsername
    await wrapper.get('[data-testid="channel-form-test"]').trigger('click');
    await flushPromises();
    expect(testChannel).toHaveBeenCalledWith({
      provider: 'telegram',
      botToken: '123456:SECRET_TOKEN',
    });
    expect(wrapper.get('[data-testid="channel-form-test-result"]').text()).toContain(
      '@test_bots_bot',
    );

    // Save calls createChannel and clears token input
    await wrapper.get('[data-testid="channel-form-save"]').trigger('click');
    await flushPromises();
    expect(createChannel).toHaveBeenCalledWith({
      provider: 'telegram',
      name: 'My TG',
      botToken: '123456:SECRET_TOKEN',
    });
    expect(wrapper.find('[data-testid="channel-form-token"]').exists()).toBe(false);
  });

  it('shows test failure message when token test returns ok: false', async () => {
    const testChannel = vi.fn().mockResolvedValue({
      ok: false,
      error: 'Invalid bot token',
    });

    const wrapper = mount(ChannelsSection, {
      props: {
        channels: [],
        bots: [BOT_PRIME],
        groups: [],
        testChannel,
      },
    });
    wrappers.push(wrapper);

    await wrapper.get('[data-testid="channels-add-toggle"]').trigger('click');
    await wrapper.get('[data-testid="channel-form-token"]').setValue('bad:token');
    await wrapper.get('[data-testid="channel-form-test"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-testid="channel-form-test-result"]').text()).toContain(
      'Invalid bot token',
    );
  });

  it('generates pairing code with target picker, countdown, and copy state', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const pairing: ChannelPairingCodeDto = {
      code: 'PAIR9999',
      channelId: 'ch-1',
      targetType: 'group',
      targetId: 'grp-1',
      notifyProactive: false,
      inboundOnly: false,
      expiresAt: '2026-12-23T10:10:00.000Z',
    };
    const createPairingCode = vi.fn().mockResolvedValue(pairing);

    const wrapper = mount(ChannelsSection, {
      props: {
        channels: [makeChannel()],
        bots: [BOT_PRIME],
        groups: [GROUP_TEAM],
        createPairingCode,
      },
    });
    wrappers.push(wrapper);

    await wrapper.get('[data-testid="channel-pair-target-ch-1"]').setValue('group:grp-1');
    await wrapper.get('[data-testid="channel-pair-generate-ch-1"]').trigger('click');
    await flushPromises();

    expect(createPairingCode).toHaveBeenCalledWith({
      channelId: 'ch-1',
      targetType: 'group',
      targetId: 'grp-1',
    });

    const result = wrapper.get('[data-testid="channel-pair-result-ch-1"]');
    expect(result.text()).toContain('/pair PAIR9999');
    expect(result.text()).toContain('10:00');

    vi.advanceTimersByTime(65_000);
    await flushPromises();
    expect(result.text()).toContain('08:55');

    await wrapper.get('[data-testid="channel-pair-copy-ch-1"]').trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith('/pair PAIR9999');
    expect(wrapper.get('[data-testid="channel-pair-copy-ch-1"]').text()).toContain('已复制');
  });

  it('supports notifyProactive toggle, unbind action, and two-step confirmed channel delete', async () => {
    const wrapper = mount(ChannelsSection, {
      props: {
        channels: [makeChannel()],
        bots: [BOT_PRIME],
        groups: [GROUP_TEAM],
      },
    });
    wrappers.push(wrapper);

    // Binding displays chat title and bound Bot name
    const binding = wrapper.get('[data-testid="channel-binding-bind-1"]');
    expect(binding.text()).toContain('Alice DM');
    expect(binding.text()).toContain('Prime');

    // Toggle notifyProactive
    await wrapper.get('[data-testid="channel-binding-notify-bind-1"]').trigger('click');
    expect(wrapper.emitted('updateBinding')?.[0]).toEqual([
      { bindingId: 'bind-1', notifyProactive: true },
    ]);

    // Unbind
    await wrapper.get('[data-testid="channel-binding-unbind-bind-1"]').trigger('click');
    expect(wrapper.emitted('unbindChannel')?.[0]).toEqual(['bind-1']);

    // Two-step confirmed delete
    await wrapper.get('[data-testid="channel-delete-ch-1"]').trigger('click');
    expect(wrapper.emitted('deleteChannel')).toBeUndefined();
    expect(wrapper.find('[data-testid="channel-delete-confirm-bar-ch-1"]').exists()).toBe(true);

    await wrapper.get('[data-testid="channel-delete-cancel-ch-1"]').trigger('click');
    expect(wrapper.find('[data-testid="channel-delete-confirm-bar-ch-1"]').exists()).toBe(false);
    expect(wrapper.emitted('deleteChannel')).toBeUndefined();

    await wrapper.get('[data-testid="channel-delete-ch-1"]').trigger('click');
    await wrapper.get('[data-testid="channel-delete-confirm-ch-1"]').trigger('click');
    expect(wrapper.emitted('deleteChannel')?.[0]).toEqual(['ch-1']);
  });

  it('is mounted inside AccountSettingsDrawer and forwards events cleanly', async () => {
    const wrapper = mount(AccountSettingsDrawer, {
      attachTo: document.body,
      props: {
        open: true,
        user: USER,
        wsStatus: 'connected',
        channels: [makeChannel()],
        bots: [BOT_PRIME],
        groups: [GROUP_TEAM],
      },
    });
    wrappers.push(wrapper);

    expect(wrapper.find('[data-testid="account-channels-section"]').exists()).toBe(true);
    await wrapper.get('[data-testid="channel-toggle-ch-1"]').trigger('click');
    expect(wrapper.emitted('toggleChannel')?.[0]).toEqual(['ch-1', false]);
  });

  describe('binding read-only mode and Desktop Host pinning', () => {
    const host = (id: string, o: Partial<DesktopHostDto> = {}): DesktopHostDto => ({
      id: `h-${id}`, machineId: id, label: `Mac ${id}`, platform: 'darwin', arch: 'arm64',
      appVersion: '1.0.0', online: true, remoteUseEnabled: true,
      lastSeenAt: NOW, createdAt: NOW, updatedAt: NOW, ...o,
    });
    const mountWith = (binding: Partial<ChannelBindingDto>, extra: Record<string, unknown> = {}) => {
      const w = mount(ChannelsSection, {
        props: {
          channels: [makeChannel({ bindings: [makeBinding(binding)] })],
          bots: [BOT_PRIME], groups: [GROUP_TEAM], ...extra,
        },
      });
      wrappers.push(w);
      return w;
    };

    it('forwards inboundOnly when generating a pairing code', async () => {
      const createPairingCode = vi.fn().mockResolvedValue(null);
      const w = mountWith({}, { createPairingCode });
      await w.get('[data-testid="channel-pair-inbound-only-ch-1"]').setValue(true);
      await w.get('[data-testid="channel-pair-generate-ch-1"]').trigger('click');
      await flushPromises();
      expect(createPairingCode).toHaveBeenCalledWith(
        expect.objectContaining({ channelId: 'ch-1', inboundOnly: true }),
      );
    });

    it('shows badge, toggles inboundOnly and disables notify with hint', async () => {
      const w = mountWith({ inboundOnly: true });
      const b = w.get('[data-testid="channel-binding-bind-1"]');
      expect(b.text()).toContain('只读入站');
      expect(b.get('[data-testid="channel-binding-notify-bind-1"]').attributes('disabled')).toBeDefined();
      expect(b.text()).toContain('只读入站模式下不会同步');
      await b.get('[data-testid="channel-binding-inbound-only-bind-1"]').trigger('click');
      expect(w.emitted('updateBinding')?.[0]).toEqual([{ bindingId: 'bind-1', inboundOnly: false }]);
    });

    it('renders host selector with status labels and emits pin/clear patches', async () => {
      const machines = [host('m1'), host('m2', { remoteUseEnabled: false }), host('m3', { online: false })];
      const w = mountWith({ preferredMachineId: 'gone' }, { machines });
      const sel = w.get('[data-testid="channel-binding-machine-bind-1"]');
      const text = sel.text();
      expect(text).toContain('跟随 Bot 默认');
      expect(text).toContain('在线');
      expect(text).toContain('已禁远程');
      expect(text).toContain('离线');
      const missing = sel.findAll('option').find((o) => o.attributes('value') === 'gone');
      expect(missing?.attributes('disabled')).toBeDefined();
      await sel.setValue('m1');
      expect(w.emitted('updateBinding')?.[0]).toEqual([{ bindingId: 'bind-1', preferredMachineId: 'm1' }]);
      await sel.setValue('');
      expect(w.emitted('updateBinding')?.[1]).toEqual([{ bindingId: 'bind-1', preferredMachineId: null }]);
    });

    it('hides selector without machines or pin, and notes precedence for cloud_only / execution off', async () => {
      expect(mountWith({}).find('[data-testid="channel-binding-machine-bind-1"]').exists()).toBe(false);
      const m = [host('m1')];
      const cloud = mount(ChannelsSection, {
        props: {
          channels: [makeChannel({ bindings: [makeBinding({ preferredMachineId: 'm1' })] })],
          bots: [{ ...BOT_PRIME, targetPreference: 'cloud_only' }], machines: m,
        },
      });
      wrappers.push(cloud);
      expect(cloud.get('[data-testid="channel-binding-host-note-bind-1"]').text()).toContain('cloud_only');
      const off = mount(ChannelsSection, {
        props: {
          channels: [makeChannel({ bindings: [makeBinding({ preferredMachineId: 'm1' })] })],
          bots: [{ ...BOT_PRIME, executionEnabled: false }], machines: m,
        },
      });
      wrappers.push(off);
      expect(off.get('[data-testid="channel-binding-host-note-bind-1"]').text()).toContain('仍会阻止');
    });
  });
});
