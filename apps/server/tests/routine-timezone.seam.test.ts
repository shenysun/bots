import { randomUUID } from 'node:crypto';
import type { RoutineDto } from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { startedTurn } from './support/controlled-inference-runner.js';
import { startChatRig, type ChatRig } from './support/chat-rig.js';

describe('Client IANA timezone propagation seam', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()?.();
    }
  });

  async function startRig(): Promise<ChatRig> {
    const rig = await startChatRig({ routinePollIntervalMs: 60_000 });
    closers.push(() => rig.close());
    return rig;
  }

  it('propagates clientTimezone from BotsClient.sendMessage into 1v1 turn systemPrompt and create_routine default timezone', async () => {
    const rig = await startRig();
    const resolvedTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

    // Default sendMessage automatically sends the runtime IANA timezone
    await rig.first.client.sendMessage(rig.botId, 'Schedule a daily brief');
    const turn1 = await startedTurn(rig.runner, 0);
    expect(turn1.request.systemPrompt).toContain(resolvedTz);
    expect(turn1.request.systemPrompt).toContain('create_routine');
    turn1.bindSession(`sdk-${randomUUID()}`);
    turn1.text('Got it.');
    turn1.complete();

    // Explicit timezone override propagates into both systemPrompt and SelfConfigToolContext
    await rig.first.client.ws.call('chat.send', {
      sessionId: rig.botId,
      content: 'Remind me at 9am',
      clientTimezone: 'America/New_York',
    });
    const turn2 = await startedTurn(rig.runner, 1);
    expect(turn2.request.systemPrompt).toContain('America/New_York');

    const created = await turn2.request.selfConfigTools.invoke('create_routine', {
      name: 'NY Morning Brief',
      prompt: 'Check news.',
      triggerKind: 'schedule',
      scheduleKind: 'cron',
      cron: '0 9 * * *',
    });
    expect(created.ok).toBe(true);
    const routine = (created.data as { routine: RoutineDto }).routine;
    expect(routine.trigger.kind).toBe('schedule');
    if (routine.trigger.kind === 'schedule') {
      expect(routine.trigger.timezone).toBe('America/New_York');
    }

    turn2.bindSession(`sdk-${randomUUID()}`);
    turn2.text('Scheduled for NY morning.');
    turn2.complete();
  });

  it('propagates clientTimezone across multi-Bot Group relay steps', async () => {
    const rig = await startRig();
    const { bot: secondBot } = await rig.repository.createDerivedBot({
      userId: rig.userId,
      name: 'Planner',
      systemPrompt: 'Plan schedules.',
    });
    const group = await rig.repository.createGroup({
      userId: rig.userId,
      name: 'Team',
      memberBotIds: [rig.botId, secondBot.id],
    });

    await rig.first.client.ws.call('chat.send', {
      sessionId: group.id,
      content: 'Coordinate our schedule',
      mentionAll: true,
      clientTimezone: 'Europe/Berlin',
    });

    const step1 = await startedTurn(rig.runner, 0);
    expect(step1.request.systemPrompt).toContain('Europe/Berlin');
    step1.bindSession(`sdk-${randomUUID()}`);
    step1.text('First bot done.');
    step1.complete();

    const step2 = await startedTurn(rig.runner, 1);
    expect(step2.request.systemPrompt).toContain('Europe/Berlin');
    const created = await step2.request.selfConfigTools.invoke('create_routine', {
      name: 'Berlin Sync',
      prompt: 'Weekly sync.',
      triggerKind: 'schedule',
      scheduleKind: 'cron',
      cron: '0 10 * * 1',
    });
    expect(created.ok).toBe(true);
    const routine = (created.data as { routine: RoutineDto }).routine;
    expect(routine.target).toEqual({ type: 'group', id: group.id });
    if (routine.trigger.kind === 'schedule') {
      expect(routine.trigger.timezone).toBe('Europe/Berlin');
    }
    step2.bindSession(`sdk-${randomUUID()}`);
    step2.text('Second bot done.');
    step2.complete();
  });

  it('falls back to UTC when clientTimezone is omitted or invalid', async () => {
    const rig = await startRig();

    // Omitted clientTimezone
    await rig.first.client.ws.call('chat.send', {
      sessionId: rig.botId,
      content: 'Hello without timezone',
    });
    const turn1 = await startedTurn(rig.runner, 0);
    expect(turn1.request.systemPrompt).toContain('Default IANA timezone: `UTC`');
    turn1.bindSession(`sdk-${randomUUID()}`);
    turn1.text('Done 1.');
    turn1.complete();

    // Invalid IANA timezone string
    await rig.first.client.ws.call('chat.send', {
      sessionId: rig.botId,
      content: 'Hello with bad timezone',
      clientTimezone: 'Mars/Olympus_Mons',
    });
    const turn2 = await startedTurn(rig.runner, 1);
    expect(turn2.request.systemPrompt).toContain('Default IANA timezone: `UTC`');
    const created = await turn2.request.selfConfigTools.invoke('create_routine', {
      name: 'Fallback Routine',
      prompt: 'Run check.',
      triggerKind: 'schedule',
      scheduleKind: 'cron',
      cron: '0 8 * * *',
    });
    expect(created.ok).toBe(true);
    const routine = (created.data as { routine: RoutineDto }).routine;
    if (routine.trigger.kind === 'schedule') {
      expect(routine.trigger.timezone).toBe('UTC');
    }
    turn2.bindSession(`sdk-${randomUUID()}`);
    turn2.text('Done 2.');
    turn2.complete();
  });
});
