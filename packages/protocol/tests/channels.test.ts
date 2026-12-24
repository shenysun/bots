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

  it('validates ChannelBindingDto and ChannelPairingCodeDto', () => {
    expect(ChannelBindingDtoSchema.parse(sampleBinding)).toEqual(sampleBinding);
    expect(
      ChannelPairingCodeDtoSchema.parse({
        code: 'ABCD1234',
        channelId: 'channel-1',
        targetType: 'group',
        targetId: 'group-1',
        notifyProactive: false,
        expiresAt: '2026-12-23T00:10:00.000Z',
      }),
    ).toMatchObject({ code: 'ABCD1234', targetType: 'group' });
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
      ChannelsBindingsUpdateParamsSchema.parse({
        bindingId: 'binding-1',
        notifyProactive: true,
      }),
    ).toEqual({ bindingId: 'binding-1', notifyProactive: true });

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
