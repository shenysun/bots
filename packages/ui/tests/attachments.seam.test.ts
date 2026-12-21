import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBotsClient, type BotsClient } from '@bots/client-core';
import type { AttachmentDto } from '@bots/protocol';
import { BotsWorkspace } from '../src/index.js';
import {
  createAttachmentUiHarness,
  type AttachmentHarnessOptions,
} from './support/attachment-ui-harness.js';

function attachFilesToInput(inputEl: HTMLInputElement, files: File[]): void {
  Object.defineProperty(inputEl, 'files', {
    configurable: true,
    value: files,
  });
  inputEl.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('BotsWorkspace attachments seam (Web + Desktop shared)', () => {
  const activeClients: BotsClient[] = [];
  const activeWrappers: VueWrapper[] = [];
  const createdObjectUrls: string[] = [];
  const revokedObjectUrls: string[] = [];
  let objectUrlSeq = 0;

  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    createdObjectUrls.length = 0;
    revokedObjectUrls.length = 0;
    objectUrlSeq = 0;
    URL.createObjectURL = vi.fn(() => {
      objectUrlSeq += 1;
      const url = `blob:test-object-${objectUrlSeq}`;
      createdObjectUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedObjectUrls.push(String(url));
    });
  });

  afterEach(() => {
    for (const w of activeWrappers.splice(0)) {
      w.unmount();
    }
    for (const c of activeClients.splice(0)) {
      c.dispose();
    }
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
  });

  async function mountWorkspace(options?: AttachmentHarnessOptions) {
    const harness = createAttachmentUiHarness(options);
    const client = createBotsClient({
      baseUrl: 'http://bots.test',
      wsUrl: 'ws://bots.test/ws',
      bridge: harness.bridge,
    });
    activeClients.push(client);
    const wrapper = mount(BotsWorkspace, {
      props: { client },
      attachTo: document.body,
    });
    activeWrappers.push(wrapper);
    await client.initialize();
    await flushPromises();
    return { harness, client, wrapper };
  }

  it('supports file picker upload, pending preview strip with progress/remove, send gating while uploading, and attachment-only send in 1v1 Thread', async () => {
    const { harness, wrapper } = await mountWorkspace({ deferUploads: true });

    const fileInput = wrapper.get('[data-testid="attachment-file-input"]');
    const imgFile = new File([new Uint8Array(2048)], 'diagram.png', {
      type: 'image/png',
    });
    const pdfFile = new File([new Uint8Array(4096)], 'report.pdf', {
      type: 'application/pdf',
    });

    attachFilesToInput(fileInput.element as HTMLInputElement, [imgFile, pdfFile]);
    await flushPromises();

    // Pending preview strip shows both items in uploading state
    const items = wrapper.findAll('[data-testid="pending-attachment-item"]');
    expect(items).toHaveLength(2);
    expect(wrapper.text()).toContain('diagram.png');
    expect(wrapper.text()).toContain('report.pdf');
    expect(
      wrapper.find('[data-testid="pending-attachment-thumb"]').attributes('src'),
    ).toMatch(/^blob:test-object-/);
    expect(
      wrapper.findAll('[data-testid="pending-attachment-progress"]'),
    ).toHaveLength(2);

    // Send button must remain disabled while uploads are still in flight
    const sendBtn = wrapper.get('[data-testid="chat-send-btn"]');
    expect((sendBtn.element as HTMLButtonElement).disabled).toBe(true);

    // Resolve both uploads
    harness.uploadRequests[0]!.deferred.resolve(
      harness.makeAttachmentResponse(imgFile),
    );
    harness.uploadRequests[1]!.deferred.resolve(
      harness.makeAttachmentResponse(pdfFile),
    );
    await flushPromises();

    // Remove the second pending attachment (report.pdf)
    const removeButtons = wrapper.findAll(
      '[data-testid="pending-attachment-remove"]',
    );
    expect(removeButtons).toHaveLength(2);
    await removeButtons[1]!.trigger('click');
    await flushPromises();
    expect(
      wrapper.findAll('[data-testid="pending-attachment-item"]'),
    ).toHaveLength(1);

    // With empty textarea and 1 ready attachment, send button is enabled (attachment-only send)
    expect((sendBtn.element as HTMLButtonElement).disabled).toBe(false);

    await wrapper.get('form').trigger('submit');
    await flushPromises();

    expect(harness.sentPayloads).toHaveLength(1);
    expect(harness.sentPayloads[0]).toMatchObject({
      sessionId: 'bot-prime',
      content: '',
      attachmentIds: ['att-1'],
    });

    // Pending strip is cleared and local preview blob URL was revoked
    expect(
      wrapper.findAll('[data-testid="pending-attachment-item"]'),
    ).toHaveLength(0);
    expect(revokedObjectUrls.length).toBeGreaterThanOrEqual(1);
  });

  it('supports drag-and-drop overlay, clipboard paste screenshot, and attachment-only send in Group chat', async () => {
    const { harness, client, wrapper } = await mountWorkspace();

    // Switch to Group session
    await client.selectSession('group-design');
    await flushPromises();

    // Drag enter highlights overlay
    const dropzone = wrapper.get('[data-testid="chat-composer-dropzone"]');
    const dragEnterEvent = new Event('dragenter', {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(dragEnterEvent, 'dataTransfer', {
      value: { files: [] },
    });
    dropzone.element.dispatchEvent(dragEnterEvent);
    await flushPromises();
    expect(
      wrapper.find('[data-testid="composer-drop-overlay"]').exists(),
    ).toBe(true);

    // Drop a CSV file
    const csvFile = new File(['a,b\n1,2'], 'metrics.csv', { type: 'text/csv' });
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: { files: [csvFile] },
    });
    dropzone.element.dispatchEvent(dropEvent);
    await flushPromises();
    expect(
      wrapper.find('[data-testid="composer-drop-overlay"]').exists(),
    ).toBe(false);

    // Paste a screenshot image into textarea
    const pasteFile = new File([new Uint8Array(1024)], 'clipboard.png', {
      type: 'image/png',
    });
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        files: [pasteFile],
        items: [{ kind: 'file', getAsFile: () => pasteFile }],
      },
    });
    wrapper.get('[data-testid="chat-input"]').element.dispatchEvent(pasteEvent);
    await flushPromises();

    expect(
      wrapper.findAll('[data-testid="pending-attachment-item"]'),
    ).toHaveLength(2);
    expect(harness.uploadRequests).toHaveLength(2);

    // Send attachment-only message in Group chat
    await wrapper.get('form').trigger('submit');
    await flushPromises();

    expect(harness.sentPayloads).toHaveLength(1);
    expect(harness.sentPayloads[0]).toMatchObject({
      sessionId: 'group-design',
      content: '',
      attachmentIds: ['att-1', 'att-2'],
    });
  });

  it('shows clear Chinese validation errors for >20MB image, >100MB file, >10 files, and supports retry after server upload failure', async () => {
    const { harness, wrapper } = await mountWorkspace();
    const fileInput = wrapper.get('[data-testid="attachment-file-input"]');

    // 1. Oversized image (> 20 MiB) & oversized file (> 100 MiB)
    const bigImg = new File(['x'], 'huge.png', { type: 'image/png' });
    Object.defineProperty(bigImg, 'size', { value: 21 * 1024 * 1024 });
    const bigZip = new File(['x'], 'archive.zip', { type: 'application/zip' });
    Object.defineProperty(bigZip, 'size', { value: 101 * 1024 * 1024 });

    attachFilesToInput(fileInput.element as HTMLInputElement, [bigImg, bigZip]);
    await flushPromises();

    expect(harness.uploadRequests).toHaveLength(0);
    const errors = wrapper.findAll('[data-testid="pending-attachment-error"]');
    expect(errors).toHaveLength(2);
    expect(errors[0]!.text()).toContain('20 MB');
    expect(errors[1]!.text()).toContain('100 MB');
    expect(
      wrapper.findAll('[data-testid="pending-attachment-retry"]'),
    ).toHaveLength(0);

    // Remove both invalid items
    for (const btn of wrapper.findAll(
      '[data-testid="pending-attachment-remove"]',
    )) {
      await btn.trigger('click');
    }
    await flushPromises();

    // 2. Server upload failure + retry
    harness.setNextUploadFailure(500, 'INTERNAL_ERROR', '存储服务暂时不可用');
    const retryFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    attachFilesToInput(fileInput.element as HTMLInputElement, [retryFile]);
    await flushPromises();

    expect(
      wrapper.get('[data-testid="pending-attachment-error"]').text(),
    ).toContain('存储服务暂时不可用');
    await wrapper.get('[data-testid="pending-attachment-retry"]').trigger('click');
    await flushPromises();

    expect(
      wrapper.find('[data-testid="pending-attachment-error"]').exists(),
    ).toBe(false);
    expect(
      wrapper.get('[data-testid="pending-attachment-item"]').attributes('data-status'),
    ).toBe('ready');

    // 3. Exceeding 10 attachments per message shows notice and caps at 10
    const tenMore = Array.from(
      { length: 10 },
      (_, idx) => new File([`doc-${idx}`], `doc-${idx}.txt`, { type: 'text/plain' }),
    );
    attachFilesToInput(fileInput.element as HTMLInputElement, tenMore);
    await flushPromises();

    expect(
      wrapper.findAll('[data-testid="pending-attachment-item"]'),
    ).toHaveLength(10);
    expect(
      wrapper.get('[data-testid="attachment-limit-notice"]').text(),
    ).toContain('最多添加 10 个附件');
  });

  it('renders authenticated image grid, fullscreen lightbox (ESC/backdrop close + download), and file card download in Bearer mode without leaking object URLs', async () => {
    const { harness, wrapper } = await mountWorkspace({
      bearerToken: 'desktop-token-123',
    });

    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    const fileInput = wrapper.get('[data-testid="attachment-file-input"]');
    const imgFile = new File([new Uint8Array(3072)], 'wireframe.png', {
      type: 'image/png',
    });
    const pdfFile = new File([new Uint8Array(8192)], 'spec.pdf', {
      type: 'application/pdf',
    });

    attachFilesToInput(fileInput.element as HTMLInputElement, [imgFile, pdfFile]);
    await flushPromises();

    expect(harness.uploadRequests[0]!.authHeader).toBe('Bearer desktop-token-123');
    expect(harness.uploadRequests[1]!.authHeader).toBe('Bearer desktop-token-123');

    await wrapper
      .get('[data-testid="chat-input"]')
      .setValue('请看原型图和需求文档');
    await wrapper.get('form').trigger('submit');
    await flushPromises();

    const userBubble = wrapper.get('[data-testid="user-message"]');
    expect(userBubble.text()).toContain('请看原型图和需求文档');
    expect(userBubble.text()).toContain('spec.pdf');
    expect(userBubble.text()).toContain('PDF');

    const imgBtn = userBubble.get('[data-testid="message-attachment-image"]');
    const renderedImg = imgBtn.get('img');
    expect(renderedImg.attributes('src')).toMatch(/^blob:test-object-/);
    expect(harness.fetchBlobRequests[0]).toMatchObject({
      url: 'http://bots.test/api/attachments/att-1',
      authHeader: 'Bearer desktop-token-123',
    });

    // Open fullscreen lightbox
    await imgBtn.trigger('click');
    await flushPromises();

    const lightbox = document.body.querySelector(
      '[data-testid="image-lightbox"]',
    );
    expect(lightbox).not.toBeNull();
    const lightboxImg = lightbox!.querySelector(
      '[data-testid="lightbox-image"]',
    ) as HTMLImageElement | null;
    expect(lightboxImg?.getAttribute('src')).toMatch(/^blob:test-object-/);

    // Download original from lightbox
    const downloadBtn = lightbox!.querySelector(
      '[data-testid="lightbox-download-btn"]',
    ) as HTMLButtonElement;
    downloadBtn.click();
    await flushPromises();
    expect(clickSpy).toHaveBeenCalledTimes(1);

    // Press Escape -> closes lightbox
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await flushPromises();
    expect(
      document.body.querySelector('[data-testid="image-lightbox"]'),
    ).toBeNull();

    // Re-open lightbox -> backdrop click closes it
    await imgBtn.trigger('click');
    await flushPromises();
    const reopened = document.body.querySelector(
      '[data-testid="image-lightbox"]',
    ) as HTMLElement;
    expect(reopened).not.toBeNull();
    reopened.click();
    await flushPromises();
    expect(
      document.body.querySelector('[data-testid="image-lightbox"]'),
    ).toBeNull();

    // Click file card -> fetches PDF blob with Bearer token and triggers download
    const fileCard = userBubble.get('[data-testid="message-attachment-file"]');
    await fileCard.trigger('click');
    await flushPromises();

    expect(
      harness.fetchBlobRequests.some(
        (r) =>
          r.url === 'http://bots.test/api/attachments/att-2' &&
          r.authHeader === 'Bearer desktop-token-123',
      ),
    ).toBe(true);
    expect(clickSpy).toHaveBeenCalledTimes(2);

    // Unmount revokes the loaded image object URL
    const imageObjectUrl = renderedImg.attributes('src')!;
    wrapper.unmount();
    await flushPromises();
    expect(revokedObjectUrls).toContain(imageObjectUrl);
  });

  it('syncs attachment messages in real time from cross-device WS broadcasts in both Thread and Group', async () => {
    const { harness, client, wrapper } = await mountWorkspace();

    const syncedImg: AttachmentDto = {
      id: 'att-remote-img',
      filename: 'mobile-shot.jpg',
      mimeType: 'image/jpeg',
      kind: 'image',
      sizeBytes: 25600,
      url: '/api/attachments/att-remote-img',
      createdAt: '2026-04-01T10:05:00.000Z',
    };
    const syncedFile: AttachmentDto = {
      id: 'att-remote-doc',
      filename: 'budget.xlsx',
      mimeType:
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      kind: 'file',
      sizeBytes: 51200,
      url: '/api/attachments/att-remote-doc',
      createdAt: '2026-04-01T10:05:00.000Z',
    };
    harness.attachmentBlobsById.set(syncedImg.id, {
      bytes: new Uint8Array([0xff, 0xd8, 0xff]),
      mimeType: 'image/jpeg',
    });
    harness.attachmentBlobsById.set(syncedFile.id, {
      bytes: new Uint8Array([80, 75, 3, 4]),
      mimeType: syncedFile.mimeType,
    });

    const socket = harness.getSocket()!;

    // 1. Cross-device broadcast on 1v1 Thread (attachment-only, empty content)
    socket.emitEvent(
      'chat.run.started',
      {
        runId: 'remote-run-1',
        sessionId: 'bot-prime',
        botId: 'bot-prime',
        userMessage: {
          id: 'remote-u-1',
          role: 'user',
          content: '',
          attachments: [syncedImg],
          createdAt: '2026-04-01T10:05:00.000Z',
        },
      },
      true,
    );
    socket.emitEvent(
      'chat.run.completed',
      {
        runId: 'remote-run-1',
        sessionId: 'bot-prime',
        message: {
          id: 'remote-a-1',
          role: 'assistant',
          content: '看到了你的手机截图。',
          createdAt: '2026-04-01T10:05:01.000Z',
        },
      },
      true,
    );
    await flushPromises();

    expect(
      wrapper.findAll('[data-testid="message-attachment-image"]'),
    ).toHaveLength(1);

    // 2. Switch to Group and receive cross-device broadcast with file attachment
    await client.selectSession('group-design');
    await flushPromises();

    socket.emitEvent(
      'chat.run.started',
      {
        runId: 'remote-run-2',
        sessionId: 'group-design',
        botId: 'bot-coder',
        userMessage: {
          id: 'remote-u-2',
          role: 'user',
          content: '同步一下预算表',
          attachments: [syncedFile],
          createdAt: '2026-04-01T10:06:00.000Z',
        },
      },
      true,
    );
    socket.emitEvent(
      'chat.run.completed',
      {
        runId: 'remote-run-2',
        sessionId: 'group-design',
        message: {
          id: 'remote-a-2',
          role: 'assistant',
          senderBotId: 'bot-coder',
          content: '已收到预算表。',
          createdAt: '2026-04-01T10:06:01.000Z',
        },
      },
      true,
    );
    await flushPromises();

    const groupFileCards = wrapper.findAll(
      '[data-testid="message-attachment-file"]',
    );
    expect(groupFileCards).toHaveLength(1);
    expect(groupFileCards[0]!.text()).toContain('budget.xlsx');
    expect(groupFileCards[0]!.text()).toContain('XLSX');
  });
});
