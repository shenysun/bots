import { z } from 'zod';
import { DesktopHostDtoSchema, DesktopPlatformSchema } from './domain.js';

export const MachineHelloFrameSchema = z.object({
  type: z.literal('machine.hello'),
  machineId: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(120),
  platform: DesktopPlatformSchema,
  arch: z.string().trim().min(1).max(32),
  appVersion: z.string().trim().min(1).max(64),
});

export type MachineHelloFrame = z.infer<typeof MachineHelloFrameSchema>;

export const MachinePingFrameSchema = z.object({
  type: z.literal('machine.ping'),
  ts: z.number(),
});

export type MachinePingFrame = z.infer<typeof MachinePingFrameSchema>;

export const MachinePongFrameSchema = z.object({
  type: z.literal('machine.pong'),
  ts: z.number(),
});

export type MachinePongFrame = z.infer<typeof MachinePongFrameSchema>;

export const MachineRemoteUseSetFrameSchema = z.object({
  type: z.literal('machine.remoteUse.set'),
  enabled: z.boolean(),
});

export type MachineRemoteUseSetFrame = z.infer<
  typeof MachineRemoteUseSetFrameSchema
>;

export const MachineToServerFrameSchema = z.discriminatedUnion('type', [
  MachineHelloFrameSchema,
  MachinePongFrameSchema,
  MachineRemoteUseSetFrameSchema,
]);

export type MachineToServerFrame = z.infer<typeof MachineToServerFrameSchema>;

export const MachineHelloAckFrameSchema = z.object({
  type: z.literal('machine.hello.ack'),
  machine: DesktopHostDtoSchema,
  generation: z.number().int().positive(),
});

export type MachineHelloAckFrame = z.infer<typeof MachineHelloAckFrameSchema>;

export const MachineRemoteUseUpdatedFrameSchema = z.object({
  type: z.literal('machine.remoteUse.updated'),
  machineId: z.string().min(1).max(64),
  remoteUseEnabled: z.boolean(),
});

export type MachineRemoteUseUpdatedFrame = z.infer<
  typeof MachineRemoteUseUpdatedFrameSchema
>;

export const ServerToMachineFrameSchema = z.discriminatedUnion('type', [
  MachineHelloAckFrameSchema,
  MachinePingFrameSchema,
  MachineRemoteUseUpdatedFrameSchema,
]);

export type ServerToMachineFrame = z.infer<typeof ServerToMachineFrameSchema>;
