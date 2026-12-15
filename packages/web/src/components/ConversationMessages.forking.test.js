import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { reactive, ref } from 'vue';
import { WS_MESSAGE_TYPES } from '@circuschief/shared';
import ConversationMessages from './ConversationMessages.vue';

// The conversation fork UI (turn-final fork icons, branch-point navigation,
// replay thread notice) is owned by ConversationMessages; these tests pin the
// FR-1/FR-16/FR-28 contract at the owner, mirroring the failoverMarker tests.

const wsHandlers = {};
vi.mock('../composables/useWebSocket.js', () => ({
  useWebSocket: vi.fn(() => ({
    on: vi.fn((type, handler) => { wsHandlers[type] = handler; }),
    off: vi.fn((type) => { delete wsHandlers[type]; }),
  })),
}));

const getSessionAgentCalls = vi.fn();
vi.mock('../composables/useApi.js', () => ({
  api: { getSessionAgentCalls: (...args) => getSessionAgentCalls(...args) },
}));

vi.mock('../composables/useMessageScroll.js', () => ({
  useMessageScroll: vi.fn(() => ({
    messagesContainer: ref(null),
    isNearBottom: ref(true),
    scrollToBottom: vi.fn(),
    scrollToSendButton: vi.fn(),
    scrollToClaudesTurn: vi.fn(),
  })),
}));

const fakeStore = reactive({
  messages: [],
  partialText: '',
  activeConversationId: 'conv-1',
  conversations: [],
  getWorkLogsForMessage: vi.fn(() => []),
});
vi.mock('../composables/useOverlayStore.js', () => ({
  useInjectedSessionsStore: vi.fn(() => fakeStore),
}));

function mountTimeline(props = {}, listeners = {}) {
  return mount(ConversationMessages, {
    props: {
      sessionId: 'sess-1',
      isDraft: false,
      isScheduledDraft: false,
      ...props,
    },
    attrs: listeners,
    global: {
      stubs: {
        StreamingMessage: { template: '<div class="streaming-stub"></div>' },
        TokenCostPanel: { template: '<div class="token-cost-stub"></div>' },
      },
    },
  });
}

function seedMultiTurnConversation() {
  fakeStore.messages = [
    { id: 'u1', role: 'user', content: 'first question', timestamp: 100 },
    { id: 'a1', role: 'assistant', content: 'intermediate', timestamp: 110 },
    { id: 'a2', role: 'assistant', content: 'turn one final', timestamp: 120 },
    { id: 'u2', role: 'user', content: 'second question', timestamp: 130 },
    { id: 'a3', role: 'assistant', content: 'turn two final', timestamp: 140 },
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(wsHandlers)) delete wsHandlers[key];
  fakeStore.messages = [];
  fakeStore.partialText = '';
  fakeStore.conversations = [];
  getSessionAgentCalls.mockResolvedValue([]);
});

describe('ConversationMessages fork UI (FR-1, FR-16, FR-21, FR-28, AC-1, AC-8)', () => {
  describe('turn-final canFork derivation', () => {
    it('passes canFork only to each turn-final assistant message', async () => {
      seedMultiTurnConversation();
      const wrapper = mountTimeline({ sessionStatus: 'waiting' });
      await flushPromises();

      const forkButtons = wrapper.findAll('[data-testid="fork-message-btn"]');
      expect(forkButtons).toHaveLength(2);
      const hostIds = forkButtons.map((button) =>
        button.element.closest('[data-message-id]')?.getAttribute('data-message-id'));
      expect(hostIds.sort()).toEqual(['a2', 'a3']);
    });

    it('hides fork icons while the session is running or starting (AC-8)', async () => {
      seedMultiTurnConversation();
      for (const status of ['running', 'starting']) {
        const onFork = vi.fn();
        const wrapper = mountTimeline({ sessionStatus: status }, { onFork });
        await flushPromises();
        expect(wrapper.findAll('[data-testid="fork-message-btn"]')).toHaveLength(0);
        expect(onFork).not.toHaveBeenCalled();
      }
    });

    it('never renders a fork button on the streaming partial', async () => {
      seedMultiTurnConversation();
      fakeStore.partialText = 'streaming…';
      const wrapper = mountTimeline({ sessionStatus: 'waiting' });
      await flushPromises();
      // The real StreamingMessage renders (stub keys do not match script-setup
      // SFCs in this environment); it must never carry a fork control.
      expect(wrapper.find('.message-streaming').exists()).toBe(true);
      expect(wrapper.find('.message-streaming [data-testid="fork-message-btn"]').exists()).toBe(false);
    });
  });

  describe('branch-point mapping (FR-16, FR-19, AC-6)', () => {
    it('derives forkedConversations for the message matching branchFromMessageId', async () => {
      seedMultiTurnConversation();
      fakeStore.conversations = [
        { id: 'conv-root', name: null, parentConversationId: null, branchFromMessageId: null },
        { id: 'conv-fork', name: 'Side quest', parentConversationId: 'conv-root', branchFromMessageId: 'a2' },
      ];
      const wrapper = mountTimeline({ sessionStatus: 'waiting' });
      await flushPromises();

      const forkedMessage = wrapper.find('[data-message-id="a2"]');
      const switchButtons = forkedMessage.findAll('[data-testid="branch-switch-btn"]');
      expect(switchButtons).toHaveLength(1);
      expect(switchButtons[0].attributes('title')).toBe('Side quest');

      // Messages without forks at their branch point get no icons.
      expect(wrapper.find('[data-message-id="a3"] [data-testid="branch-switch-btn"]').exists()).toBe(false);
    });

    it('forwards fork and switch-fork events from MessageItem', async () => {
      seedMultiTurnConversation();
      fakeStore.conversations = [
        { id: 'conv-fork', name: 'Side quest', parentConversationId: 'conv-root', branchFromMessageId: 'a2' },
      ];
      // wrapper.emitted() is unreliable with Vue 3 script-setup SFCs in this
      // environment; listener props are the repo's event-assertion convention.
      const onFork = vi.fn();
      const onSwitchFork = vi.fn();
      const wrapper = mountTimeline({ sessionStatus: 'waiting' }, { onFork, onSwitchFork });
      await flushPromises();

      await wrapper.find('[data-message-id="a2"] [data-testid="fork-message-btn"]').trigger('click');
      expect(onFork).toHaveBeenCalledWith('a2');

      await wrapper.find('[data-message-id="a2"] [data-testid="branch-switch-btn"]').trigger('click');
      expect(onSwitchFork).toHaveBeenCalledWith('conv-fork');
    });
  });

  describe('persistent replay thread notice (FR-28, AC-17)', () => {
    it('renders the notice above the timeline for a replay fork', async () => {
      seedMultiTurnConversation();
      fakeStore.conversations = [{ id: 'conv-1', forkMode: 'replay', forkModeReason: null, claudeSessionId: null }];
      const wrapper = mountTimeline({ sessionStatus: 'waiting' });
      await flushPromises();

      const notice = wrapper.find('[data-testid="replay-context-notice"]');
      expect(notice.exists()).toBe(true);
      expect(notice.text()).toBe('Earlier context was reconstructed from the conversation transcript.');
      // Above the first message.
      expect(wrapper.element.textContent.indexOf('Earlier context'))
        .toBeLessThan(wrapper.element.textContent.indexOf('first question'));
    });

    it('does not render for non-forks or native forks', async () => {
      seedMultiTurnConversation();
      fakeStore.conversations = [{ id: 'conv-1', forkMode: null, claudeSessionId: null }];
      expect(mountTimeline({ sessionStatus: 'waiting' }).find('[data-testid="replay-context-notice"]').exists()).toBe(false);

      fakeStore.conversations = [{ id: 'conv-1', forkMode: 'native', claudeSessionId: 'native-thread' }];
      expect(mountTimeline({ sessionStatus: 'waiting' }).find('[data-testid="replay-context-notice"]').exists()).toBe(false);
    });

    it('persists after claudeSessionId is populated and in draft sessions it stays hidden', async () => {
      seedMultiTurnConversation();
      fakeStore.conversations = [{ id: 'conv-1', forkMode: 'replay', claudeSessionId: 'restored-thread' }];
      const wrapper = mountTimeline({ sessionStatus: 'waiting' });
      await flushPromises();
      expect(wrapper.find('[data-testid="replay-context-notice"]').exists()).toBe(true);

      const draft = mountTimeline({ sessionStatus: 'waiting', isDraft: true });
      await flushPromises();
      expect(draft.find('[data-testid="replay-context-notice"]').exists()).toBe(false);
    });
  });
});
