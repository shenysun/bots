import type { DesktopHostDto, GroupDto } from '@bots/protocol';
import {
  reduceGroupsList,
  reduceGroupUpserted,
  reduceMachineUpserted,
  type ClientState,
} from './bots-client-state.js';
import type { WsClient } from './ws-client.js';

export interface BotsClientGroupMachineContext {
  readonly ws: WsClient;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
  readonly setMachinesLoaded: (loaded: boolean) => void;
  readonly applyGroupDeleted: (groupId: string) => void;
}

export async function refreshGroupsInClient(
  ctx: BotsClientGroupMachineContext,
): Promise<GroupDto[]> {
  const { groups } = await ctx.ws.call('groups.list', {});
  ctx.updateState(reduceGroupsList(ctx.getState(), groups));
  return groups;
}

export async function createGroupInClient(
  ctx: BotsClientGroupMachineContext,
  input: { name: string; description?: string; memberBotIds: string[] },
): Promise<GroupDto> {
  const { group } = await ctx.ws.call('groups.create', input);
  ctx.updateState(reduceGroupUpserted(ctx.getState(), group));
  return group;
}

export async function updateGroupInClient(
  ctx: BotsClientGroupMachineContext,
  input: {
    groupId: string;
    name?: string;
    description?: string;
    memberBotIds?: string[];
  },
): Promise<GroupDto> {
  const { group } = await ctx.ws.call('groups.update', input);
  ctx.updateState(reduceGroupUpserted(ctx.getState(), group));
  return group;
}

export async function deleteGroupInClient(
  ctx: BotsClientGroupMachineContext,
  groupId: string,
): Promise<void> {
  await ctx.ws.call('groups.delete', { groupId });
  ctx.applyGroupDeleted(groupId);
}

export async function refreshMachinesInClient(
  ctx: BotsClientGroupMachineContext,
): Promise<DesktopHostDto[]> {
  const { machines } = await ctx.ws.call('machines.list', {});
  ctx.setMachinesLoaded(true);
  ctx.updateState({ machines });
  return machines;
}

export async function toggleMachineRemoteUseInClient(
  ctx: BotsClientGroupMachineContext,
  machineId: string,
  enabled: boolean,
): Promise<DesktopHostDto> {
  const { machine } = await ctx.ws.call('machines.toggleRemoteUse', {
    machineId,
    enabled,
  });
  ctx.setMachinesLoaded(true);
  ctx.updateState({
    machines: reduceMachineUpserted(ctx.getState().machines, machine),
  });
  return machine;
}

export async function removeMachineInClient(
  ctx: BotsClientGroupMachineContext,
  machineId: string,
): Promise<void> {
  await ctx.ws.call('machines.remove', { machineId });
  ctx.setMachinesLoaded(true);
  ctx.updateState({
    machines: ctx.getState().machines.filter((m) => m.machineId !== machineId),
  });
}
