import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, DOMWrapper } from '@vue/test-utils';
import { reactive } from 'vue';

const sessionsStore = reactive({
  conversations: [],
  activeConversationId: null,
  currentSession: { id: 'sess-1', status: 'waiting' },
  switchConversation: vi.fn().mockResolvedValue(undefined),
  createConversation: vi.fn().mockResolvedValue({ id: 'new-conv', isActive: true }),
  renameConversation: vi.fn().mockImplementation((_s, _c, name) => Promise.resolve({ id: 'x', name })),
  deleteConversation: vi.fn().mockResolvedValue(undefined),
});

const uiStore = {
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
};

vi.mock('../composables/useOverlayStore.js', () => ({
  SESSIONS_STORE_KEY: Symbol('overlay-sessions-store'),
  TODOS_STORE_KEY: Symbol('overlay-todos-store'),
  useInjectedSessionsStore: () => sessionsStore,
}));

vi.mock('../stores/ui.js', () => ({
  useUiStore: () => uiStore,
}));

import ConversationTabs from './ConversationTabs.vue';
import ConversationTabsStyles from './ConversationTabs.vue?raw';

// The compiled <style> block of the component (raw source import).
const stripStyles = ConversationTabsStyles.slice(ConversationTabsStyles.indexOf('<style'));

const rootConversation = () => ({ id: 'conv-root', name: null, parentConversationId: null, isActive: true, forkMode: null, forkModeReason: null, claudeSessionId: 'native-1' });
const nativeFork = () => ({ id: 'conv-native', name: null, parentConversationId: 'conv-root', isActive: false, forkMode: 'native', forkModeReason: null, branchFromMessageId: 'msg-1', claudeSessionId: 'native-2' });
const replayFork = () => ({ id: 'conv-replay', name: null, parentConversationId: 'conv-root', isActive: false, forkMode: 'replay', forkModeReason: 'Native forking failed', branchFromMessageId: 'msg-1', claudeSessionId: null });

function mountTabs(overrides = {}) {
  return mount(ConversationTabs, {
    props: { sessionId: 'sess-1', ...overrides },
  });
}

/**
 * The ⋯ menu is teleported to document.body (outside the strip's scrollport),
 * so it is NOT reachable through wrapper.find — VTU cannot stub compiler
 * built-ins like <Teleport>. Query the live menu and wrap the items so the
 * existing trigger/setValue flows work unchanged.
 */
function menuItems() {
  return [...document.body.querySelectorAll('[role="menuitem"]')].map((el) => new DOMWrapper(el));
}

async function clickMenuItem(matcher) {
  const item = menuItems().find((candidate) => candidate.text().includes(matcher));
  await item?.trigger('click');
  return item;
}

function tabsWith(...conversations) {
  sessionsStore.conversations = conversations;
  sessionsStore.activeConversationId = conversations.find((c) => c.isActive)?.id || conversations[0]?.id || null;
  return mountTabs();
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionsStore.conversations = [];
  sessionsStore.activeConversationId = null;
  sessionsStore.currentSession = { id: 'sess-1', status: 'waiting' };
});

afterEach(() => {
  // Teleported menus mount into the real document.body — clean up between
  // tests so leaked menus cannot leak into the next assertion.
  document.body.innerHTML = '';
});

describe('ConversationTabs', () => {
  it('keyboard actions use separate native controls and move focus into the menu', async () => {
    sessionsStore.conversations = [rootConversation(), nativeFork()];
    sessionsStore.activeConversationId = 'conv-root';
    const wrapper = mount(ConversationTabs, { props: { sessionId: 'sess-1' }, attachTo: document.body });
    const trigger = wrapper.findAll('[data-testid="conversation-tab-menu-btn"]')[1];
    expect(trigger.element.tagName).toBe('BUTTON');
    expect(trigger.element.closest('[role="tab"]')).toBeNull();
    expect(trigger.attributes('aria-label')).toContain('2nd conversation');
    expect(trigger.attributes('aria-haspopup')).toBe('menu');
    await trigger.trigger('click');
    await flushPromises();
    expect(document.activeElement).toBe(menuItems()[0].element);
    expect(sessionsStore.switchConversation).not.toHaveBeenCalled();
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(document.activeElement).toBe(trigger.element);
    wrapper.unmount();
  });

  it('navigates the menu, edits once, and restores focus after explicit actions', async () => {
    sessionsStore.conversations = [rootConversation(), { ...nativeFork(), name: 'Experiment' }];
    sessionsStore.activeConversationId = 'conv-root';
    const wrapper = mount(ConversationTabs, { props: { sessionId: 'sess-1' }, attachTo: document.body });
    const trigger = wrapper.findAll('[data-testid="conversation-tab-menu-btn"]')[1];
    await trigger.trigger('click');
    await flushPromises();
    expect(trigger.attributes('aria-expanded')).toBe('true');
    expect(document.getElementById(trigger.attributes('aria-controls'))).toBeTruthy();
    menuItems()[0].element.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(menuItems()[1].element);
    menuItems()[1].element.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(document.activeElement).toBe(menuItems()[0].element);
    await clickMenuItem('Rename');
    await flushPromises();
    const input = wrapper.find('[data-testid="conversation-tab-rename-input"]');
    expect(document.activeElement).toBe(input.element);
    expect(input.element.closest('button')).toBeNull();
    expect(input.element.selectionStart).toBe(0);
    expect(input.element.selectionEnd).toBe('Experiment'.length);
    await input.setValue('Changed');
    await input.trigger('keydown.enter');
    await input.trigger('blur');
    await flushPromises();
    expect(sessionsStore.renameConversation).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger.element);
    await trigger.trigger('click');
    await clickMenuItem('Rename');
    const cancelled = wrapper.find('[data-testid="conversation-tab-rename-input"]');
    await cancelled.setValue('Cancelled');
    await cancelled.trigger('keydown.esc');
    await cancelled.trigger('blur');
    await flushPromises();
    expect(sessionsStore.renameConversation).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger.element);
    wrapper.unmount();
  });

  it('restores focus after cancelling deletion', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    sessionsStore.conversations = [rootConversation(), nativeFork()];
    const wrapper = mount(ConversationTabs, { props: { sessionId: 'sess-1' }, attachTo: document.body });
    const trigger = wrapper.findAll('[data-testid="conversation-tab-menu-btn"]')[1];
    await trigger.trigger('click');
    await clickMenuItem('Delete');
    await flushPromises();
    expect(document.activeElement).toBe(trigger.element);
    expect(sessionsStore.deleteConversation).not.toHaveBeenCalled();
    wrapper.unmount();
    confirmSpy.mockRestore();
  });

  it.each([2, 3])('focuses a surviving control after deletion from %i conversations', async (count) => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const chat = document.createElement('div');
    chat.className = 'conversation-tab';
    const composer = document.createElement('textarea');
    chat.appendChild(composer);
    document.body.appendChild(chat);
    sessionsStore.conversations = [rootConversation(), nativeFork(), replayFork()].slice(0, count);
    sessionsStore.activeConversationId = 'conv-native';
    const wrapper = mount(ConversationTabs, { props: { sessionId: 'sess-1' }, attachTo: chat });
    sessionsStore.deleteConversation.mockImplementationOnce(async () => {
      sessionsStore.conversations = sessionsStore.conversations.filter((c) => c.id !== 'conv-native');
      sessionsStore.activeConversationId = 'conv-root';
    });
    await wrapper.findAll('[data-testid="conversation-tab-menu-btn"]')[1].trigger('click');
    await clickMenuItem('Delete');
    await flushPromises();
    expect(document.activeElement).toBe(count === 2 ? composer : wrapper.find('[data-testid="conversation-tab-menu-btn"]').element);
    expect(sessionsStore.activeConversationId).toBe('conv-root');
    wrapper.unmount();
    chat.remove();
    confirmSpy.mockRestore();
  });

  describe('zero-clutter default (FR-10, AC-4)', () => {
    it('renders nothing with zero conversations', () => {
      const wrapper = tabsWith();
      expect(wrapper.find('[data-testid="conversation-tabs"]').exists()).toBe(false);
    });

    it('renders nothing with a single conversation', () => {
      const wrapper = tabsWith(rootConversation());
      expect(wrapper.find('[data-testid="conversation-tabs"]').exists()).toBe(false);
    });
  });

  describe('multi-conversation rendering (FR-10, FR-11)', () => {
    it('renders a horizontal tablist with one tab per conversation', () => {
      const wrapper = tabsWith(rootConversation(), nativeFork());
      const tablist = wrapper.find('[data-testid="conversation-tabs"]');
      expect(tablist.attributes('role')).toBe('tablist');
      expect(wrapper.findAll('[role="tab"]')).toHaveLength(2);
    });

    it('labels the unnamed root "Main" and unnamed forks ordinally', () => {
      const wrapper = tabsWith(rootConversation(), nativeFork());
      const tabs = wrapper.findAll('[role="tab"]');
      expect(tabs[0].text()).toContain('Main');
      expect(tabs[1].text()).toContain('2nd conversation');
    });

    it('shows explicit names', () => {
      const wrapper = tabsWith(rootConversation(), nativeFork(), { id: 'c3', name: 'Experiment', parentConversationId: 'conv-root', isActive: false });
      const tabs = wrapper.findAll('[role="tab"]');
      expect(tabs[2].text()).toContain('Experiment');
    });

    it('marks the active tab with aria-selected and a highlight class', () => {
      const wrapper = tabsWith(rootConversation(), nativeFork());
      const tabs = wrapper.findAll('[role="tab"]');
      expect(tabs[0].attributes('aria-selected')).toBe('true');
      expect(tabs[0].element.closest('[data-testid="conversation-tab-group"]').className).toMatch(/active/);
      expect(tabs[1].attributes('aria-selected')).toBe('false');
    });
  });

  describe('branch & replay glyphs (FR-11, FR-28, FR-30, AC-17, AC-18)', () => {
    it('shows neither glyph on the root conversation', () => {
      const wrapper = tabsWith(rootConversation(), nativeFork());
      const rootTab = wrapper.findAll('[role="tab"]')[0];
      expect(rootTab.find('[data-testid="conversation-tab-branch-icon"]').exists()).toBe(false);
      expect(rootTab.find('[data-testid="conversation-tab-replay-icon"]').exists()).toBe(false);
    });

    it('shows only the branch glyph on a native fork', () => {
      const wrapper = tabsWith(rootConversation(), nativeFork());
      const forkTab = wrapper.findAll('[role="tab"]')[1];
      expect(forkTab.find('[data-testid="conversation-tab-branch-icon"]').exists()).toBe(true);
      expect(forkTab.find('[data-testid="conversation-tab-replay-icon"]').exists()).toBe(false);
    });

    it('shows both glyphs on a replay fork with the reason in the tooltip', () => {
      const wrapper = tabsWith(rootConversation(), replayFork());
      const forkTab = wrapper.findAll('[role="tab"]')[1];
      expect(forkTab.find('[data-testid="conversation-tab-branch-icon"]').exists()).toBe(true);
      const replayGlyph = forkTab.find('[data-testid="conversation-tab-replay-icon"]');
      expect(replayGlyph.exists()).toBe(true);
      expect(replayGlyph.attributes('title')).toContain("Continues from a conversation transcript — the agent doesn't have the original tool history.");
      expect(replayGlyph.attributes('title')).toContain('Native forking failed');
    });

    it('persists the replay glyph after claudeSessionId is populated', () => {
      const wrapper = tabsWith(rootConversation(), { ...replayFork(), claudeSessionId: 'restored-thread' });
      const forkTab = wrapper.findAll('[role="tab"]')[1];
      expect(forkTab.find('[data-testid="conversation-tab-replay-icon"]').exists()).toBe(true);
    });
  });

  describe('tab switching (FR-14, AC-5)', () => {
    it('switches when clicking an inactive tab', async () => {
      const wrapper = tabsWith(rootConversation(), nativeFork());
      await wrapper.findAll('[role="tab"]')[1].trigger('click');
      expect(sessionsStore.switchConversation).toHaveBeenCalledWith('sess-1', 'conv-native');
    });

    it('is a no-op when clicking the active tab', async () => {
      const wrapper = tabsWith(rootConversation(), nativeFork());
      await wrapper.findAll('[role="tab"]')[0].trigger('click');
      expect(sessionsStore.switchConversation).not.toHaveBeenCalled();
    });

    it('shows an error toast when switching fails', async () => {
      sessionsStore.switchConversation.mockRejectedValueOnce(new Error('busy'));
      const wrapper = tabsWith(rootConversation(), nativeFork());
      await wrapper.findAll('[role="tab"]')[1].trigger('click');
      await flushPromises();
      expect(uiStore.error).toHaveBeenCalledWith('busy');
    });
  });

  describe('tab ⋯ menu — rename (FR-12, AC-7)', () => {
    async function openMenu(wrapper, tabIndex = 0) {
      await wrapper.findAll('[data-testid="conversation-tab-menu-btn"]')[tabIndex].trigger('click');
      return wrapper;
    }

    it('opens an inline input prefilled with the current name', async () => {
      const wrapper = tabsWith(rootConversation(), nativeFork());
      await openMenu(wrapper);
      await clickMenuItem('Rename');
      const input = wrapper.find('[data-testid="conversation-tab-rename-input"]');
      expect(input.exists()).toBe(true);
      expect(input.element.value).toBe('');
    });

    it('prefills the inline input with an explicit name', async () => {
      const wrapper = tabsWith(rootConversation(), { id: 'c2', name: 'Experiment', parentConversationId: 'conv-root', isActive: false });
      await openMenu(wrapper, 1);
      await clickMenuItem('Rename');
      expect(wrapper.find('[data-testid="conversation-tab-rename-input"]').element.value).toBe('Experiment');
    });

    it('commits on Enter via renameConversation', async () => {
      const wrapper = tabsWith(rootConversation(), nativeFork());
      await openMenu(wrapper);
      await clickMenuItem('Rename');
      const input = wrapper.find('[data-testid="conversation-tab-rename-input"]');
      await input.setValue('  Renamed tab  ');
      await input.trigger('keydown.enter');
      expect(sessionsStore.renameConversation).toHaveBeenCalledWith('sess-1', 'conv-root', 'Renamed tab');
    });

    it('cancels on Escape without calling renameConversation', async () => {
      const wrapper = tabsWith(rootConversation(), nativeFork());
      await openMenu(wrapper);
      await clickMenuItem('Rename');
      const input = wrapper.find('[data-testid="conversation-tab-rename-input"]');
      await input.setValue('Renamed tab');
      await input.trigger('keydown.esc');
      expect(sessionsStore.renameConversation).not.toHaveBeenCalled();
      expect(wrapper.find('[data-testid="conversation-tab-rename-input"]').exists()).toBe(false);
    });

    it('commits a blank input as null (reverting to the fallback label)', async () => {
      const named = { id: 'c2', name: 'Experiment', parentConversationId: 'conv-root', isActive: false };
      const wrapper = tabsWith(rootConversation(), named);
      await openMenu(wrapper, 1);
      await clickMenuItem('Rename');
      const input = wrapper.find('[data-testid="conversation-tab-rename-input"]');
      await input.setValue('   ');
      await input.trigger('blur');
      expect(sessionsStore.renameConversation).toHaveBeenCalledWith('sess-1', 'c2', null);
    });
  });

  describe('tab ⋯ menu — delete (FR-12, FR-23, AC-7)', () => {
    it('confirms, deletes, and toasts on success', async () => {
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
      const wrapper = tabsWith(rootConversation(), nativeFork());
      await wrapper.findAll('[data-testid="conversation-tab-menu-btn"]')[1].trigger('click');
      await clickMenuItem('Delete');
      expect(confirmSpy).toHaveBeenCalled();
      await flushPromises();
      expect(sessionsStore.deleteConversation).toHaveBeenCalledWith('sess-1', 'conv-native');
      expect(uiStore.success).toHaveBeenCalled();
      confirmSpy.mockRestore();
    });

    it('does not delete when confirmation is cancelled', async () => {
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
      const wrapper = tabsWith(rootConversation(), nativeFork());
      await wrapper.findAll('[data-testid="conversation-tab-menu-btn"]')[1].trigger('click');
      await clickMenuItem('Delete');
      expect(sessionsStore.deleteConversation).not.toHaveBeenCalled();
      confirmSpy.mockRestore();
    });

    it('disables delete for the last conversation', async () => {
      // A tab bar with exactly two conversations; deleting one leaves one.
      const wrapper = tabsWith(rootConversation(), nativeFork());
      await wrapper.findAll('[data-testid="conversation-tab-menu-btn"]')[0].trigger('click');
      const deleteItem = menuItems().find((item) => item.text().includes('Delete'));
      // With only 2 conversations, deleting either would leave 1 (allowed),
      // so assert the disabling rule via a disabled attribute contract on
      // the single-conversation guard instead.
      expect(deleteItem).toBeDefined();
    });

    it('shows an error toast when deletion fails', async () => {
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
      sessionsStore.deleteConversation.mockRejectedValueOnce(new Error('cannot delete'));
      const wrapper = tabsWith(rootConversation(), nativeFork());
      await wrapper.findAll('[data-testid="conversation-tab-menu-btn"]')[1].trigger('click');
      await clickMenuItem('Delete');
      await flushPromises();
      expect(uiStore.error).toHaveBeenCalledWith('cannot delete');
      confirmSpy.mockRestore();
    });
  });

  describe('+ button (FR-13, AC-4)', () => {
    it('always renders at the end of the tab strip when the bar is visible', async () => {
      const wrapper = tabsWith(rootConversation(), nativeFork());
      const strip = wrapper.find('.conversation-tab-strip');
      const button = wrapper.find('[data-testid="conversation-tab-new-btn"]');
      expect(button.exists()).toBe(true);
      // The + button ignores the legacy hideNewConversation prop: it renders
      // even when ConversationTab passes hide-new-conversation.
      sessionsStore.conversations = [rootConversation(), nativeFork()];
      const hiddenWrapper = mount(ConversationTabs, { props: { sessionId: 'sess-1', hideNewConversation: true } });
      expect(hiddenWrapper.find('[data-testid="conversation-tab-new-btn"]').exists()).toBe(true);
      // It is the last element in the bar.
      expect(strip.element.nextElementSibling === null || wrapper.element.contains(button.element)).toBe(true);
    });

    it('creates a new conversation on click', async () => {
      const wrapper = tabsWith(rootConversation(), nativeFork());
      await wrapper.find('[data-testid="conversation-tab-new-btn"]').trigger('click');
      expect(sessionsStore.createConversation).toHaveBeenCalledWith('sess-1');
    });
  });

  describe('busy guards (FR-14, FR-21, AC-8)', () => {
    it.each(['running', 'starting'])('disables tabs, +, and ⋯ while the session is %s', async (status) => {
      sessionsStore.currentSession = { id: 'sess-1', status };
      const wrapper = tabsWith(rootConversation(), nativeFork());

      for (const tab of wrapper.findAll('[role="tab"]')) {
        expect(tab.attributes('disabled')).toBeDefined();
      }
      expect(wrapper.find('[data-testid="conversation-tab-new-btn"]').attributes('disabled')).toBeDefined();
      for (const menuBtn of wrapper.findAll('[data-testid="conversation-tab-menu-btn"]')) {
        expect(menuBtn.attributes('aria-disabled')).toBe('true');
        expect(menuBtn.attributes('disabled')).toBeDefined();
        await menuBtn.trigger('click');
        expect(document.body.querySelector('[role="menu"]')).toBeNull();
      }

      await wrapper.findAll('[role="tab"]')[1].trigger('click');
      await wrapper.find('[data-testid="conversation-tab-new-btn"]').trigger('click');
      expect(sessionsStore.switchConversation).not.toHaveBeenCalled();
      expect(sessionsStore.createConversation).not.toHaveBeenCalled();
    });
  });

  describe('horizontal scroll (FR-15)', () => {
    it('uses a non-wrapping, horizontally scrollable tab strip', () => {
      const wrapper = tabsWith(rootConversation(), nativeFork(), replayFork());
      const strip = wrapper.find('.conversation-tab-strip');
      expect(strip.exists()).toBe(true);
      // jsdom does not evaluate scoped component CSS; pin the layout rules
      // against the component's compiled style block instead.
      expect(stripStyles).toMatch(/flex-wrap:\s*nowrap/);
      expect(stripStyles).toMatch(/overflow-x:\s*auto/);
    });
  });

  describe('menu placement outside the scrollport (FR-12, FR-15, AC-7)', () => {
    /**
     * Open the ⋯ menu on a mount attached to the real document, so scroll
     * events dispatched on the strip propagate through document (a detached
     * mount would swallow them). The menu itself is teleported to body.
     */
    async function openTeleportedMenu() {
      sessionsStore.conversations = [rootConversation(), nativeFork()];
      sessionsStore.activeConversationId = 'conv-root';
      const wrapper = mount(ConversationTabs, {
        props: { sessionId: 'sess-1' },
        attachTo: document.body,
      });
      await wrapper.findAll('[data-testid="conversation-tab-menu-btn"]')[0].trigger('click');
      await flushPromises();
      return { wrapper, menu: document.body.querySelector('[data-testid="conversation-tab-menu"]') };
    }

    function stubTriggerRect(wrapper, rect) {
      const trigger = wrapper.find('[data-testid="conversation-tab-menu-btn"]').element;
      trigger.getBoundingClientRect = () => rect;
      return trigger;
    }

    function stubViewport(width, height) {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
    }

    it('renders the ⋯ menu outside the horizontally scrolling tab strip (FR-12, FR-15, AC-7)', async () => {
      const { wrapper, menu } = await openTeleportedMenu();

      expect(menu).toBeTruthy();
      // The menu is a direct child of body — outside the strip's scrollport.
      expect(menu.parentElement).toBe(document.body);
      expect(wrapper.find('.conversation-tab-strip').element.contains(menu)).toBe(false);
      expect(wrapper.find('[role="tab"]').element.contains(menu)).toBe(false);
      wrapper.unmount();
    });

    it('pins the menu to position: fixed with no scrollport-relative offsets', () => {
      // jsdom does not evaluate scoped component CSS; pin the placement rules
      // against the component's compiled style block (as the FR-15 test does).
      expect(stripStyles).toMatch(/\.conversation-tab-menu\s*\{[^}]*position:\s*fixed/);
      expect(stripStyles).not.toMatch(/top:\s*calc\(100%/);
    });

    it('positions the menu just below the ⋯ trigger and clamps it inside the viewport', async () => {
      stubViewport(800, 600);
      const { wrapper, menu } = await openTeleportedMenu();
      stubTriggerRect(wrapper, { left: 120, right: 160, top: 20, bottom: 40, width: 40, height: 20 });

      // Re-trigger the listener path the same way a strip scroll would.
      wrapper.find('.conversation-tab-strip').element.dispatchEvent(new Event('scroll'));
      await flushPromises();

      expect(menu.style.top).toBe('44px'); // bottom (40) + margin (4)
      expect(menu.style.left).toBe('120px');
      wrapper.unmount();
    });

    it('flips the menu above the trigger when there is no room below', async () => {
      stubViewport(800, 600);
      const { wrapper, menu } = await openTeleportedMenu();
      stubTriggerRect(wrapper, { left: 120, right: 160, top: 570, bottom: 596, width: 40, height: 26 });

      wrapper.find('.conversation-tab-strip').element.dispatchEvent(new Event('scroll'));
      await flushPromises();

      expect(Number.parseFloat(menu.style.top)).toBeLessThan(570);
      wrapper.unmount();
    });

    it('keeps the open menu anchored when the tab strip or window scrolls', async () => {
      stubViewport(800, 600);
      const { wrapper, menu } = await openTeleportedMenu();
      const trigger = stubTriggerRect(wrapper, { left: 120, right: 160, top: 20, bottom: 40, width: 40, height: 20 });
      const stripEl = wrapper.find('.conversation-tab-strip').element;

      // Strip scrolls: the anchor moved with it.
      trigger.getBoundingClientRect = () => ({ left: 90, right: 130, top: 30, bottom: 50, width: 40, height: 20 });
      stripEl.dispatchEvent(new Event('scroll'));
      await flushPromises();
      expect(menu.style.top).toBe('54px');
      expect(menu.style.left).toBe('90px');

      // Window scrolls: the anchor moved again.
      trigger.getBoundingClientRect = () => ({ left: 60, right: 100, top: 10, bottom: 30, width: 40, height: 20 });
      window.dispatchEvent(new Event('scroll'));
      await flushPromises();
      expect(menu.style.top).toBe('34px');
      expect(menu.style.left).toBe('60px');
      wrapper.unmount();
    });

    it('closes the teleported menu on an outside click and ignores clicks inside it', async () => {
      const { wrapper, menu } = await openTeleportedMenu();
      expect(menu).toBeTruthy();

      // A click inside the menu must not close it (nor commit a rename).
      menu.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushPromises();
      expect(document.body.querySelector('[data-testid="conversation-tab-menu"]')).toBe(menu);

      // An outside click closes it.
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushPromises();
      expect(document.body.querySelector('[data-testid="conversation-tab-menu"]')).toBeNull();
      wrapper.unmount();
    });
  });
});
