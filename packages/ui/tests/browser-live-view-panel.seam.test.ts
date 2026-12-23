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
      '实时画面',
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
