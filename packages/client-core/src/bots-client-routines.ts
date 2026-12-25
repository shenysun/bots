import type {
  RoutineDto,
  RoutinesNoticePostedPayload,
  WsMethodMap,
} from '@bots/protocol';
import type { ClientState } from './bots-client-state.js';
import { appendOnce, messagesOf, withMessages } from './run-events.js';
import type { WsClient } from './ws-client.js';

export interface RotatedRoutineWebhookSecret {
  readonly routineId: string;
  readonly routineName: string;
  readonly webhookToken: string;
  readonly webhookUrl: string;
}

export interface BotsClientRoutineContext {
  readonly ws: WsClient;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
}

export function reduceRoutinesUpdated(
  state: ClientState,
  routines: readonly RoutineDto[],
): Partial<ClientState> {
  const nextRoutines = [...routines];
  const activeSecret = state.rotatedRoutineWebhook;
  const keepSecret =
    activeSecret !== null &&
    nextRoutines.some((routine) => routine.id === activeSecret.routineId);
  return {
    routines: nextRoutines,
    ...(activeSecret !== null && !keepSecret
      ? { rotatedRoutineWebhook: null }
      : {}),
  };
}

export function reduceRoutineUpserted(
  state: ClientState,
  routine: RoutineDto,
): Partial<ClientState> {
  const exists = state.routines.some((item) => item.id === routine.id);
  const nextRoutines = exists
    ? state.routines.map((item) => (item.id === routine.id ? routine : item))
    : [...state.routines, routine];
  return { routines: nextRoutines };
}

export function reduceRoutineDeleted(
  state: ClientState,
  routineId: string,
): Partial<ClientState> {
  const clearSecret = state.rotatedRoutineWebhook?.routineId === routineId;
  return {
    routines: state.routines.filter((item) => item.id !== routineId),
    ...(clearSecret ? { rotatedRoutineWebhook: null } : {}),
  };
}

export function reduceRotatedRoutineWebhook(
  secret: RotatedRoutineWebhookSecret | null,
): Partial<ClientState> {
  return { rotatedRoutineWebhook: secret };
}

export function reduceRoutineNoticePosted(
  state: ClientState,
  payload: RoutinesNoticePostedPayload,
): Partial<ClientState> {
  return {
    messagesBySessionId: withMessages(
      state.messagesBySessionId,
      payload.sessionId,
      appendOnce(messagesOf(state, payload.sessionId), payload.message),
    ),
  };
}

export function reduceRoutineWriteGuardUpdated(
  enabled: boolean,
): Partial<ClientState> {
  return { routineWriteGuardEnabled: enabled };
}

export async function refreshRoutinesInClient(
  ctx: BotsClientRoutineContext,
): Promise<RoutineDto[]> {
  const { routines, routineWriteGuardEnabled } = await ctx.ws.call(
    'routines.list',
    {},
  );
  ctx.updateState({
    ...reduceRoutinesUpdated(ctx.getState(), routines),
    ...(routineWriteGuardEnabled !== undefined
      ? { routineWriteGuardEnabled }
      : {}),
  });
  return routines;
}

export async function setRoutineWriteGuardInClient(
  ctx: BotsClientRoutineContext,
  enabled: boolean,
): Promise<boolean> {
  const result = await ctx.ws.call('routines.writeGuard.set', { enabled });
  ctx.updateState(reduceRoutineWriteGuardUpdated(result.enabled));
  return result.enabled;
}

export async function toggleRoutineInClient(
  ctx: BotsClientRoutineContext,
  routineId: string,
  enabled: boolean,
): Promise<RoutineDto> {
  const { routine } = await ctx.ws.call('routines.toggle', {
    routineId,
    enabled,
  });
  ctx.updateState(reduceRoutineUpserted(ctx.getState(), routine));
  return routine;
}

export async function runRoutineNowInClient(
  ctx: BotsClientRoutineContext,
  routineId: string,
): Promise<WsMethodMap['routines.runNow']['result']> {
  return ctx.ws.call('routines.runNow', { routineId });
}

export async function rotateRoutineWebhookTokenInClient(
  ctx: BotsClientRoutineContext,
  routineId: string,
): Promise<WsMethodMap['routines.rotateWebhookToken']['result']> {
  const result = await ctx.ws.call('routines.rotateWebhookToken', {
    routineId,
  });
  ctx.updateState({
    ...reduceRoutineUpserted(ctx.getState(), result.routine),
    ...reduceRotatedRoutineWebhook({
      routineId: result.routine.id,
      routineName: result.routine.name,
      webhookToken: result.webhookToken,
      webhookUrl: result.webhookUrl,
    }),
  });
  return result;
}

export function clearRotatedRoutineWebhookInClient(
  ctx: BotsClientRoutineContext,
): void {
  if (ctx.getState().rotatedRoutineWebhook !== null) {
    ctx.updateState(reduceRotatedRoutineWebhook(null));
  }
}

export async function deleteRoutineInClient(
  ctx: BotsClientRoutineContext,
  routineId: string,
): Promise<void> {
  await ctx.ws.call('routines.delete', { routineId });
  ctx.updateState(reduceRoutineDeleted(ctx.getState(), routineId));
}
