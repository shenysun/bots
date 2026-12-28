import { describe, expect, it } from 'vitest';
import {
  CHANNEL_MAX_ACTIVE_PAIRING_CODES_PER_USER,
  CHANNEL_PAIRING_CODE_TTL_MS,
  ChannelBindingDtoSchema,
  ChannelPairingCodeDtoSchema,
  ChannelsBindingsDeleteParamsSchema,
  ChannelsBindingsUpdateParamsSchema,
  ChannelsCreateParamsSchema,
  ChannelsDeleteParamsSchema,
  ChannelsListResultSchema,
  ChannelsPairingCreateParamsSchema,
  ChannelsTestParamsSchema,
  ChannelsUpdatedPayloadSchema,
  ChannelsUpdateParamsSchema,
  ExternalChannelDtoSchema,
} from '../src/index.js';

describe('channels protocol schemas', () => {
  const sampleBinding = {
    id: 'binding-1',
    channelId: 'channel-1',
    userId: 'user-1',
    externalChatId: '123456',
    externalChatType: 'dm' as const,
    externalChatTitle: null,
    ownerExternalUserId: '123456',
    targetType: 'bot' as const,
    targetId: 'bot-1',
    notifyProactive: false,
    inboundOnly: false,
    preferredMachineId: null,
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
  };

  const sampleChannel = {
    id: 'channel-1',
    userId: 'user-1',
    provider: 'telegram' as const,
    name: 'My Telegram Bot',
    credentialHint: '1234...abcd',
    enabled: true,
    status: 'connected' as const,
    lastError: null,
    bindings: [sampleBinding],
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
  };

  it('exports pairing defaults', () => {
    expect(CHANNEL_PAIRING_CODE_TTL_MS).toBe(10 * 60 * 1000);
    expect(CHANNEL_MAX_ACTIVE_PAIRING_CODES_PER_USER).toBe(5);
  });

  it('strips raw bot tokens and encrypted credentials from ExternalChannelDto', () => {
    const parsed = ExternalChannelDtoSchema.parse({
      ...sampleChannel,
      botToken: '123456:SECRET_TOKEN',
      encryptedCredentials: 'iv.tag.cipher',
      cursor: 42,
    });
    expect(parsed).toEqual(sampleChannel);
    expect('botToken' in parsed).toBe(false);
    expect('encryptedCredentials' in parsed).toBe(false);
    expect('cursor' in parsed).toBe(false);
  });

  it('validates ChannelBindingDto and ChannelPairingCodeDto including legacy defaults', () => {
    expect(ChannelBindingDtoSchema.parse(sampleBinding)).toEqual(sampleBinding);

    // Legacy payload missing inboundOnly and preferredMachineId gets safe defaults
    const {
      inboundOnly: _inboundOnly,
      preferredMachineId: _preferredMachineId,
      ...legacyBinding
    } = sampleBinding;
    expect(ChannelBindingDtoSchema.parse(legacyBinding)).toEqual({
      ...legacyBinding,
      inboundOnly: false,
      preferredMachineId: null,
    });

    expect(
      ChannelBindingDtoSchema.parse({
        ...sampleBinding,
        inboundOnly: true,
        preferredMachineId: '  machine-1  ',
      }),
    ).toMatchObject({
      inboundOnly: true,
      preferredMachineId: 'machine-1',
    });

    expect(() =>
      ChannelBindingDtoSchema.parse({
        ...sampleBinding,
        preferredMachineId: '   ',
      }),
    ).toThrow();
    expect(() =>
      ChannelBindingDtoSchema.parse({
        ...sampleBinding,
        preferredMachineId: 'm'.repeat(65),
      }),
    ).toThrow();

    // Legacy pairing payload missing inboundOnly gets default false
    expect(
      ChannelPairingCodeDtoSchema.parse({
        code: 'ABCD1234',
        channelId: 'channel-1',
        targetType: 'group',
        targetId: 'group-1',
        notifyProactive: false,
        expiresAt: '2026-12-23T00:10:00.000Z',
      }),
    ).toMatchObject({
      code: 'ABCD1234',
      targetType: 'group',
      inboundOnly: false,
    });

    expect(
      ChannelPairingCodeDtoSchema.parse({
        code: 'ABCD1234',
        channelId: 'channel-1',
        targetType: 'bot',
        targetId: 'bot-1',
        notifyProactive: false,
        inboundOnly: true,
        expiresAt: '2026-12-23T00:10:00.000Z',
      }),
    ).toMatchObject({
      inboundOnly: true,
    });
  });

  it('validates channel RPC params and event payloads', () => {
    expect(
      ChannelsCreateParamsSchema.parse({
        provider: 'telegram',
        name: ' Ops Bot ',
        botToken: ' 123456:ABCDEF ',
      }),
    ).toEqual({
      provider: 'telegram',
      name: 'Ops Bot',
      botToken: '123456:ABCDEF',
    });

    expect(() =>
      ChannelsCreateParamsSchema.parse({
        provider: 'slack',
        name: 'Bad',
        botToken: 'xoxb-123',
      }),
    ).toThrow();

    expect(
      ChannelsUpdateParamsSchema.parse({
        channelId: 'channel-1',
        enabled: false,
      }),
    ).toEqual({ channelId: 'channel-1', enabled: false });

    expect(ChannelsDeleteParamsSchema.parse({ channelId: 'channel-1' })).toEqual({
      channelId: 'channel-1',
    });

    expect(() => ChannelsTestParamsSchema.parse({})).toThrow();
    expect(
      ChannelsTestParamsSchema.parse({ channelId: 'channel-1' }),
    ).toEqual({ channelId: 'channel-1' });
    expect(
      ChannelsTestParamsSchema.parse({ botToken: '123456:ABCDEF' }),
    ).toEqual({ botToken: '123456:ABCDEF' });

    expect(
      ChannelsPairingCreateParamsSchema.parse({
        channelId: 'channel-1',
        targetType: 'bot',
        targetId: 'bot-1',
      }),
    ).toEqual({
      channelId: 'channel-1',
      targetType: 'bot',
      targetId: 'bot-1',
    });

    expect(
      ChannelsPairingCreateParamsSchema.parse({
        channelId: 'channel-1',
        targetType: 'bot',
        targetId: 'bot-1',
        inboundOnly: true,
      }),
    ).toEqual({
      channelId: 'channel-1',
      targetType: 'bot',
      targetId: 'bot-1',
      inboundOnly: true,
    });

    expect(
      ChannelsBindingsUpdateParamsSchema.parse({
        bindingId: 'binding-1',
        notifyProactive: true,
      }),
    ).toEqual({ bindingId: 'binding-1', notifyProactive: true });

    expect(
      ChannelsBindingsUpdateParamsSchema.parse({
        bindingId: 'binding-1',
        inboundOnly: true,
      }),
    ).toEqual({ bindingId: 'binding-1', inboundOnly: true });

    expect(
      ChannelsBindingsUpdateParamsSchema.parse({
        bindingId: 'binding-1',
        preferredMachineId: ' mac-studio ',
      }),
    ).toEqual({ bindingId: 'binding-1', preferredMachineId: 'mac-studio' });

    expect(
      ChannelsBindingsUpdateParamsSchema.parse({
        bindingId: 'binding-1',
        preferredMachineId: null,
      }),
    ).toEqual({ bindingId: 'binding-1', preferredMachineId: null });

    expect(
      ChannelsBindingsUpdateParamsSchema.parse({
        bindingId: 'binding-1',
        notifyProactive: false,
        inboundOnly: true,
        preferredMachineId: 'mac-1',
      }),
    ).toEqual({
      bindingId: 'binding-1',
      notifyProactive: false,
      inboundOnly: true,
      preferredMachineId: 'mac-1',
    });

    expect(() =>
      ChannelsBindingsUpdateParamsSchema.parse({ bindingId: 'binding-1' }),
    ).toThrow();
    expect(() =>
      ChannelsBindingsUpdateParamsSchema.parse({
        bindingId: 'binding-1',
        preferredMachineId: '   ',
      }),
    ).toThrow();
    expect(() =>
      ChannelsBindingsUpdateParamsSchema.parse({
        bindingId: 'binding-1',
        preferredMachineId: 'x'.repeat(65),
      }),
    ).toThrow();

    expect(
      ChannelsBindingsDeleteParamsSchema.parse({ bindingId: 'binding-1' }),
    ).toEqual({ bindingId: 'binding-1' });

    const listResult = ChannelsListResultSchema.parse({
      channels: [
        { ...sampleChannel, encryptedCredentials: 'should-be-stripped' },
      ],
    });
    expect(listResult.channels).toEqual([sampleChannel]);

    const updatedEvent = ChannelsUpdatedPayloadSchema.parse({
      channels: [{ ...sampleChannel, botToken: 'should-be-stripped' }],
    });
    expect(updatedEvent.channels).toEqual([sampleChannel]);
  });
});
