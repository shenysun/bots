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

  it('keeps a Thread to one turn at a time, joining a resent message and refusing any other', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { runner, threadId } = rig;
    const first = await sendOn(client, threadId, 'First message', 'message-1');
    await startedTurn(runner);

    // Resent with the same `clientMessageId`, the message joins the turn under
    // way.
    expect(await sendOn(client, threadId, 'First message', 'message-1')).toEqual({
      runId: first.runId,
      threadId,
      deduplicated: true,
    });

    // Anything else is refused outright, never queued behind the turn.
    const busy = {
      code: 'THREAD_BUSY',
      details: { threadId, activeRunId: first.runId },
    };
    await expect(sendOn(client, threadId, 'First message')).rejects.toMatchObject(
      busy,
    );
    await expect(
      sendOn(client, threadId, 'Another message', 'message-2'),
    ).rejects.toMatchObject(busy);
    expect(runner.turns).toHaveLength(1);
  });

  it('runs other Threads alongside, and holds a Thread until its own turn has ended', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { runner, botId, threadId } = rig;
    const first = await sendOn(client, threadId, 'First message', 'message-1');
    const firstTurn = await startedTurn(runner);
    firstTurn.bindSession('sdk-session-first');

    // Another Thread of the account is not held up by the first one's turn.
    const other = await client.createThread(botId);
    const onOther = await sendOn(client, other.id, 'On another Thread');
    const otherTurn = await startedTurn(runner, 1);
    otherTurn.bindSession('sdk-session-other');
    expect(runner.turns.map((turn) => turn.request.threadId)).toEqual([
      threadId,
      other.id,
    ]);
    firstTurn.text('First reply');
    otherTurn.text('Second reply');
    await waitFor(
      () =>
        runOf(client, threadId)?.content === 'First reply' &&
        runOf(client, other.id)?.content === 'Second reply',
    );

    // The first Thread stays taken until its own turn has ended, the other
    // one's having ended not withstanding.
    otherTurn.complete();
    await settledAs(rig, onOther.runId, 'completed');
    await expect(sendOn(client, threadId, 'And now?')).rejects.toMatchObject({
      code: 'THREAD_BUSY',
    });

    firstTurn.complete();
    await settledAs(rig, first.runId, 'completed');
    // Its own turn at an end, it takes the next one.
    await sendOn(client, threadId, 'And now?');
    await startedTurn(runner, 2);
  });

  it('takes a Thread again once its turn has ended, in the session that turn opened', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { runner, repository, threadId } = rig;
    const first = await sendOn(client, threadId, 'First message', 'message-1');
    const firstTurn = await startedTurn(runner);
    firstTurn.bindSession('sdk-session-first');
    firstTurn.text('First reply');
    firstTurn.complete();
    await settledAs(rig, first.runId, 'completed');
    expect(await repository.findRunningChatRunByThreadId(threadId)).toBeNull();

    // A resend of the finished message is still answered with its original run.
    expect(await sendOn(client, threadId, 'First message', 'message-1')).toEqual({
      runId: first.runId,
      threadId,
      deduplicated: true,
    });

    // The next turn goes on in the session the last one opened.
    const next = await sendOn(client, threadId, 'And now?');
    const nextTurn = await startedTurn(runner, 1);
    expect(nextTurn.request).toMatchObject({
      threadId,
      userMessage: 'And now?',
      resumeSessionId: 'sdk-session-first',
    });
    expect(
      await repository.findRunningChatRunByThreadId(threadId),
    ).toMatchObject({ id: next.runId, status: 'running' });
  });

  it('stops a run at once and keeps what it had generated', async () => {
    const rig = await openRig();
    const { client, wire } = rig.first;
    const { runner, server, threadId } = rig;
    const { runId } = await sendOn(client, threadId, 'Factor 15');
    const turn = await startedTurn(runner);
    turn.bindSession('sdk-session-1');
    turn.thinking('Small primes');
    turn.text('Three, five');
    turn.startTool('tool-1', 'sandbox_exec: factor 15');
    turn.text(' and seven');
    // None of a run still going is history yet.
    expect(await client.ws.call('threads.messages.list', { threadId })).toEqual({
      threadId,
      messages: [],
    });

    expect(await client.ws.call('chat.stop', { threadId, runId })).toEqual({
      threadId,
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
    expect(runOf(client, threadId)).toBeUndefined();
    expect(messagesOf(client, threadId)).toEqual([
      expect.objectContaining({ role: 'user', content: 'Factor 15' }),
      expect.objectContaining({
        role: 'assistant',
        content: 'Three, five and seven',
        thinking: 'Small primes',
        toolCalls: [expect.objectContaining({ id: 'tool-1', status: 'cancelled' })],
      }),
    ]);
    expect(await recordOf(rig, runId)).toMatchObject({
      status: 'cancelled',
      completedAt: expect.any(Date),
    });
    expect(server.orchestrator.hasActiveLease(threadId)).toBe(false);
  });

  it('stores a stopped turn closed, and takes the Thread up again on the next one', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { runner, threadId } = rig;
    const stopped = await sendOn(client, threadId, 'Factor 15');
    const turn = await startedTurn(runner);
    turn.bindSession('sdk-session-1');
    turn.startTool('tool-1', 'sandbox_exec: factor 15');
    await client.stopRun(threadId);

    // Stored as the transcript needs it: the tool call is closed, marked as
    // stopped by the user. Nothing is left to stop.
    const stored = await client.loadThreadMessages(threadId);
    expect(stored).toHaveLength(2);
    expect(stored[1]?.toolCalls?.[0]).toMatchObject({
      id: 'tool-1',
      status: 'error',
      output: '[Stopped by user]',
      isError: true,
    });
    const over = { threadId, runId: null, stopped: false };
    const stopOf = () =>
      client.ws.call('chat.stop', { threadId, runId: stopped.runId });
    expect(await stopOf()).toEqual(over);

    // The next turn goes on in the session the stopped one opened.
    await client.sendMessage(threadId, 'Go on');
    const next = await startedTurn(runner, 1);
    expect(next.request.resumeSessionId).toBe('sdk-session-1');

    // A stop naming a run that is over leaves the one under way alone.
    expect(await stopOf()).toEqual(over);
    const current = runOf(client, threadId);
    if (current === undefined) {
      throw new Error('The next turn is not being followed');
    }
    expect((await recordOf(rig, current.runId)).status).toBe('running');
    await client.stopRun(threadId);
    expect(runOf(client, threadId)).toBeUndefined();
  });

  it('keeps a run going to its end when its client goes away', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { runner, repository, userId, threadId } = rig;
    const { runId } = await sendOn(client, threadId, 'Long answer');
    const turn = await startedTurn(runner);
    turn.bindSession('sdk-session-1');
    turn.text('Part one.');

    // The client leaving is not a stop: with nobody watching, the run goes on.
    client.dispose();
    await waitFor(
      () => rig.server.registry.getConnectionCountForUser(userId) === 0,
    );
    expect((await recordOf(rig, runId)).status).toBe('running');
    turn.text(' Part two.');
    turn.complete();
    await settledAs(rig, runId, 'completed');
    expect(await repository.findRunningChatRunByThreadId(threadId)).toBeNull();
    expect(
      (await repository.findThreadByIdForUser(threadId, userId))?.sdkSessionId,
    ).toBe('sdk-session-1');

    // A device signing in later finds the whole reply.
    const later = await rig.openDevice();
    expect(await later.client.loadThreadMessages(threadId)).toEqual([
      expect.objectContaining({ role: 'user', content: 'Long answer' }),
      expect.objectContaining({ role: 'assistant', content: 'Part one. Part two.' }),
    ]);
  });

  it('resends a reconnecting client exactly the events it missed, then streams on', async () => {
    const rig = await openRig({ reconnectDelayMs: 10 });
    const { client, wire, dropConnection } = rig.first;
    const { runner, threadId } = rig;
    const { runId } = await sendOn(client, threadId, 'Spell it out');
    const turn = await startedTurn(runner);
    turn.bindSession('sdk-session-1');
    turn.text('Alpha ');
    turn.text('Beta ');
    await waitFor(() => runOf(client, threadId)?.lastSeq === 3);

    // The connection drops under the client while the run goes on.
    await dropConnection();
    turn.text('Gamma ');
    turn.thinking('Still going');
    turn.startTool('tool-1', 'sandbox_exec: spell gamma');
    await reconnected(client, () => runOf(client, threadId)?.lastSeq === 6);

    // It asked for what followed its last event, was sent exactly that, and
    // then followed the Thread on screen again from its last event.
    await waitFor(() => wire.subscriptions().length === 3);
    expect(wire.subscriptions()).toEqual([
      { threadId },
      { threadId, runId, afterSeq: 3 },
      { threadId, runId, afterSeq: 6 },
    ]);
    expect(wire.numberedEvents()).toEqual([
      ['chat.run.started', 1],
      ['chat.text.delta', 2],
      ['chat.text.delta', 3],
      ['chat.text.delta', 4],
      ['chat.thinking.delta', 5],
      ['chat.tool.started', 6],
    ]);
    expect(runOf(client, threadId)).toMatchObject({
      runId,
      content: 'Alpha Beta Gamma ',
      thinking: 'Still going',
      toolCalls: [expect.objectContaining({ id: 'tool-1', status: 'running' })],
      lastSeq: 6,
    });

    // From there the run streams on as before.
    turn.text('Delta');
    await waitFor(
      () => runOf(client, threadId)?.content === 'Alpha Beta Gamma Delta',
    );
    expect(wire.numberedEvents().slice(-1)).toEqual([['chat.text.delta', 7]]);
  });

  it('carries a run that ended while the client was away through to its last event', async () => {
    const rig = await openRig({ reconnectDelayMs: 10 });
    const { client, wire, dropConnection } = rig.first;
    const { runner, threadId } = rig;
    const { runId } = await sendOn(client, threadId, 'Keep going');
    const turn = await startedTurn(runner);
    turn.bindSession('sdk-session-1');
    turn.text('One ');
    await waitFor(() => runOf(client, threadId)?.lastSeq === 2);

    await dropConnection();
    turn.text('two.');
    turn.complete();
    await settledAs(rig, runId, 'completed');
    await reconnected(
      client,
      () =>
        runOf(client, threadId) === undefined &&
        wire.subscriptions().length === 3,
    );

    // The missed events ran through the run's last one, so the reply arrived
    // whole, and the Thread on screen is followed afresh.
    expect(wire.subscriptions()).toEqual([
      { threadId },
      { threadId, runId, afterSeq: 2 },
      { threadId },
    ]);
    expect(wire.numberedEvents().slice(-2)).toEqual([
      ['chat.text.delta', 3],
      ['chat.run.completed', 4],
    ]);
    expect(messagesOf(client, threadId).at(-1)).toMatchObject({
      role: 'assistant',
      content: 'One two.',
    });
  });

  it('answers a cursor from beyond memory with how its run ended', async () => {
    const rig = await openRig({ bufferRetentionMs: 1000 });
    const { client, wire } = rig.first;
    const { runner, threadId } = rig;
    const first = await sendOn(client, threadId, 'First turn');
    const firstTurn = await startedTurn(runner);
    firstTurn.bindSession('sdk-session-1');
    firstTurn.text('Done.');
    firstTurn.complete();
    await settledAs(rig, first.runId, 'completed');
    const second = await sendOn(client, threadId, 'Second turn');
    const cursor = { threadId, runId: first.runId, afterSeq: 2 };

    // While both are in memory, a cursor left behind by a whole run is sent
    // the rest of that run and all of the next so far, after the answer.
    expect(await client.ws.call('threads.subscribe', cursor)).toEqual({
      mode: 'replay',
      threadId,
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
    await settledAs(rig, second.runId, 'completed');
    await waitFor(async () => {
      const answer = await client.ws.call('threads.subscribe', cursor);
      return answer.mode === 'snapshot' && answer.runId === first.runId;
    });
    expect(await client.ws.call('threads.subscribe', cursor)).toEqual({
      mode: 'snapshot',
      threadId,
      runId: first.runId,
      status: 'completed',
    });
  });

  it('tells of a run another server is holding, which keeps the Thread taken', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { repository, botId, userId } = rig;
    const fresh = await client.createThread(botId);
    const askAfter = () =>
      client.ws.call('threads.subscribe', { threadId: fresh.id });
    // A Thread nothing is known of in memory has no run to speak of.
    expect(await askAfter()).toEqual({
      mode: 'snapshot',
      threadId: fresh.id,
      runId: null,
      status: null,
    });

    const elsewhere = await repository.claimChatRun({
      runId: 'run-elsewhere',
      threadId: fresh.id,
      botId,
      userId,
      clientMessageId: null,
      ownerInstanceId: 'another-instance',
      now: new Date(),
    });
    expect(elsewhere.outcome).toBe('claimed');
    expect(await askAfter()).toEqual({
      mode: 'snapshot',
      threadId: fresh.id,
      runId: 'run-elsewhere',
      status: 'running',
    });
    await expect(sendOn(client, fresh.id, 'Anyone there?')).rejects.toMatchObject({
      code: 'THREAD_BUSY',
      details: { threadId: fresh.id, activeRunId: 'run-elsewhere' },
    });
    await repository.finishChatRun('run-elsewhere', { status: 'cancelled' });
  });

  it('closes a run left behind by a server that went away, freeing its Thread', async () => {
    const rig = await openRig({
      seed: (setup) => claimLostRun(setup, 'run-left-behind', setup.threadId),
    });
    const { client } = rig.first;
    const { runner, repository, threadId } = rig;

    // Closed before the first request is served, which frees the Thread.
    expect(await repository.findChatRunById('run-left-behind')).toMatchObject({
      status: 'failed',
      errorCode: STALE_RUN_RECOVERED,
      errorMessage: expect.any(String),
      completedAt: expect.any(Date),
    });
    await sendOn(client, threadId, 'After the restart');
    await startedTurn(runner);
  });

  it('closes a run whose server goes away later, tells the account, and leaves its own runs alone', async () => {
    const rig = await openRig();
    const { client } = rig.first;
    const { runner, botId, threadId } = rig;
    const { runId } = await sendOn(client, threadId, 'Still going');
    await startedTurn(runner);

    // A run that loses its owner later is closed by the next sweep, and the
    // account is told.
    const failures: WsEventMap['chat.run.failed'][] = [];
    client.ws.onEvent('chat.run.failed', (payload) => {
      failures.push(payload);
    });
    const orphaned = await client.createThread(botId);
    await claimLostRun(rig, 'run-orphan', orphaned.id);
    await settledAs(rig, 'run-orphan', 'failed');
    await waitFor(() => failures.length === 1);
    expect(failures).toEqual([
      {
        threadId: orphaned.id,
        runId: 'run-orphan',
        error: {
          code: 'INTERNAL_ERROR',
          message: expect.stringMatching(/went away/),
          details: { reason: STALE_RUN_RECOVERED },
        },
      },
    ]);

    // The run this server is executing is left alone, its heartbeat kept fresh.
    const before = await recordOf(rig, runId);
    await heartbeatPast(rig, runId, before.heartbeatAt);
    expect((await recordOf(rig, runId)).status).toBe('running');

    // The Thread of the closed run is free again.
    await sendOn(client, orphaned.id, 'Free now');
    await startedTurn(runner, 1);
  });

  it('streams a run alike to every device of the account, from any of them', async () => {
    const rig = await openRig();
    const phone = rig.first;
    const { runner, threadId } = rig;
    const laptop = await rig.openDevice();

    // A turn started on one device is followed on the other.
    await phone.client.sendMessage(threadId, 'From the phone');
    const turn = await startedTurn(runner);
    turn.text('Shared ');
    turn.text('reply');
    await waitFor(() =>
      [phone, laptop].every(
        (device) => runOf(device.client, threadId)?.content === 'Shared reply',
      ),
    );

    // Every device finds the Thread taken alike.
    await expect(
      laptop.client.sendMessage(threadId, 'From the laptop'),
    ).rejects.toMatchObject({ code: 'THREAD_BUSY' });
    expect(runner.turns).toHaveLength(1);

    // A stop from either device ends the run on both, with what it built kept.
    await laptop.client.stopRun(threadId);
    await waitFor(
      () =>
        runOf(phone.client, threadId) === undefined &&
        runOf(laptop.client, threadId) === undefined,
    );
    for (const { client } of [phone, laptop]) {
      expect(messagesOf(client, threadId).at(-1)).toMatchObject({
        role: 'assistant',
        content: 'Shared reply',
      });
    }
    const seen = [
      ['chat.run.started', 1],
      ['chat.text.delta', 2],
      ['chat.text.delta', 3],
      ['chat.run.cancelled', 4],
    ];
    expect(phone.wire.numberedEvents()).toEqual(seen);
    expect(laptop.wire.numberedEvents()).toEqual(seen);
  });

  it('shows a Thread titled or deleted on one device alike on the other', async () => {
    const rig = await openRig();
    const phone = rig.first;
    const { runner, botId } = rig;
    const laptop = await rig.openDevice();

    // A Thread titled by its first turn is seen so on both.
    const created = await phone.client.createThread(botId);
    const titleOf = (device: Device) =>
      device.client
        .getState()
        .threadsByBotId[botId]?.find((t) => t.id === created.id)?.title;
    await phone.client.sendMessage(created.id, 'Summarize the plan');
    const titled = await startedTurn(runner);
    titled.bindSession('sdk-session-titled');
    titled.text('Plan summarized.');
    titled.complete();
    await waitFor(
      () =>
        titleOf(phone) === 'Summarize the plan' &&
        titleOf(laptop) === 'Summarize the plan',
    );
    // And one deleted here is gone there.
    await phone.client.deleteThread(created.id);
    await waitFor(
      () => titleOf(phone) === undefined && titleOf(laptop) === undefined,
    );
  });

  async function openRig(options?: ChatRigOptions): Promise<ChatRig> {
    const rig = await startChatRig(options);
    rigs = [...rigs, rig];
    return rig;
  }
});
