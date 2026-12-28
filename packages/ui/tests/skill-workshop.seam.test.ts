import { afterEach, describe, expect, it } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createBotsClient } from '@bots/client-core';
import BotsWorkspace from '../src/components/BotsWorkspace.vue';
import { FakeBotsServer } from './support/fake-bots-server.js';

const BASE = 'http://localhost:3000';
const WS = 'ws://localhost:3000/ws';

async function settle(): Promise<void> {
  await flushPromises();
  await flushPromises();
}

describe('Skill Workshop workspace entry points & end-to-end flow (#227)', () => {
  const mounted: Array<{ unmount: () => void; client: ReturnType<typeof createBotsClient> }> = [];

  afterEach(() => {
    while (mounted.length > 0) {
      const item = mounted.pop()!;
      item.unmount();
      item.client.dispose();
    }
    document.body.innerHTML = '';
  });

  async function openWorkspace(server: FakeBotsServer) {
    const client = createBotsClient({
      baseUrl: BASE,
      wsUrl: WS,
      bridge: server.createBridge(),
      heartbeatIntervalMs: 0,
    });
    const wrapper = mount(BotsWorkspace, {
      props: { client },
      attachTo: document.body,
    });
    mounted.push({ unmount: () => wrapper.unmount(), client });
    await client.initialize();
    await settle();
    await wrapper.get('[data-testid="dev-login-btn"]').trigger('click');
    await settle();
    return { client, wrapper };
  }

  it('disables Save as Skill on empty session and while first turn is in flight, then enables on completion and saves with multi-Bot mount', async () => {
    const server = new FakeBotsServer();
    const helperBot = server.addBot({ id: 'bot-helper', name: 'Helper Bot' });
    const { client, wrapper } = await openWorkspace(server);

    const topbarBtn = wrapper.find('[data-testid="topbar-save-skill-btn"]');
    expect(topbarBtn.exists()).toBe(true);
    expect((topbarBtn.element as HTMLButtonElement).disabled).toBe(true);

    // ProfileDrawer entry point is also disabled when empty
    await wrapper.find('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await settle();
    const profileBtn = wrapper.find('[data-testid="profile-save-skill-btn"]');
    expect(profileBtn.exists()).toBe(true);
    expect((profileBtn.element as HTMLButtonElement).disabled).toBe(true);

    // Start first turn (still in flight) -> must stay disabled
    await client.sendMessage('bot-prime', 'Teach me how to deploy');
    await settle();
    expect((topbarBtn.element as HTMLButtonElement).disabled).toBe(true);
    expect((profileBtn.element as HTMLButtonElement).disabled).toBe(true);

    // Complete first turn -> entry points enable
    server.reply('bot-prime', 'Run pnpm check then deploy.');
    server.finishRun('bot-prime');
    await settle();
    expect((topbarBtn.element as HTMLButtonElement).disabled).toBe(false);
    expect((profileBtn.element as HTMLButtonElement).disabled).toBe(false);

    // Click "存为技能" in AppTopBar -> opens SkillWorkshopModal and loads draft
    await topbarBtn.trigger('click');
    await settle();
    const modal = document.body.querySelector('[data-testid="skill-workshop-modal"]');
    expect(modal).not.toBeNull();

    const nameInput = document.body.querySelector<HTMLInputElement>('[data-testid="skill-workshop-name"]')!;
    expect(nameInput.value).toBe('Drafted Workflow');
    nameInput.value = 'Release Playbook';
    nameInput.dispatchEvent(new Event('input'));

    // Default mounts current Bot; also select Helper Bot
    const primeBox = document.body.querySelector<HTMLInputElement>('[data-testid="skill-workshop-bot-bot-prime"]')!;
    const helperBox = document.body.querySelector<HTMLInputElement>('[data-testid="skill-workshop-bot-bot-helper"]')!;
    expect(primeBox.checked).toBe(true);
    expect(helperBox.checked).toBe(false);
    helperBox.checked = true;
    helperBox.dispatchEvent(new Event('change'));
    await settle();

    // Save via skills.create
    document.body.querySelector<HTMLButtonElement>('[data-testid="skill-workshop-save"]')!.click();
    await settle();

    // Modal closes and server has the skill mounted on both Bots
    expect(document.body.querySelector('[data-testid="skill-workshop-modal"]')).toBeNull();
    expect(server.currentSkills()).toHaveLength(1);
    expect(server.currentSkills()[0]!.name).toBe('Release Playbook');
    expect(server.currentSkills()[0]!.mountedBotIds).toEqual(
      expect.arrayContaining(['bot-prime', helperBot.id]),
    );

    // Re-open ProfileDrawer -> immediately reflects the newly mounted skill via skills.updated / bots.updated
    await wrapper.find('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await settle();
    expect(wrapper.find('[data-testid="profile-drawer-skills-count"]').text()).toBe('1');
    expect(wrapper.text()).toContain('Release Playbook');
  });

  it('supports ProfileDrawer entry point in archived Group mode with non-archived member Bots pre-selected', async () => {
    const server = new FakeBotsServer();
    const activeMember = server.addBot({ id: 'bot-active', name: 'Active Reviewer' });
    const archivedMember = server.addBot({
      id: 'bot-archived',
      name: 'Retired Reviewer',
      archivedAt: '2026-01-02T00:00:00.000Z',
    });
    const group = server.addGroup({
      id: 'group-release',
      name: 'Release Group',
      memberBotIds: ['bot-prime', activeMember.id, archivedMember.id],
      archivedAt: '2026-01-03T00:00:00.000Z',
    });
    server.seedMessages(group.id, [
      {
        id: 'g-1',
        role: 'user',
        content: 'Coordinate release checklist',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: 'g-2',
        role: 'assistant',
        senderBotId: activeMember.id,
        content: 'Checklist verified.',
        createdAt: '2026-01-01T00:00:01.000Z',
      },
    ]);

    const { client, wrapper } = await openWorkspace(server);
    await client.selectSession(group.id);
    await settle();

    // Open ProfileDrawer in Group mode
    await wrapper.find('[data-testid="open-profile-drawer-btn"]').trigger('click');
    await settle();

    const groupSaveBtn = wrapper.find('[data-testid="group-drawer-save-skill-btn"]');
    expect(groupSaveBtn.exists()).toBe(true);
    expect((groupSaveBtn.element as HTMLButtonElement).disabled).toBe(false);

    await groupSaveBtn.trigger('click');
    await settle();

    // Modal opens, archived member is hidden, active members are pre-selected
    expect(document.body.querySelector('[data-testid="skill-workshop-modal"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="skill-workshop-bot-bot-archived"]')).toBeNull();
    expect(
      document.body.querySelector<HTMLInputElement>('[data-testid="skill-workshop-bot-bot-prime"]')?.checked,
    ).toBe(true);
    expect(
      document.body.querySelector<HTMLInputElement>('[data-testid="skill-workshop-bot-bot-active"]')?.checked,
    ).toBe(true);

    document.body.querySelector<HTMLButtonElement>('[data-testid="skill-workshop-save"]')!.click();
    await settle();
    expect(server.currentSkills()).toHaveLength(1);
    expect(server.currentSkills()[0]!.mountedBotIds).toEqual(
      expect.arrayContaining(['bot-prime', activeMember.id]),
    );
  });
});
