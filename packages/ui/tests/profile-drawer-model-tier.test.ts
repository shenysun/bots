import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import type { BotDto, GroupDto, ModelTier } from '@bots/protocol';
import ProfileDrawer from '../src/components/ProfileDrawer.vue';

function makeBot(modelTier: ModelTier | null | undefined): BotDto {
  const now = new Date().toISOString();
  return {
    id: 'bot-1',
    userId: 'user-1',
    name: 'Prime',
    description: 'Test Bot',
    avatar: 'sparkles',
    systemPrompt: 'You are helpful.',
    memoryNotes: '',
    executionEnabled: true,
    webSearchEnabled: true,
    targetPreference: 'auto',
    modelTier,
    skillIds: [],
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  };
}

describe('ProfileDrawer model tier badge', () => {
  const cases: Array<[ModelTier | null | undefined, string]> = [
    [null, 'Default'],
    [undefined, 'Default'],
    ['fast', 'Fast'],
    ['balanced', 'Balanced'],
    ['deep', 'Deep'],
  ];

  it.each(cases)(
    'renders read-only badge %s -> %s in Bot mode with zero form controls',
    (modelTier, expectedLabel) => {
      const wrapper = mount(ProfileDrawer, {
        props: {
          bot: makeBot(modelTier),
          open: true,
          executionTargetStatus: { kind: 'cloud_sandbox', label: 'Cloud Sandbox', status: 'ready' },
        },
      });

      const caps = wrapper.get('[data-testid="profile-drawer-capabilities"]');
      const badge = caps.get('[data-testid="capability-model-tier"]');
      expect(badge.text()).toContain(expectedLabel);
      expect(wrapper.findAll('input, select, textarea')).toHaveLength(0);
    },
  );

  it('does not render model tier badge in Group mode', () => {
    const now = new Date().toISOString();
    const group: GroupDto = {
      id: 'group-1',
      userId: 'user-1',
      name: 'Design Team',
      description: 'Multi-bot group',
      memberBotIds: ['bot-1'],
      createdAt: now,
      updatedAt: now,
    };
    const wrapper = mount(ProfileDrawer, {
      props: {
        bot: makeBot('deep'),
        group,
        groupMembers: [makeBot('deep')],
        open: true,
        executionTargetStatus: { kind: 'cloud_sandbox', label: 'Cloud Sandbox', status: 'ready' },
      },
    });

    expect(wrapper.find('[data-testid="capability-model-tier"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="profile-drawer-capabilities"]').exists()).toBe(false);
  });
});
