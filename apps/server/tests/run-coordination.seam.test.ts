import { afterEach, describe, expect, it } from 'vitest';
import type { WsEventMap } from '@bots/protocol';
import { STALE_RUN_RECOVERED } from '../src/orchestrator/zombie-sweeper.js';
import { waitFor } from './support/async.js';
import {
  claimLostRun,
  heartbeatPast,
  messagesOf,
  recordOf,
  reconnected,
  runOf,
  sendOn,
  settledAs,
  startChatRig,
  type ChatRig,
  type ChatRigOptions,
  type Device,
} from './support/chat-rig.js';
import { startedTurn } from './support/controlled-inference-runner.js';

describe('Primary Seam: Serial Threads, Stop, Detached Runs & Reconnect', () => {
  let rigs: readonly ChatRig[] = [];

  afterEach(async () => {
    const opened = rigs;
    rigs = [];
    await Promise.all(opened.map((rig) => rig.close()));
  });

  it('keeps a Thread to one turn at a time, joining a resent message and queueing a follow-up in a single pending slot', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { runner, sessionId } = rig;
    const pendingEvents: WsEventMap['chat.pending.updated'][] = [];
    client.ws.onEvent('chat.pending.updated', (payload) => {
      pendingEvents.push(payload);
    });

    const first = await sendOn(client, sessionId, 'First message', 'message-1');
    const firstTurn = await startedTurn(runner);
    firstTurn.bindSession('sdk-session-1');

    // Resent with the same `clientMessageId`, the message joins the turn under way.
    expect(await sendOn(client, sessionId, 'First message', 'message-1')).toEqual({
      runId: first.runId,
      sessionId,
      deduplicated: true,
    });

    // Sending another message queues it in the single pending slot without starting a second turn.
    const queued1 = await sendOn(client, sessionId, 'Queued first', 'message-2');
    expect(queued1).toMatchObject({
      runId: null,
      sessionId,
      queued: true,
      pendingMessage: {
        sessionId,
        content: 'Queued first',
        clientMessageId: 'message-2',
      },
    });
    expect(runner.turns).toHaveLength(1);

    // Sending another follow-up replaces the single pending slot.
    const queued2 = await sendOn(client, sessionId, 'Queued replacement', 'message-3');
    expect(queued2).toMatchObject({
      runId: null,
      sessionId,
      queued: true,
      pendingMessage: {
        sessionId,
        content: 'Queued replacement',
        clientMessageId: 'message-3',
      },
    });
    expect(runner.turns).toHaveLength(1);

    // Resubscribing includes the pending message in the run snapshot.
    const sub = await client.ws.call('chat.subscribe', { sessionId });
    expect(sub).toMatchObject({
      mode: 'resume',
      sessionId,
      run: {
        runId: first.runId,
        pendingMessage: {
          sessionId,
          content: 'Queued replacement',
        },
      },
    });

    // Completing the active turn automatically drains and dispatches the pending message.
    firstTurn.text('First reply');
    firstTurn.complete();
    await settledAs(rig, first.runId!, 'completed');
    const secondTurn = await startedTurn(runner, 1);
    expect(secondTurn.request).toMatchObject({
      sessionId,
      userMessage: 'Queued replacement',
      resumeSessionId: 'sdk-session-1',
    });
    secondTurn.text('Second reply');
    secondTurn.complete();

    await waitFor(() => pendingEvents.length >= 3);
    expect(pendingEvents.map((e) => e.pendingMessage?.content ?? null)).toEqual([
      'Queued first',
      'Queued replacement',
      null,
    ]);
  });

  it('aborts the active turn and immediately dispatches the pending message on chat.pending.interrupt', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { runner, sessionId } = rig;

    const first = await sendOn(client, sessionId, 'Long turn');
    const firstTurn = await startedTurn(runner);
    firstTurn.bindSession('sdk-session-1');
    firstTurn.text('Partial answer');

    await sendOn(client, sessionId, 'Actually do this instead');
    expect(runner.turns).toHaveLength(1);

    const interrupted = await client.ws.call('chat.pending.interrupt', {
      sessionId,
    });
    expect(interrupted).toMatchObject({
      sessionId,
      interruptedRunId: first.runId,
      dispatchedRunId: expect.any(String),
    });
    expect(await recordOf(rig, first.runId!)).toMatchObject({
      status: 'cancelled',
    });
    const nextTurn = await startedTurn(runner, 1);
    expect(nextTurn.request).toMatchObject({
      sessionId,
      userMessage: 'Actually do this instead',
      resumeSessionId: 'sdk-session-1',
    });
    nextTurn.text('Done instead');
    nextTurn.complete();
    await settledAs(rig, interrupted.dispatchedRunId!, 'completed');
  });

  it('auto-drains a pending message when the active turn fails or is stopped', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { runner, sessionId } = rig;

    const first = await sendOn(client, sessionId, 'Will fail');
    const firstTurn = await startedTurn(runner);
    await sendOn(client, sessionId, 'After failure');
    firstTurn.fail(new Error('boom'));
    await settledAs(rig, first.runId!, 'failed');

    const secondTurn = await startedTurn(runner, 1);
    expect(secondTurn.request.userMessage).toBe('After failure');

    await sendOn(client, sessionId, 'After stop');
    await client.stopRun(sessionId);

    const thirdTurn = await startedTurn(runner, 2);
    expect(thirdTurn.request.userMessage).toBe('After stop');
    thirdTurn.text('Finished');
    thirdTurn.complete();
  });

  it('runs other Threads alongside, and holds a Thread until its own turn has ended', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { runner, botId, sessionId } = rig;
    const first = await sendOn(client, sessionId, 'First message', 'message-1');
    const firstTurn = await startedTurn(runner);
    firstTurn.bindSession('sdk-session-first');

    // Another Session of the account is not held up by the first one's turn.
    const other = await createOtherSession(rig);
    const onOther = await sendOn(client, other.id, 'On another Thread');
    const otherTurn = await startedTurn(runner, 1);
    otherTurn.bindSession('sdk-session-other');
    expect(runner.turns.map((turn) => turn.request.sessionId)).toEqual([
      sessionId,
      other.id,
    ]);
    firstTurn.text('First reply');
    otherTurn.text('Second reply');
    await waitFor(
      () =>
        runOf(client, sessionId)?.content === 'First reply' &&
        runOf(client, other.id)?.content === 'Second reply',
    );

    // The first Thread stays taken until its own turn has ended, the other
    // one's having ended not withstanding; sending queues it until completion.
    otherTurn.complete();
    await settledAs(rig, onOther.runId!, 'completed');
    const queued = await sendOn(client, sessionId, 'And now?');
    expect(queued).toMatchObject({ runId: null, sessionId, queued: true });
    expect(runner.turns).toHaveLength(2);

    firstTurn.complete();
    await settledAs(rig, first.runId!, 'completed');
    // Its own turn at an end, it automatically drains the queued turn.
    const thirdTurn = await startedTurn(runner, 2);
    expect(thirdTurn.request.userMessage).toBe('And now?');
  });

  it('takes a Thread again once its turn has ended, in the session that turn opened', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { runner, repository, sessionId } = rig;
    const first = await sendOn(client, sessionId, 'First message', 'message-1');
    const firstTurn = await startedTurn(runner);
    firstTurn.bindSession('sdk-session-first');
    firstTurn.text('First reply');
    firstTurn.complete();
    await settledAs(rig, first.runId!, 'completed');
    expect(await repository.findRunningChatRunBySessionId(sessionId)).toBeNull();

    // A resend of the finished message is still answered with its original run.
    expect(await sendOn(client, sessionId, 'First message', 'message-1')).toEqual({
      runId: first.runId,
      sessionId,
      deduplicated: true,
    });

    // The next turn goes on in the session the last one opened.
    const next = await sendOn(client, sessionId, 'And now?');
    const nextTurn = await startedTurn(runner, 1);
    expect(nextTurn.request).toMatchObject({
      sessionId,
      userMessage: 'And now?',
      resumeSessionId: 'sdk-session-first',
    });
    expect(
      await repository.findRunningChatRunBySessionId(sessionId),
    ).toMatchObject({ id: next.runId, status: 'running' });
  });

  it('stops a run at once and keeps what it had generated', async () => {
    const rig = await openRig();
    const { client, wire } = rig.first;
    const { runner, server, sessionId } = rig;
    const { runId } = await sendOn(client, sessionId, 'Factor 15');
    const turn = await startedTurn(runner);
    turn.bindSession('sdk-session-1');
    turn.thinking('Small primes');
    turn.text('Three, five');
    turn.startTool('tool-1', 'sandbox_exec: factor 15');
    turn.text(' and seven');
    // None of a run still going is history yet.
    expect(await client.ws.call('chat.messages.list', { sessionId })).toEqual({
      sessionId,
      messages: [],
    });

    expect(await client.ws.call('chat.stop', { sessionId, runId: runId! })).toEqual({
      sessionId,
      runId,
      stopped: true,
    });
    await turn.finished;

    // Its events ran to the stop, and what they had built stays on screen.
    expect(wire.numberedEvents()).toEqual([
      ['chat.run.started', 1],
      ['chat.thinking.delta', 2],
      ['chat.text.delta', 3],
      ['chat.tool.started', 4],
      ['chat.text.delta', 5],
      ['chat.run.cancelled', 6],
    ]);
    expect(runOf(client, sessionId)).toBeUndefined();
    expect(messagesOf(client, sessionId)).toEqual([
      expect.objectContaining({ role: 'user', content: 'Factor 15' }),
      expect.objectContaining({
        role: 'assistant',
        content: 'Three, five and seven',
        thinking: 'Small primes',
        toolCalls: [expect.objectContaining({ id: 'tool-1', status: 'cancelled' })],
      }),
    ]);
    expect(await recordOf(rig, runId!)).toMatchObject({
      status: 'cancelled',
      completedAt: expect.any(Date),
    });
    expect(server.orchestrator.hasActiveLease(sessionId)).toBe(false);
  });

  it('stores a stopped turn closed, and takes the Thread up again on the next one', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { runner, sessionId } = rig;
    const stopped = await sendOn(client, sessionId, 'Factor 15');
    const turn = await startedTurn(runner);
    turn.bindSession('sdk-session-1');
    turn.startTool('tool-1', 'sandbox_exec: factor 15');
    await client.stopRun(sessionId);

    // Stored as the transcript needs it: the tool call is closed, marked as
    // stopped by the user. Nothing is left to stop.
    const stored = await client.loadSessionMessages(sessionId);
    expect(stored).toHaveLength(2);
    expect(stored[1]?.toolCalls?.[0]).toMatchObject({
      id: 'tool-1',
      status: 'cancelled',
      output: '[Stopped by user]',
      isError: true,
    });
    const over = { sessionId, runId: null, stopped: false };
    const stopOf = () =>
      client.ws.call('chat.stop', { sessionId, runId: stopped.runId! });
    expect(await stopOf()).toEqual(over);

    // The next turn goes on in the session the stopped one opened.
    await client.sendMessage(sessionId, 'Go on');
    const next = await startedTurn(runner, 1);
    expect(next.request.resumeSessionId).toBe('sdk-session-1');

    // A stop naming a run that is over leaves the one under way alone.
    expect(await stopOf()).toEqual(over);
    const current = runOf(client, sessionId);
    if (current === undefined) {
      throw new Error('The next turn is not being followed');
    }
    expect((await recordOf(rig, current.runId)).status).toBe('running');
    await client.stopRun(sessionId);
    expect(runOf(client, sessionId)).toBeUndefined();
  });

  it('keeps a run going to its end when its client goes away', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { runner, repository, userId, sessionId } = rig;
    const { runId } = await sendOn(client, sessionId, 'Long answer');
    const turn = await startedTurn(runner);
    turn.bindSession('sdk-session-1');
    turn.text('Part one.');

    // The client leaving is not a stop: with nobody watching, the run goes on.
    client.dispose();
    await waitFor(
      () => rig.server.registry.getConnectionCountForUser(userId) === 0,
    );
    expect((await recordOf(rig, runId!)).status).toBe('running');
    turn.text(' Part two.');
    turn.complete();
    await settledAs(rig, runId!, 'completed');
    expect(await repository.findRunningChatRunBySessionId(sessionId)).toBeNull();
    expect(
      (await repository.findBotRecordByIdForUser(sessionId, userId))?.sdkSessionId,
    ).toBe('sdk-session-1');

    // A device signing in later finds the whole reply.
    const later = await rig.openDevice();
    expect(await later.client.loadSessionMessages(sessionId)).toEqual([
      expect.objectContaining({ role: 'user', content: 'Long answer' }),
      expect.objectContaining({ role: 'assistant', content: 'Part one. Part two.' }),
    ]);
  });

  it('resends a reconnecting client exactly the events it missed, then streams on', async () => {
    const rig = await openRig({ reconnectDelayMs: 10 });
    const { client, wire, dropConnection } = rig.first;
    const { runner, sessionId } = rig;
    const { runId } = await sendOn(client, sessionId, 'Spell it out');
    const turn = await startedTurn(runner);
    turn.bindSession('sdk-session-1');
    turn.text('Alpha ');
    turn.text('Beta ');
    await waitFor(() => runOf(client, sessionId)?.lastSeq === 3);

    // The connection drops under the client while the run goes on.
    await dropConnection();
    turn.text('Gamma ');
    turn.thinking('Still going');
    turn.startTool('tool-1', 'sandbox_exec: spell gamma');
    await reconnected(client, () => runOf(client, sessionId)?.lastSeq === 6);

    // It asked for what followed its last event, was sent exactly that, and
    // then followed the Thread on screen again from its last event.
    await waitFor(() => wire.subscriptions().length === 3);
    expect(wire.subscriptions()).toEqual([
      { sessionId },
      { sessionId, runId, afterSeq: 3 },
      { sessionId, runId, afterSeq: 6 },
    ]);
    expect(wire.numberedEvents()).toEqual([
      ['chat.run.started', 1],
      ['chat.text.delta', 2],
      ['chat.text.delta', 3],
      ['chat.text.delta', 4],
      ['chat.thinking.delta', 5],
      ['chat.tool.started', 6],
    ]);
    expect(runOf(client, sessionId)).toMatchObject({
      runId,
      content: 'Alpha Beta Gamma ',
      thinking: 'Still going',
      toolCalls: [expect.objectContaining({ id: 'tool-1', status: 'running' })],
      lastSeq: 6,
    });

    // From there the run streams on as before.
    turn.text('Delta');
    await waitFor(
      () => runOf(client, sessionId)?.content === 'Alpha Beta Gamma Delta',
    );
    expect(wire.numberedEvents().slice(-1)).toEqual([['chat.text.delta', 7]]);
  });

  it('carries a run that ended while the client was away through to its last event', async () => {
    const rig = await openRig({ reconnectDelayMs: 10 });
    const { client, wire, dropConnection } = rig.first;
    const { runner, sessionId } = rig;
    const { runId } = await sendOn(client, sessionId, 'Keep going');
    const turn = await startedTurn(runner);
    turn.bindSession('sdk-session-1');
    turn.text('One ');
    await waitFor(() => runOf(client, sessionId)?.lastSeq === 2);

    await dropConnection();
    turn.text('two.');
    turn.complete();
    await settledAs(rig, runId!, 'completed');
    await reconnected(
      client,
      () =>
        runOf(client, sessionId) === undefined &&
        wire.subscriptions().length === 3,
    );

    // The missed events ran through the run's last one, so the reply arrived
    // whole, and the Thread on screen is followed afresh.
    expect(wire.subscriptions()).toEqual([
      { sessionId },
      { sessionId, runId, afterSeq: 2 },
      { sessionId },
    ]);
    expect(wire.numberedEvents().slice(-2)).toEqual([
      ['chat.text.delta', 3],
      ['chat.run.completed', 4],
    ]);
    expect(messagesOf(client, sessionId).at(-1)).toMatchObject({
      role: 'assistant',
      content: 'One two.',
    });
  });

  it('answers a cursor from beyond memory with how its run ended', async () => {
    const rig = await openRig({ bufferRetentionMs: 1000 });
    const { client, wire } = rig.first;
    const { runner, sessionId } = rig;
    const first = await sendOn(client, sessionId, 'First turn');
    const firstTurn = await startedTurn(runner);
    firstTurn.bindSession('sdk-session-1');
    firstTurn.text('Done.');
    firstTurn.complete();
    await settledAs(rig, first.runId!, 'completed');
    const second = await sendOn(client, sessionId, 'Second turn');
    const cursor = { sessionId, runId: first.runId!, afterSeq: 2 };

    // While both are in memory, a cursor left behind by a whole run is sent
    // the rest of that run and all of the next so far, after the answer.
    expect(await client.ws.call('chat.subscribe', cursor)).toEqual({
      mode: 'replay',
      sessionId,
      runId: second.runId,
      toSeq: 1,
      active: true,
    });
    await waitFor(() => wire.numberedEvents().length === 6);
    expect(wire.numberedEvents()).toEqual([
      ['chat.run.started', 1],
      ['chat.text.delta', 2],
      ['chat.run.completed', 3],
      ['chat.run.started', 1],
      ['chat.run.completed', 3],
      ['chat.run.started', 1],
    ]);

    // Once memory has let them go, the record of the run named answers instead.
    const secondTurn = await startedTurn(runner, 1);
    secondTurn.complete();
    await settledAs(rig, second.runId!, 'completed');
    await waitFor(async () => {
      const answer = await client.ws.call('chat.subscribe', cursor);
      return answer.mode === 'snapshot' && answer.runId === first.runId;
    });
    expect(await client.ws.call('chat.subscribe', cursor)).toEqual({
      mode: 'snapshot',
      sessionId,
      runId: first.runId,
      status: 'completed',
    });
  });

  it('tells of a run another server is holding, which keeps the Thread taken', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { repository, userId } = rig;
    const fresh = await createOtherSession(rig);
    const askAfter = () =>
      client.ws.call('chat.subscribe', { sessionId: fresh.id });
    // A Session nothing is known of in memory has no run to speak of.
    expect(await askAfter()).toEqual({
      mode: 'snapshot',
      sessionId: fresh.id,
      runId: null,
      status: null,
    });

    const elsewhere = await repository.claimChatRun({
      runId: 'run-elsewhere',
      sessionId: fresh.id,
      botId: fresh.id,
      userId,
      clientMessageId: null,
      ownerInstanceId: 'another-instance',
      now: new Date(),
    });
    expect(elsewhere.outcome).toBe('claimed');
    expect(await askAfter()).toEqual({
      mode: 'snapshot',
      sessionId: fresh.id,
      runId: 'run-elsewhere',
      status: 'running',
    });
    await expect(sendOn(client, fresh.id, 'Anyone there?')).rejects.toMatchObject({
      code: 'SESSION_BUSY',
      details: { sessionId: fresh.id, activeRunId: 'run-elsewhere' },
    });
    await repository.finishChatRun('run-elsewhere', { status: 'cancelled' });
  });

  it('closes a run left behind by a server that went away, freeing its Thread', async () => {
    const rig = await openRig({
      seed: (setup) => claimLostRun(setup, 'run-left-behind', setup.sessionId),
    });
    const { client } = rig.first;
    const { runner, repository, sessionId } = rig;

    // Closed before the first request is served, which frees the Thread.
    expect(await repository.findChatRunById('run-left-behind')).toMatchObject({
      status: 'failed',
      errorCode: STALE_RUN_RECOVERED,
      errorMessage: expect.any(String),
      completedAt: expect.any(Date),
    });
    await sendOn(client, sessionId, 'After the restart');
    await startedTurn(runner);
  });

  it('closes a run whose server goes away later, tells the account, and leaves its own runs alone', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { runner, botId, sessionId } = rig;
    const { runId } = await sendOn(client, sessionId, 'Still going');
    await startedTurn(runner);

    // A run that loses its owner later is closed by the next sweep, and the
    // account is told.
    const failures: WsEventMap['chat.run.failed'][] = [];
    client.ws.onEvent('chat.run.failed', (payload) => {
      failures.push(payload);
    });
    const orphaned = await createOtherSession(rig);
    await claimLostRun(
      { repository: rig.repository, userId: rig.userId, botId: orphaned.id },
      'run-orphan',
      orphaned.id,
    );
    await settledAs(rig, 'run-orphan', 'failed');
    await waitFor(() => failures.length === 1);
    expect(failures).toEqual([
      {
        sessionId: orphaned.id,
        runId: 'run-orphan',
        error: {
          code: 'INTERNAL_ERROR',
          message: expect.stringMatching(/went away/),
          details: { reason: STALE_RUN_RECOVERED },
        },
      },
    ]);

    // The run this server is executing is left alone, its heartbeat kept fresh.
    const before = await recordOf(rig, runId!);
    await heartbeatPast(rig, runId!, before.heartbeatAt);
    expect((await recordOf(rig, runId!)).status).toBe('running');

    // The Thread of the closed run is free again.
    await sendOn(client, orphaned.id, 'Free now');
    await startedTurn(runner, 1);
  });

  it('streams a run alike to every device of the account, from any of them', async () => {
    const rig = await openRig();
    const phone = rig.first;
    const { runner, sessionId } = rig;
    const laptop = await rig.openDevice();

    // A turn started on one device is followed on the other.
    await phone.client.sendMessage(sessionId, 'From the phone');
    const turn = await startedTurn(runner);
    turn.text('Shared ');
    turn.text('reply');
    await waitFor(() =>
      [phone, laptop].every(
        (device) => runOf(device.client, sessionId)?.content === 'Shared reply',
      ),
    );

    // A second device sending while active queues the pending message and syncs it to both devices.
    const queuedFromLaptop = await sendOn(laptop.client, sessionId, 'From the laptop');
    expect(queuedFromLaptop).toMatchObject({ runId: null, sessionId, queued: true });
    expect(runner.turns).toHaveLength(1);

    // Stopping from the laptop settles the first run and auto-drains the queued message.
    await laptop.client.stopRun(sessionId);
    const secondTurn = await startedTurn(runner, 1);
    expect(secondTurn.request.userMessage).toBe('From the laptop');
    secondTurn.text('Laptop reply');
    secondTurn.complete();
    await waitFor(
      () =>
        runOf(phone.client, sessionId) === undefined &&
        runOf(laptop.client, sessionId) === undefined &&
        messagesOf(phone.client, sessionId).length === 4 &&
        messagesOf(laptop.client, sessionId).length === 4,
    );
    for (const { client } of [phone, laptop]) {
      expect(messagesOf(client, sessionId)[1]).toMatchObject({
        role: 'assistant',
        content: 'Shared reply',
      });
      expect(messagesOf(client, sessionId)[3]).toMatchObject({
        role: 'assistant',
        content: 'Laptop reply',
      });
    }
  });

  async function createOtherSession(rig: ChatRig): Promise<{ id: string }> {
    const { bot } = await rig.repository.createDerivedBot({
      userId: rig.userId,
      name: `Other Bot ${Math.random().toString(36).slice(2, 6)}`,
      description: 'Auxiliary test bot',
      avatar: 'spark',
      systemPrompt: 'sys',
      executionEnabled: true,
      webSearchEnabled: false,
      targetPreference: 'auto',
    });
    return { id: bot.id };
  }

  async function openRig(options?: ChatRigOptions): Promise<ChatRig> {
    const rig = await startChatRig(options);
    rigs = [...rigs, rig];
    return rig;
  }
});
