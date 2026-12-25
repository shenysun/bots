import type {
  ActivityDigestParams,
  DigestSendNowParams,
  DigestSendNowResult,
  DigestSettingsDto,
  DigestSettingsUpdateParams,
  RoutineDigestDto,
} from '@bots/protocol';
import type { ClientState } from './bots-client-state.js';
import type { WsClient } from './ws-client.js';

export interface BotsClientDigestContext {
  readonly ws: WsClient;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
}

function cloneRoutineDigest(digest: RoutineDigestDto): RoutineDigestDto {
  return {
    ...digest,
    counts: { ...digest.counts },
    highlights: digest.highlights.map((item) => ({ ...item })),
    failures: digest.failures.map((item) => ({ ...item })),
  };
}

export function reduceRoutineDigest(
  digest: RoutineDigestDto | null,
): Partial<ClientState> {
  return {
    routineDigest: digest === null ? null : cloneRoutineDigest(digest),
  };
}

export function reduceDigestSettings(
  settings: DigestSettingsDto | null,
): Partial<ClientState> {
  return {
    digestSettings: settings === null ? null : { ...settings },
  };
}

export async function refreshDigestInClient(
  ctx: BotsClientDigestContext,
  params?: ActivityDigestParams,
): Promise<RoutineDigestDto> {
  const digest = await ctx.ws.call('activity.digest', params ?? {});
  ctx.updateState(reduceRoutineDigest(digest));
  return cloneRoutineDigest(digest);
}

export async function refreshDigestSettingsInClient(
  ctx: BotsClientDigestContext,
): Promise<DigestSettingsDto> {
  const settings = await ctx.ws.call('digest.settings.get', {});
  ctx.updateState(reduceDigestSettings(settings));
  return { ...settings };
}

export async function updateDigestSettingsInClient(
  ctx: BotsClientDigestContext,
  params: DigestSettingsUpdateParams,
): Promise<DigestSettingsDto> {
  const settings = await ctx.ws.call('digest.settings.update', params);
  ctx.updateState(reduceDigestSettings(settings));
  return { ...settings };
}

export async function sendDigestNowInClient(
  ctx: BotsClientDigestContext,
  params?: DigestSendNowParams,
): Promise<DigestSendNowResult> {
  const result = await ctx.ws.call('digest.sendNow', params ?? {});
  ctx.updateState({
    ...reduceRoutineDigest(result.digest),
    ...reduceDigestSettings(result.settings),
  });
  return result.delivered
    ? {
        delivered: true,
        deliveredAt: result.deliveredAt,
        digest: cloneRoutineDigest(result.digest),
        settings: { ...result.settings },
      }
    : {
        delivered: false,
        error: result.error,
        digest: cloneRoutineDigest(result.digest),
        settings: { ...result.settings },
      };
}
