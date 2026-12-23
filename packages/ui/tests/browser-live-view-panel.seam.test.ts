// @vitest-environment jsdom
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import BrowserLiveViewPanel from '../src/components/BrowserLiveViewPanel.vue';
import ExecutionApprovalCard from '../src/components/ExecutionApprovalCard.vue';

describe('BrowserLiveViewPanel', () => {
  it('renders streaming JPEG frame with page title and emits close', async () => {
    const wrapper = mount(BrowserLiveViewPanel, {
      props: {
        status: 'streaming',
        frameUrl: 'blob:http://localhost/frame-1',
        pageUrl: 'https://example.com/login',
        pageTitle: 'Example Login',
      },
    });

    const img = wrapper.find('[data-testid="browser-live-frame-img"]');
    expect(img.exists()).toBe(true);
    expect(img.attributes('src')).toBe('blob:http://localhost/frame-1');
    expect(wrapper.find('[data-testid="browser-live-url"]').text()).toBe(
      'Example Login',
    );
    expect(wrapper.find('[data-testid="browser-live-status"]').text()).toContain(
      '实时画面（接管中）',
    );

    await wrapper.find('[data-testid="browser-live-close-btn"]').trigger('click');
    expect(wrapper.emitted('close')).toHaveLength(1);
  });

  it('renders fallback banner and static screenshot JPEG when degraded', () => {
    const wrapper = mount(BrowserLiveViewPanel, {
      props: {
        status: 'fallback',
        frameUrl: 'data:image/jpeg;base64,/9j/4AAQ',
        pageUrl: 'https://example.com/fallback',
        pageTitle: 'Fallback',
        reason: 'Streaming failed',
      },
    });

    expect(
      wrapper.find('[data-testid="browser-live-fallback-banner"]').text(),
    ).toContain('Streaming failed');
    expect(
      wrapper.find('[data-testid="browser-live-frame-img"]').attributes('src'),
    ).toBe('data:image/jpeg;base64,/9j/4AAQ');
  });

  it('renders explicit unavailable state when streaming and fallback fail', () => {
    const wrapper = mount(BrowserLiveViewPanel, {
      props: {
        status: 'unavailable',
        reason: 'Sandbox unavailable',
      },
    });

    expect(wrapper.find('[data-testid="browser-live-frame-img"]').exists()).toBe(
      false,
    );
    expect(
      wrapper.find('[data-testid="browser-live-unavailable"]').text(),
    ).toContain('Sandbox unavailable');
  });

  it('toggles mode between takeover and view and forwards scaled pointer/key input only in takeover mode', async () => {
    const frameMeta = {
      seq: 1,
      timestampMs: 1_700_000_000_000,
      width: 1280,
      height: 720,
      offsetTop: 0,
      pageScaleFactor: 1,
      deviceWidth: 1280,
      deviceHeight: 720,
      url: 'https://example.com/login',
      title: 'Example Login',
      tabId: 'tab-1',
      mode: 'takeover' as const,
      jpegByteLength: 10,
    };

    const wrapper = mount(BrowserLiveViewPanel, {
      props: {
        status: 'streaming',
        mode: 'takeover',
        frameUrl: 'blob:http://localhost/frame-1',
        frameMeta,
      },
    });

    expect(wrapper.find('[data-testid="browser-live-status"]').text()).toContain(
      '接管中',
    );

    const img = wrapper.find('[data-testid="browser-live-frame-img"]');
    (img.element as HTMLImageElement).getBoundingClientRect = () =>
      ({
        left: 0,
        top: 0,
        width: 640,
        height: 360,
        right: 640,
        bottom: 360,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;

    await img.trigger('mousedown', { clientX: 320, clientY: 180, button: 0 });
    await wrapper
      .find('[data-testid="browser-live-stage"]')
      .trigger('keydown', { key: 'a', code: 'KeyA' });

    expect(wrapper.emitted('input')).toEqual([
      [
        {
          type: 'input_mouse',
          event: 'down',
          x: 640,
          y: 360,
          button: 'left',
          clickCount: 1,
          modifiers: 0,
        },
      ],
      [
        {
          type: 'input_key',
          event: 'keyDown',
          key: 'a',
          code: 'KeyA',
          text: 'a',
          modifiers: 0,
        },
      ],
    ]);

    await wrapper.find('[data-testid="browser-live-mode-toggle"]').trigger('click');
    expect(wrapper.emitted('setMode')).toEqual([['view']]);

    await wrapper.setProps({ mode: 'view' });
    expect(wrapper.find('[data-testid="browser-live-status"]').text()).toContain(
      '只读',
    );
    await img.trigger('mousedown', { clientX: 100, clientY: 100, button: 0 });
    expect(wrapper.emitted('input')).toHaveLength(2);
  });
});

describe('ExecutionApprovalCard human_handoff live view trigger', () => {
  it('shows open live view button for human_handoff and emits openLiveView', async () => {
    const wrapper = mount(ExecutionApprovalCard, {
      props: {
        toolCalls: [
          {
            id: 'tc-1',
            name: 'browser_request_handoff',
            summary: 'Complete CAPTCHA',
            status: 'awaiting_approval',
            approval: {
              approvalId: 'apr-1',
              category: 'human_handoff',
              summary: 'Complete CAPTCHA',
              machineId: 'cloud-sandbox',
              machineLabel: 'Cloud Sandbox',
              toolName: 'browser_request_handoff',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
          },
        ],
      },
    });

    const btn = wrapper.find('[data-testid="approval-open-live-view"]');
    expect(btn.exists()).toBe(true);
    await btn.trigger('click');
    expect(wrapper.emitted('openLiveView')).toEqual([[{ approvalId: 'apr-1' }]]);
  });

  it('hides open live view button for non-handoff approvals', () => {
    const wrapper = mount(ExecutionApprovalCard, {
      props: {
        toolCalls: [
          {
            id: 'tc-2',
            name: 'shell_exec',
            summary: 'rm -rf tmp',
            status: 'awaiting_approval',
            approval: {
              approvalId: 'apr-2',
              category: 'shell',
              summary: 'rm -rf tmp',
              machineId: 'local-mac',
              machineLabel: 'Local Mac',
              toolName: 'shell_exec',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
          },
        ],
      },
    });

    expect(wrapper.find('[data-testid="approval-open-live-view"]').exists()).toBe(
      false,
    );
  });
});
