import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBotsClient, type BotsClient } from '@bots/client-core';
import { BotsWorkspace } from '../src/index.js';
import { FakeBotsServer } from './support/fake-bots-server.js';

function mountWorkspace(client: BotsClient) {
  return mount(BotsWorkspace, { props: { client } });
}

type Workspace = ReturnType<typeof mountWorkspace>;

/** One signed-in device: the workspace over a client of its own. */
interface Device {
  readonly client: BotsClient;
  readonly workspace: Workspace;
}

const devices: Device[] = [];

afterEach(() => {
  for (const { workspace, client } of devices) {
    workspace.unmount();
    client.dispose();
  }
  devices.length = 0;
});

const testId = (id: string): string => `[data-testid="${id}"]`;
const textOf = (workspace: Workspace, id: string): string =>
  workspace.find(testId(id)).text();
const countOf = (workspace: Workspace, id: string): number =>
  workspace.findAll(testId(id)).length;
/** What an element renders, the spaces of a stream left as they are. */
const streamedTextOf = (workspace: Workspace): string =>
  workspace.find(testId('streaming-text')).element.textContent ?? '';

/** Opens a device on the server and signs it in, landing on its first Thread. */
async function openDevice(
  server: FakeBotsServer,
  options: { reconnectDelayMs?: number } = {},
): Promise<Device> {
  const client = createBotsClient({
    baseUrl: 'http://localhost:3000',
    wsUrl: 'ws://localhost:3000/ws',
    bridge: server.createBridge(),
    heartbeatIntervalMs: 0,
    baseReconnectDelayMs: options.reconnectDelayMs,
  });
  const workspace = mountWorkspace(client);
  devices.push({ client, workspace });

  await client.initialize();
  await flushPromises();
  await workspace.find(testId('dev-login-btn')).trigger('click');
  await flushPromises();
  return { client, workspace };
}

/** The Thread the device has on screen. */
function shownThreadOf(client: BotsClient): string {
  const { selectedThreadId } = client.getState();
  if (selectedThreadId === null) {
    throw new Error('No Thread is on screen');
  }
  return selectedThreadId;
}

function draftOf(workspace: Workspace): string {
  return (workspace.find(testId('chat-input')).element as HTMLTextAreaElement)
    .value;
}

/** Types `text` into the composer and submits it. */
async function submit(workspace: Workspace, text: string): Promise<void> {
  await workspace.find(testId('chat-input')).setValue(text);
  await workspace.find('form').trigger('submit.prevent');
  await flushPromises();
}

/** Clicks the composer's Stop button, and lets the server's answer land. */
async function clickStop(workspace: Workspace): Promise<void> {
  await workspace.find(testId('chat-stop-btn')).trigger('click');
  await flushPromises();
}

/** Waits until `settled` holds, then lets what it started run its course. */
async function until(settled: () => void): Promise<void> {
  await vi.waitFor(settled, { timeout: 2_000, interval: 5 });
  await flushPromises();
}

describe('Stop and Reconnect Seam: Real Vue 3 UI + Real client-core over an in-memory WS channel', () => {
  it('swaps Send for Stop while a turn is going, and shows what it generates as it comes', async () => {
    const server = new FakeBotsServer();
    const { client, workspace } = await openDevice(server);
    const threadId = shownThreadOf(client);

    // Idle: there is a Send, disabled while nothing is drafted, and no Stop.
    expect(countOf(workspace, 'chat-stop-btn')).toBe(0);
    expect(workspace.find(testId('chat-send-btn')).attributes('disabled')).toBeDefined();

    await submit(workspace, 'Factor 15');
    expect(server.sentMessages()).toEqual([
      { threadId, content: 'Factor 15', clientMessageId: expect.any(String) },
    ]);
    // From its first event the turn holds the Thread: Stop takes Send's place.
    expect(textOf(workspace, 'user-message')).toBe('Factor 15');
    expect(countOf(workspace, 'chat-send-btn')).toBe(0);
    expect(workspace.find(testId('chat-stop-btn')).attributes('disabled')).toBeUndefined();

    server.think(threadId, 'Small primes only');
    server.reply(threadId, 'Three, five');
    server.startTool(threadId, 'tool-1', 'Sieve to 15');
    await flushPromises();
    expect(textOf(workspace, 'streaming-thinking')).toBe('Small primes only');
    expect(textOf(workspace, 'streaming-text')).toBe('Three, five');
    expect(textOf(workspace, 'tool-capsule')).toBe('Sieve to 15');
  });

  it('keeps what a stopped turn generated, and sends the draft typed meanwhile once it is over', async () => {
    const server = new FakeBotsServer();
    const { client, workspace } = await openDevice(server);
    const threadId = shownThreadOf(client);
    await submit(workspace, 'Factor 15');

    // A draft typed meanwhile is kept for once the turn is over, not sent.
    await submit(workspace, 'Too soon');
    expect(server.sentMessages()).toHaveLength(1);
    expect(countOf(workspace, 'user-message')).toBe(1);
    expect(draftOf(workspace)).toBe('Too soon');

    server.think(threadId, 'Small primes only');
    server.reply(threadId, 'Three, five');
    server.startTool(threadId, 'tool-1', 'Sieve to 15');
    await flushPromises();

    // Stopped in the middle of a tool call: the run named is the one stopped.
    await clickStop(workspace);
    expect(server.stops()).toEqual([{ threadId, runId: 'run-1' }]);
    expect(countOf(workspace, 'streaming-turn')).toBe(0);
    expect(countOf(workspace, 'chat-stop-btn')).toBe(0);
    // Everything generated before the stop stays on screen, as a reply of the
    // Thread, with the tool call left unfinished marked so.
    expect(textOf(workspace, 'assistant-message-text')).toBe('Three, five');
    expect(textOf(workspace, 'tool-capsule')).toBe('1 tool step stopped');

    // The composer takes input again at once, and the kept draft goes out.
    const sendButton = workspace.find(testId('chat-send-btn'));
    expect(sendButton.attributes('disabled')).toBeUndefined();
    await workspace.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(server.sentMessages().map((message) => message.content)).toEqual([
      'Factor 15',
      'Too soon',
    ]);
    expect(draftOf(workspace)).toBe('');
    expect(countOf(workspace, 'chat-stop-btn')).toBe(1);
  });

  it('catches up from its last event after a dropped connection, and the stream goes on', async () => {
    const server = new FakeBotsServer();
    const { client, workspace } = await openDevice(server, { reconnectDelayMs: 1 });
    const threadId = shownThreadOf(client);

    await submit(workspace, 'Spell it out');
    server.reply(threadId, 'Alpha ');
    await flushPromises();
    expect(streamedTextOf(workspace)).toBe('Alpha ');

    // The line drops: until it is back, nothing can be stopped.
    server.dropConnections();
    await nextTick();
    expect(client.getState().wsStatus).toBe('reconnecting');
    expect(workspace.find(testId('chat-stop-btn')).attributes('disabled')).toBeDefined();

    // The turn itself never depended on the connection: it goes on, unseen.
    server.reply(threadId, 'Beta ');
    server.reply(threadId, 'Gamma');

    // Back on line, the client asks for exactly what it missed: the events of
    // the run after the last one it applied. They are resent, then it streams on.
    await until(() =>
      expect(streamedTextOf(workspace)).toBe('Alpha Beta Gamma'),
    );
    expect(server.subscriptions()).toContainEqual({
      threadId,
      runId: 'run-1',
      afterSeq: 2,
    });
    expect(workspace.find(testId('chat-stop-btn')).attributes('disabled')).toBeUndefined();
    // Nothing was resent twice, and the prompt is not repeated either.
    expect(countOf(workspace, 'user-message')).toBe(1);

    server.reply(threadId, 'Delta');
    await flushPromises();
    expect(streamedTextOf(workspace)).toBe('Alpha Beta GammaDelta');

    server.finishRun(threadId);
    await flushPromises();
    expect(countOf(workspace, 'streaming-turn')).toBe(0);
    expect(textOf(workspace, 'assistant-message-text')).toBe('Alpha Beta GammaDelta');
  });

  it('shows a turn whole that ended while the connection was down', async () => {
    const server = new FakeBotsServer();
    const { client, workspace } = await openDevice(server, { reconnectDelayMs: 1 });
    const threadId = shownThreadOf(client);

    await submit(workspace, 'Keep going');
    server.reply(threadId, 'One ');
    await flushPromises();
    expect(streamedTextOf(workspace)).toBe('One ');

    // The turn runs to its end while nobody is connected to see it.
    server.dropConnections();
    server.reply(threadId, 'two.');
    server.finishRun(threadId);

    // Its last events are resent, so the reply lands whole rather than as a
    // turn cut short where the connection was lost.
    await until(() => expect(countOf(workspace, 'assistant-message')).toBe(1));
    expect(server.subscriptions()).toContainEqual({
      threadId,
      runId: 'run-1',
      afterSeq: 2,
    });
    expect(countOf(workspace, 'streaming-turn')).toBe(0);
    expect(countOf(workspace, 'user-message')).toBe(1);
    expect(textOf(workspace, 'assistant-message-text')).toBe('One two.');
    expect(countOf(workspace, 'chat-send-btn')).toBe(1);
  });

  it('keeps two devices of one account on the same screen', async () => {
    const server = new FakeBotsServer();
    const phone = await openDevice(server);
    const laptop = await openDevice(server);
    const threadId = shownThreadOf(phone.client);
    const both = [phone.workspace, laptop.workspace];

    // A turn asked for on one device is followed on the other.
    await submit(phone.workspace, 'From the phone');
    for (const workspace of both) {
      expect(textOf(workspace, 'user-message')).toBe('From the phone');
      expect(countOf(workspace, 'chat-stop-btn')).toBe(1);
    }

    server.reply(threadId, 'Shared reply');
    await flushPromises();
    for (const workspace of both) {
      expect(textOf(workspace, 'streaming-text')).toBe('Shared reply');
    }

    // Stopped from the other device: both keep what was generated.
    await clickStop(laptop.workspace);
    expect(server.stops()).toEqual([{ threadId, runId: 'run-1' }]);
    for (const workspace of both) {
      expect(countOf(workspace, 'streaming-turn')).toBe(0);
      expect(textOf(workspace, 'assistant-message-text')).toBe('Shared reply');
      expect(countOf(workspace, 'chat-send-btn')).toBe(1);
    }

    // A Thread made or removed on either device reaches both.
    await phone.workspace.find('aside').find(testId('new-thread-btn')).trigger('click');
    await flushPromises();
    for (const workspace of both) {
      expect(workspace.find('aside').findAll(testId('thread-item'))).toHaveLength(2);
    }
    expect(textOf(phone.workspace, 'stage-thread-title')).toBe('New Thread');

    await phone.workspace.find('aside').find(testId('delete-thread-btn')).trigger('click');
    await flushPromises();
    for (const workspace of both) {
      expect(workspace.find('aside').findAll(testId('thread-item'))).toHaveLength(1);
    }
    // The device that removed it is moved back onto a Thread that is left.
    expect(textOf(phone.workspace, 'stage-thread-title')).toBe('Welcome to Bots');
    expect(textOf(phone.workspace, 'assistant-message-text')).toBe('Shared reply');
  });
});
