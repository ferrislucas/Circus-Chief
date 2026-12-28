import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { reactive, h } from 'vue';
import MessageItem from './MessageItem.vue';

// Mock child components
vi.mock('./MarkdownViewer.vue', () => ({
  default: {
    name: 'MarkdownViewer',
    props: ['content'],
    template: '<div class="markdown-viewer">{{ content }}</div>',
  },
}));

vi.mock('./WorkLogPanel.vue', () => ({
  default: {
    name: 'WorkLogPanel',
    props: ['workLogs'],
    template: '<div class="work-log-panel"></div>',
  },
}));

function createMessage(overrides = {}) {
  return {
    id: 'msg-1',
    role: 'user',
    content: 'Hello, Claude!',
    timestamp: '2024-01-15T10:00:00Z',
    model: null,
    attachments: [],
    toolUse: [],
    ...overrides,
  };
}

function mountComponent(props = {}) {
  const scrollport = document.createElement('div');
  document.body.appendChild(scrollport);
  return mount(MessageItem, {
    attachTo: scrollport,
    props: {
      message: createMessage(),
      workLogs: [],
      ...props,
    },
    global: {
      plugins: [createPinia()],
    },
  });
}

describe('MessageItem', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  describe('rendering', () => {
    it('should render with correct data-testid for user messages', () => {
      const wrapper = mountComponent();
      expect(wrapper.find('[data-testid="message-user"]').exists()).toBe(true);
    });

    it('should render with correct data-testid for assistant messages', () => {
      const wrapper = mountComponent({
        message: createMessage({ role: 'assistant' }),
      });
      expect(wrapper.find('[data-testid="message-assistant"]').exists()).toBe(true);
    });

    it('should render with correct data-message-id', () => {
      const wrapper = mountComponent({
        message: createMessage({ id: 'msg-42' }),
      });
      expect(wrapper.find('[data-message-id="msg-42"]').exists()).toBe(true);
    });

    it('should render message role', () => {
      const wrapper = mountComponent();
      expect(wrapper.find('.message-role').text()).toBe('user');
    });

    it('should render message content as text for user messages', () => {
      const wrapper = mountComponent({
        message: createMessage({ content: 'My question' }),
      });
      expect(wrapper.find('.message-content').text()).toContain('My question');
    });

    it('should render MarkdownViewer for assistant messages', () => {
      const wrapper = mountComponent({
        message: createMessage({ role: 'assistant', content: '**Bold text**' }),
      });
      expect(wrapper.findComponent({ name: 'MarkdownViewer' }).exists()).toBe(true);
    });

    it('should render message timestamp', () => {
      const wrapper = mountComponent();
      expect(wrapper.find('.message-time').text()).toBeTruthy();
    });

    it('should not render message date for messages from today', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 4, 1, 12, 0));

      const wrapper = mountComponent({
        message: createMessage({ timestamp: new Date(2026, 4, 1, 9, 30) }),
      });

      expect(wrapper.find('.message-time').text()).toBeTruthy();
      expect(wrapper.find('.message-date').exists()).toBe(false);
    });

    it('should render message date above time for prior-day messages', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 4, 1, 12, 0));

      const wrapper = mountComponent({
        message: createMessage({ timestamp: new Date(2026, 3, 30, 23, 59) }),
      });

      expect(wrapper.find('.message-date').exists()).toBe(true);
      expect(wrapper.find('.message-date').text()).toContain('2026');
      expect(wrapper.find('.message-time').text()).toBeTruthy();
    });

    it('should not render message date for missing timestamps', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(2026, 4, 1, 12, 0));

      const wrapper = mountComponent({
        message: createMessage({ timestamp: null }),
      });

      expect(wrapper.find('.message-date').exists()).toBe(false);
      expect(wrapper.find('.message-time').text()).toBe('');
    });
  });

  describe('model display', () => {
    it('should show model badge for assistant messages with model', () => {
      const wrapper = mountComponent({
        message: createMessage({
          role: 'assistant',
          model: 'claude-3-5-sonnet-20241022',
        }),
      });
      expect(wrapper.find('.message-model').exists()).toBe(true);
      expect(wrapper.find('.message-model').text()).toBe('claude-3.5-sonnet');
    });

    it('should not show model badge for user messages', () => {
      const wrapper = mountComponent({
        message: createMessage({ model: 'sonnet' }),
      });
      expect(wrapper.find('.message-model').exists()).toBe(false);
    });

    it('should not show model badge for assistant messages without model', () => {
      const wrapper = mountComponent({
        message: createMessage({ role: 'assistant', model: null }),
      });
      expect(wrapper.find('.message-model').exists()).toBe(false);
    });
  });

  describe('CSS classes', () => {
    it('should have message-user class for user messages', () => {
      const wrapper = mountComponent();
      expect(wrapper.find('.message-user').exists()).toBe(true);
    });

    it('should have message-assistant class for assistant messages', () => {
      const wrapper = mountComponent({
        message: createMessage({ role: 'assistant' }),
      });
      expect(wrapper.find('.message-assistant').exists()).toBe(true);
    });

    it('should have message-system class for system messages', () => {
      const wrapper = mountComponent({
        message: createMessage({ role: 'system' }),
      });
      expect(wrapper.find('.message-system').exists()).toBe(true);
    });
  });

  describe('attachments', () => {
    it('should not render attachments section when empty', () => {
      const wrapper = mountComponent({
        message: createMessage({ attachments: [] }),
      });
      expect(wrapper.find('.message-attachments').exists()).toBe(false);
    });

    it('should render attachments when present', () => {
      const wrapper = mountComponent({
        message: createMessage({
          attachments: [
            { id: 'att-1', filename: 'doc.pdf', mimeType: 'application/pdf', size: 1024 },
          ],
        }),
      });
      expect(wrapper.find('.message-attachments').exists()).toBe(true);
      expect(wrapper.find('.attachment-name').text()).toBe('doc.pdf');
    });

    it('should show correct icon for image attachments', () => {
      const wrapper = mountComponent({
        message: createMessage({
          attachments: [
            { id: 'att-1', filename: 'photo.png', mimeType: 'image/png', size: 2048 },
          ],
        }),
      });
      expect(wrapper.find('.attachment-icon').text()).toBe('🖼️');
    });

    it('should format file size correctly', () => {
      const wrapper = mountComponent({
        message: createMessage({
          attachments: [
            { id: 'att-1', filename: 'file.txt', mimeType: 'text/plain', size: 1536 },
          ],
        }),
      });
      expect(wrapper.find('.attachment-size').text()).toContain('1.5 KB');
    });
  });

  describe('tool use', () => {
    it('should not render tools section when empty', () => {
      const wrapper = mountComponent({
        message: createMessage({ toolUse: [] }),
      });
      expect(wrapper.find('.message-tools').exists()).toBe(false);
    });

    it('should render tool use details when present', () => {
      const wrapper = mountComponent({
        message: createMessage({
          role: 'assistant',
          toolUse: [
            { name: 'read_file', input: { path: '/test.js' } },
          ],
        }),
      });
      expect(wrapper.find('.message-tools').exists()).toBe(true);
      expect(wrapper.find('summary').text()).toContain('read_file');
    });
  });

  describe('work log panel', () => {
    it('should render WorkLogPanel for assistant messages', () => {
      const wrapper = mountComponent({
        message: createMessage({ role: 'assistant' }),
        workLogs: [{ id: 'wl-1' }],
      });
      expect(wrapper.findComponent({ name: 'WorkLogPanel' }).exists()).toBe(true);
    });

    it('should not render WorkLogPanel for user messages', () => {
      const wrapper = mountComponent({
        message: createMessage({ role: 'user' }),
      });
      expect(wrapper.findComponent({ name: 'WorkLogPanel' }).exists()).toBe(false);
    });
  });

  describe('fork icon (FR-1, AC-1)', () => {
    it('renders a hover/focus-revealed fork button when canFork is true', () => {
      const wrapper = mountComponent({
        message: createMessage({ role: 'assistant' }),
        canFork: true,
      });
      const forkButton = wrapper.find('[data-testid="fork-message-btn"]');
      expect(forkButton.exists()).toBe(true);
      expect(forkButton.attributes('title')).toBe('Fork conversation from here');
      expect(forkButton.attributes('aria-label')).toBe('Fork conversation from here');
    });

    it('emits fork with the message id on click', async () => {
      // wrapper.emitted() is unreliable with Vue 3 script-setup SFCs in this
      // environment; listener props are the repo's event-assertion convention.
      const onFork = vi.fn();
      const wrapper = mountComponent({
        message: createMessage({ id: 'msg-final', role: 'assistant' }),
        canFork: true,
        onFork,
      });
      await wrapper.find('[data-testid="fork-message-btn"]').trigger('click');
      expect(onFork).toHaveBeenCalledWith('msg-final');
    });

    it('does not render the fork button by default (canFork false)', () => {
      const wrapper = mountComponent({ message: createMessage({ role: 'assistant' }) });
      expect(wrapper.find('[data-testid="fork-message-btn"]').exists()).toBe(false);
    });
  });

  describe('branch-point switch icons (FR-16, FR-17, FR-18, AC-6)', () => {
    const forkEntry = (id, name) => ({ conversation: { id }, name });

    it('renders one always-visible switch button per fork (1-3 forks)', () => {
      const wrapper = mountComponent({
        message: createMessage({ role: 'assistant' }),
        forkedConversations: [forkEntry('fork-a', '2nd conversation'), forkEntry('fork-b', 'Experiment')],
      });
      const buttons = wrapper.findAll('[data-testid="branch-switch-btn"]');
      expect(buttons).toHaveLength(2);
      expect(buttons[0].attributes('title')).toBe('2nd conversation');
      expect(buttons[0].attributes('aria-label')).toBe('2nd conversation');
      expect(buttons[1].attributes('title')).toBe('Experiment');
    });

    it('emits switch-fork with the fork conversation id on click', async () => {
      const onSwitchFork = vi.fn();
      const wrapper = mountComponent({
        message: createMessage({ role: 'assistant' }),
        forkedConversations: [forkEntry('fork-a', '2nd conversation')],
        onSwitchFork,
      });
      await wrapper.find('[data-testid="branch-switch-btn"]').trigger('click');
      expect(onSwitchFork).toHaveBeenCalledWith('fork-a');
    });

    it('renders a fixed overflow popover outside the message scrollport and clamps it', async () => {
      const wrapper = mountComponent({ message: createMessage({ role: 'assistant' }), forkedConversations: [1, 2, 3, 4].map(n => forkEntry(`fork-${n}`, `Fork ${n}`)) });
      const button = wrapper.get('[data-testid="branch-switch-overflow-btn"]');
      vi.spyOn(button.element, 'getBoundingClientRect').mockReturnValue({ top: 740, bottom: 760, left: 1000 });
      const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ width: 200, height: 100 });
      await button.trigger('click');
      const popover = document.body.querySelector('[data-testid="branch-switch-popover"]');
      expect(popover.parentElement).toBe(document.body);
      expect(wrapper.element.parentElement.contains(popover)).toBe(false);
      expect(popover.style.position).toBe('fixed');
      expect(parseFloat(popover.style.top)).toBeLessThan(740);
      expect(parseFloat(popover.style.left)).toBeLessThanOrEqual(window.innerWidth - 200);
      rect.mockRestore();
    });

    it('collapses more than three forks into a count badge with a popover', async () => {
      const onSwitchFork = vi.fn();
      const wrapper = mountComponent({
        message: createMessage({ role: 'assistant' }),
        forkedConversations: [
          forkEntry('fork-a', '2nd conversation'),
          forkEntry('fork-b', '3rd conversation'),
          forkEntry('fork-c', '4th conversation'),
          forkEntry('fork-d', '5th conversation'),
        ],
        onSwitchFork,
      });
      expect(wrapper.findAll('[data-testid="branch-switch-btn"]')).toHaveLength(0);
      const overflow = wrapper.find('[data-testid="branch-switch-overflow-btn"]');
      expect(overflow.exists()).toBe(true);
      expect(overflow.text()).toContain('⑂');
      expect(overflow.text()).toContain('4');

      await overflow.trigger('click');
      const popover = document.body.querySelector('[data-testid="branch-switch-popover"]');
      expect(popover).not.toBeNull();
      const items = popover.querySelectorAll('button');
      expect(items).toHaveLength(4);
      expect(items[0].textContent).toContain('2nd conversation');
      expect(items[3].textContent).toContain('5th conversation');

      items[2].click();
      await wrapper.vm.$nextTick();
      expect(onSwitchFork).toHaveBeenCalledWith('fork-c');
      // Selecting an entry closes the popover.
      expect(document.body.querySelector('[data-testid="branch-switch-popover"]')).toBeNull();
    });

    it('disables switch buttons while the session is busy', async () => {
      const onSwitchFork = vi.fn();
      const wrapper = mountComponent({
        message: createMessage({ role: 'assistant' }),
        forkedConversations: [forkEntry('fork-a', '2nd conversation')],
        disableSwitch: true,
        onSwitchFork,
      });
      const button = wrapper.find('[data-testid="branch-switch-btn"]');
      expect(button.attributes('disabled')).toBeDefined();
      await button.trigger('click');
      expect(onSwitchFork).not.toHaveBeenCalled();
    });

    it('renders no switch icons without forks', () => {
      const wrapper = mountComponent({ message: createMessage({ role: 'assistant' }) });
      expect(wrapper.find('[data-testid="branch-switch-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="branch-switch-overflow-btn"]').exists()).toBe(false);
    });
  });
});
