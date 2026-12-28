import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick, reactive, ref } from 'vue';

// Mock vue-router
vi.mock('vue-router', () => ({
  useRouter: vi.fn(() => ({ push: vi.fn().mockResolvedValue(undefined) })),
  useRoute: vi.fn(() => ({ query: {}, params: {} })),
}));

// The fork UI renders through the injected sessions store (overlay-safe).
const fakeStore = reactive({
  messages: [],
  partialText: '',
  partialThinking: null,
  currentSession: { id: 'sess-123', status: 'waiting', thinkingEnabled: false, mode: 'standard', projectId: 'proj-1', model: null },
  activeConversationId: null,
  viewedSessionId: null,
  conversations: [],
  getWorkLogsForMessage: vi.fn(() => []),
  getUnassociatedWorkLogs: [],
  isDraftSession: vi.fn(() => false),
  isScheduledDraft: vi.fn(() => false),
  hasRecentSend: vi.fn(() => false),
  fetchConversations: vi.fn().mockResolvedValue([]),
  fetchWorkLogs: vi.fn().mockResolvedValue([]),
  fetchMessages: vi.fn().mockResolvedValue([]),
  clearWorkLogs: vi.fn(),
  clearPartialText: vi.fn(),
  clearPartialThinking: vi.fn(),
  // Conversation-tab bar actions (mirroring the real store's state updates).
  switchConversation: vi.fn(async (_sessionId, conversationId) => {
    fakeStore.activeConversationId = conversationId;
    fakeStore.conversations = fakeStore.conversations.map((c) => ({ ...c, isActive: c.id === conversationId }));
  }),
  createConversation: vi.fn(async () => {
    const conversation = { id: 'conv-new-empty', name: null, parentConversationId: null, isActive: true, forkMode: null };
    fakeStore.conversations.push(conversation);
    fakeStore.activeConversationId = conversation.id;
    return conversation;
  }),
  renameConversation: vi.fn().mockResolvedValue({}),
  deleteConversation: vi.fn(async (_sessionId, conversationId) => {
    fakeStore.conversations = fakeStore.conversations.filter((c) => c.id !== conversationId);
    if (fakeStore.activeConversationId === conversationId) {
      fakeStore.activeConversationId = fakeStore.conversations[0]?.id ?? null;
    }
  }),
  branchConversation: vi.fn().mockResolvedValue({ id: 'fork-1', forkMode: 'native' }),
});

vi.mock('../composables/useOverlayStore.js', () => ({
  SESSIONS_STORE_KEY: Symbol('overlay-sessions-store'),
  TODOS_STORE_KEY: Symbol('overlay-todos-store'),
  useInjectedSessionsStore: vi.fn(() => fakeStore),
  useInjectedTodosStore: vi.fn(() => ({ todos: [], hasTodos: false })),
}));

const uiStoreMock = { error: vi.fn(), success: vi.fn(), info: vi.fn() };

vi.mock('../stores/ui.js', () => ({
  useUiStore: vi.fn(() => uiStoreMock),
}));

vi.mock('../stores/sessionPrompts.js', () => ({
  useSessionPromptsStore: vi.fn(() => ({
    hydrate: vi.fn().mockResolvedValue(undefined),
    promptFor: vi.fn(() => null),
    isSubmitting: vi.fn(() => false),
    respond: vi.fn(),
  })),
}));

vi.mock('../stores/projects.js', () => ({
  useProjectsStore: vi.fn(() => ({
    currentProject: null,
    fetchProject: vi.fn().mockResolvedValue(undefined),
    getProjectById: vi.fn(() => null),
  })),
}));

vi.mock('../stores/providers.js', () => ({
  useProvidersStore: vi.fn(() => ({
    providers: [],
    fetchProviders: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../stores/templates.js', () => ({
  useTemplatesStore: vi.fn(() => ({
    templates: [],
    projectTemplates: [],
    globalTemplates: [],
    fetchTemplates: vi.fn().mockResolvedValue(undefined),
    fetchProjectTemplates: vi.fn().mockResolvedValue(undefined),
    getTemplateById: vi.fn(() => null),
  })),
}));

vi.mock('../stores/tiers.js', () => ({
  isTierRef: vi.fn(() => false),
  useTiersStore: vi.fn(() => ({ getById: vi.fn(() => null), tiers: [] })),
}));

vi.mock('../stores/projectDefaults.js', () => ({
  useProjectDefaultsStore: vi.fn(() => ({ getDefaultsForProject: vi.fn(() => null) })),
}));

vi.mock('../composables/useModelInfo.js', () => ({
  useModelInfo: vi.fn(() => ({ getModelDisplayName: vi.fn((m) => m || '') })),
}));

vi.mock('../composables/useSessionControl.js', () => ({
  useSessionControl: vi.fn(() => ({
    sending: ref(false),
    stopping: ref(false),
    restarting: ref(false),
    togglingThinking: ref(false),
    handleStop: vi.fn(),
    handleRestart: vi.fn(),
    handleStart: vi.fn().mockResolvedValue(true),
    handleSend: vi.fn().mockResolvedValue(true),
    handleThinkingToggle: vi.fn(),
  })),
}));

vi.mock('../composables/useScheduleStartNow.js', () => ({
  useScheduleStartNow: vi.fn(() => ({ startingNow: ref(false), startScheduledNow: vi.fn().mockResolvedValue(true) })),
}));

vi.mock('../composables/useModelSelectionPersist.js', () => ({
  useModelSelectionPersist: vi.fn(() => ({
    pauseModelPersist: vi.fn(),
    resumeModelPersist: vi.fn(),
    selectionPending: ref(false),
  })),
}));

vi.mock('../composables/useFollowUpModel.js', () => ({
  useFollowUpModel: vi.fn(() => ({
    onUserModelSelected: vi.fn(),
    onModelPickReverted: vi.fn(),
    followUpSelection: vi.fn(() => null),
  })),
}));

vi.mock('../composables/useQuickResponseInsert.js', () => ({
  createQuickResponseInsert: vi.fn(() => vi.fn()),
}));

vi.mock('../composables/useConnectionStatus.js', async () => {
  const { ref: vueRef } = await import('vue');
  return {
    useConnectionStatus: () => ({ isStale: vueRef(false), connectionStatus: vueRef('connected'), reconnectAttempt: vueRef(0) }),
  };
});

vi.mock('../composables/useWebSocket.js', () => ({
  useWebSocket: vi.fn(() => ({ on: vi.fn(), off: vi.fn() })),
}));

vi.mock('../composables/useApi.js', () => ({
  api: {
    updateSessionPendingPrompt: vi.fn().mockResolvedValue(),
    getSessionAgentCalls: vi.fn().mockResolvedValue([]),
  },
}));

import ConversationTab from './ConversationTab.vue';
import { useUiStore } from '../stores/ui.js';
import { api } from '../composables/useApi.js';

function seedConversations(...conversations) {
  fakeStore.conversations = conversations.map((c, i) => ({ isActive: i === 0, ...c }));
  fakeStore.activeConversationId = fakeStore.conversations[0]?.id ?? null;
}

const rootConversation = () => ({ id: 'conv-root', name: null, parentConversationId: null, sessionId: 'sess-123', forkMode: null, claudeSessionId: 'native-root' });

function mountTab(props = {}, extraStubs = {}) {
  return mount(ConversationTab, {
    props: { sessionId: 'sess-123', ...props },
    global: {
      stubs: {
        TodoDrawer: { template: '<div class="todo-drawer-stub"></div>' },
        AgentPromptCard: { template: '<div class="agent-prompt-stub"></div>' },
        RunningState: { template: '<div class="running-state-stub"></div>' },
        InputForm: { template: '<div class="input-form-stub"></div>' },
        SchedulingInfo: { template: '<div class="scheduling-info-stub"></div>' },
        ScheduleSessionModal: { template: '<div class="schedule-modal-stub"></div>' },
        AutoRescheduleModal: { template: '<div class="auto-reschedule-modal-stub"></div>' },
        SlashCommandWizard: { template: '<div class="slash-wizard-stub"></div>' },
        StaleBadge: { template: '<div class="stale-badge-stub"></div>' },
        WorkLogPanel: { template: '<div class="work-log-panel-stub"></div>' },
        TokenCostPanel: { template: '<div class="token-cost-panel-stub"></div>' },
        MarkdownViewer: { template: '<div class="markdown-stub"><slot /></div>' },
        ModelSelector: { template: '<div class="model-selector-stub"></div>' },
        ResizableTextarea: { template: '<textarea class="resizable-textarea"></textarea>', props: ['modelValue'] },
        ...extraStubs,
      },
    },
  });
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  fakeStore.messages = [];
  fakeStore.conversations = [];
  fakeStore.activeConversationId = null;
  fakeStore.currentSession = { id: 'sess-123', status: 'waiting', thinkingEnabled: false, mode: 'standard', projectId: 'proj-1', model: null };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function flushAll(wrapper) {
  await flushPromises();
  await nextTick();
  await wrapper.vm.$nextTick?.();
}

describe('ConversationTab fork wiring (FR-2, FR-4, FR-6, FR-20, AC-1, AC-3, AC-6, AC-9, AC-17)', () => {
  it('forwards the sticky header and retains fork and switch events', async () => {
    seedConversations(rootConversation(), { id: 'conv-2', sessionId: 'sess-123', parentConversationId: 'conv-root' });
    const header = document.createElement('div');
    document.body.appendChild(header);
    const MessagesStub = {
      name: 'ConversationMessages',
      props: ['stickyHeaderRef'],
      emits: ['fork', 'switch-fork'],
      methods: {
        scrollToBottom: vi.fn(),
        scrollToClaudesTurn: vi.fn(),
      },
      template: '<div />',
    };
    const wrapper = mountTab({ stickyHeaderRef: header }, { ConversationMessages: MessagesStub });
    await flushAll(wrapper);
    expect(MessagesStub.methods.scrollToBottom).toHaveBeenCalledWith(true);
    const messages = wrapper.findComponent(MessagesStub);
    expect(messages.props('stickyHeaderRef')).toBe(header);
    messages.vm.$emit('fork', 'a1');
    await flushAll(wrapper);
    expect(fakeStore.branchConversation).toHaveBeenCalledWith('sess-123', 'conv-root', { messageId: 'a1' });
    messages.vm.$emit('switch-fork', 'conv-2');
    await flushAll(wrapper);
    expect(fakeStore.switchConversation).toHaveBeenCalledWith('sess-123', 'conv-2');
    const { useSessionControl } = await import('../composables/useSessionControl.js');
    expect(useSessionControl().handleSend).not.toHaveBeenCalled();
    wrapper.unmount();
    header.remove();
  });

  it('renders ConversationTabs instead of ConversationPanel when not scheduled for the future', async () => {
    seedConversations(rootConversation(), { id: 'conv-2', name: 'Fork', parentConversationId: 'conv-root', sessionId: 'sess-123' });
    const wrapper = mountTab();
    await flushAll(wrapper);
    expect(wrapper.find('[data-testid="conversation-tabs"]').exists()).toBe(true);
    expect(wrapper.find('.conversation-tabs-stub').exists()).toBe(false);
    expect(wrapper.find('.conversation-panel-stub').exists()).toBe(false);
  });

  describe('fork events (FR-2, FR-4, FR-6, AC-1, AC-3)', () => {
    async function mountWithMessages() {
      seedConversations(rootConversation(), { id: 'conv-2', name: 'Fork', parentConversationId: 'conv-root', sessionId: 'sess-123' });
      fakeStore.messages = [
        { id: 'u1', role: 'user', content: 'first question', timestamp: 100 },
        { id: 'a1', role: 'assistant', content: 'final answer', timestamp: 110 },
      ];
      const wrapper = mountTab();
      await flushAll(wrapper);
      return wrapper;
    }

    it('branches prompt-free from the active conversation and shows the native toast', async () => {
      const wrapper = await mountWithMessages();
      fakeStore.branchConversation.mockResolvedValueOnce({ id: 'fork-1', forkMode: 'native' });

      await wrapper.find('[data-testid="fork-message-btn"]').trigger('click');
      await flushAll(wrapper);

      // No prompt payload, no agent dispatch.
      expect(fakeStore.branchConversation).toHaveBeenCalledWith('sess-123', 'conv-root', { messageId: 'a1' });
      const { useSessionControl } = await import('../composables/useSessionControl.js');
      expect(useSessionControl().handleSend).not.toHaveBeenCalled();

      // FR-6: fork opens with an empty composer — the durable draft is cleared.
      expect(api.updateSessionPendingPrompt).toHaveBeenCalledWith('sess-123', null);

      // Native fork toast.
      const uiStore = useUiStore();
      expect(uiStore.success).toHaveBeenCalledWith('Fork created.');
    });

    it('shows the replay toast for a replay-mode fork', async () => {
      const wrapper = await mountWithMessages();
      fakeStore.branchConversation.mockResolvedValueOnce({ id: 'fork-2', forkMode: 'replay', forkModeReason: 'Native forking failed' });

      await wrapper.find('[data-testid="fork-message-btn"]').trigger('click');
      await flushAll(wrapper);

      const uiStore = useUiStore();
      expect(uiStore.success).toHaveBeenCalledWith('Fork created — the agent continues from a transcript.');
    });

    it('shows an error toast when the branch request fails', async () => {
      const wrapper = await mountWithMessages();
      fakeStore.branchConversation.mockRejectedValueOnce(new Error('Session is busy'));

      await wrapper.find('[data-testid="fork-message-btn"]').trigger('click');
      await flushAll(wrapper);

      const uiStore = useUiStore();
      expect(uiStore.error).toHaveBeenCalledWith('Session is busy');
      expect(uiStore.success).not.toHaveBeenCalled();
    });

    it('does not branch while the session is running or starting', async () => {
      const wrapper = await mountWithMessages();
      const messages = wrapper.findComponent({ name: 'ConversationMessages' });
      for (const status of ['running', 'starting']) {
        fakeStore.currentSession = { ...fakeStore.currentSession, status };
        await flushAll(wrapper);
        // The fork icon is hidden while busy; the emitted event must still be
        // ignored by the handler (defense in depth against stale UI).
        await messages.vm.$emit('fork', 'a1');
        await flushAll(wrapper);
      }
      expect(fakeStore.branchConversation).not.toHaveBeenCalled();
    });

    it('forking clears the durable draft after the fork succeeds and before the toast (FR-6, AC-3)', async () => {
      const wrapper = await mountWithMessages();
      const order = [];
      fakeStore.branchConversation.mockImplementationOnce(async () => {
        order.push('branch');
        return { id: 'fork-1', forkMode: 'native' };
      });
      api.updateSessionPendingPrompt.mockImplementationOnce(async (_sessionId, prompt) => {
        order.push(prompt === null ? 'clear' : 'save');
        return {};
      });
      useUiStore().success.mockImplementationOnce(() => { order.push('toast'); });

      await wrapper.find('[data-testid="fork-message-btn"]').trigger('click');
      await flushAll(wrapper);

      expect(order).toEqual(['branch', 'clear', 'toast']);
    });

    it('a successful fork synchronizes the session\'s pendingPrompt to null (AC-3)', async () => {
      const wrapper = await mountWithMessages();
      fakeStore.currentSession = { ...fakeStore.currentSession, pendingPrompt: 'typed draft' };
      await flushAll(wrapper);

      await wrapper.find('[data-testid="fork-message-btn"]').trigger('click');
      await flushAll(wrapper);

      expect(api.updateSessionPendingPrompt).toHaveBeenCalledWith('sess-123', null);
      // Do not depend on the socket round-trip: the local store copy is
      // synchronized immediately so a remount cannot restore the draft.
      expect(fakeStore.currentSession.pendingPrompt).toBeNull();
    });

    it('does not clear the durable draft when the branch request fails', async () => {
      const wrapper = await mountWithMessages();
      api.updateSessionPendingPrompt.mockClear();
      fakeStore.branchConversation.mockRejectedValueOnce(new Error('Session is busy'));

      await wrapper.find('[data-testid="fork-message-btn"]').trigger('click');
      await flushAll(wrapper);

      expect(useUiStore().error).toHaveBeenCalledWith('Session is busy');
      expect(api.updateSessionPendingPrompt).not.toHaveBeenCalled();
    });

    it('a server draft restored into the composer is not restored again after forking (FR-6, AC-3)', async () => {
      seedConversations(rootConversation(), { id: 'conv-2', name: 'Fork', parentConversationId: 'conv-root', sessionId: 'sess-123' });
      fakeStore.messages = [
        { id: 'u1', role: 'user', content: 'first question', timestamp: 100 },
        { id: 'a1', role: 'assistant', content: 'final answer', timestamp: 110 },
      ];
      fakeStore.currentSession = { ...fakeStore.currentSession, pendingPrompt: 'typed draft' };
      // Exercise the real composer and textarea regardless of stub resolution.
      const composerStubs = { InputForm: false, ResizableTextarea: false };
      const wrapper = mountTab({}, composerStubs);
      await flushAll(wrapper);
      // The saved draft is restored into the composer on mount.
      expect(wrapper.find('textarea').element.value).toBe('typed draft');

      await wrapper.find('[data-testid="fork-message-btn"]').trigger('click');
      await flushAll(wrapper);

      expect(api.updateSessionPendingPrompt).toHaveBeenCalledWith('sess-123', null);
      expect(fakeStore.currentSession.pendingPrompt).toBeNull();
      expect(wrapper.find('textarea').element.value).toBe('');

      // A remount (reload / overlay reopen / fork activation) must not
      // resurrect the discarded draft.
      wrapper.unmount();
      const remounted = mountTab({}, composerStubs);
      await flushAll(remounted);
      expect(remounted.find('textarea').element.value).toBe('');
      remounted.unmount();
    });
  });

  describe('switch-fork events (FR-4, AC-6)', () => {
    it('switches to the forked conversation and toasts on failure', async () => {
      seedConversations(rootConversation(), { id: 'conv-2', name: 'Fork', parentConversationId: 'conv-root', sessionId: 'sess-123', branchFromMessageId: 'a1' });
      fakeStore.messages = [
        { id: 'a1', role: 'assistant', content: 'final answer', timestamp: 110 },
      ];
      const wrapper = mountTab();
      await flushAll(wrapper);

      await wrapper.find('[data-testid="branch-switch-btn"]').trigger('click');
      await flushAll(wrapper);
      expect(fakeStore.switchConversation).toHaveBeenCalledWith('sess-123', 'conv-2');

      fakeStore.switchConversation.mockRejectedValueOnce(new Error('switch failed'));
      await wrapper.find('[data-testid="branch-switch-btn"]').trigger('click');
      await flushAll(wrapper);
      expect(useUiStore().error).toHaveBeenCalledWith('switch failed');
    });
  });

  describe('two-viewer real-time sync (FR-20, AC-9, AC-17)', () => {
    it('renders a remotely created replay fork — glyphs, tooltip, notice — without reloading', async () => {
      seedConversations(rootConversation(), { id: 'conv-2', name: 'Fork', parentConversationId: 'conv-root', sessionId: 'sess-123' });
      fakeStore.messages = [
        { id: 'u1', role: 'user', content: 'first question', timestamp: 100 },
        { id: 'a1', role: 'assistant', content: 'final answer', timestamp: 110 },
      ];
      const wrapper = mountTab();
      await flushAll(wrapper);
      expect(wrapper.findAll('[data-testid="conversation-tab"]')).toHaveLength(2);
      expect(wrapper.find('[data-testid="replay-context-notice"]').exists()).toBe(false);

      // Remote conversation:created (replay fork off the final assistant message).
      const replayFork = {
        id: 'conv-replay', name: null, parentConversationId: 'conv-root', sessionId: 'sess-123',
        forkMode: 'replay', forkModeReason: 'Native forking failed', branchFromMessageId: 'a1', isActive: true,
      };
      fakeStore.conversations.push(replayFork);
      fakeStore.activeConversationId = replayFork.id;
      fakeStore.conversations = fakeStore.conversations.map((c) => ({ ...c, isActive: c.id === replayFork.id }));
      await flushAll(wrapper);

      // New tab with branch + replay glyphs and the reason tooltip.
      const tabs = wrapper.findAll('[data-testid="conversation-tab"]');
      expect(tabs).toHaveLength(3);
      const replayTab = tabs[2];
      expect(replayTab.find('[data-testid="conversation-tab-branch-icon"]').exists()).toBe(true);
      const replayGlyph = replayTab.find('[data-testid="conversation-tab-replay-icon"]');
      expect(replayGlyph.exists()).toBe(true);
      expect(replayGlyph.attributes('title')).toContain('Native forking failed');
      // Persistent replay thread notice above the timeline.
      expect(wrapper.find('[data-testid="replay-context-notice"]').exists()).toBe(true);

      // Remote rename (conversation:updated) updates the tab label live.
      const target = fakeStore.conversations.find((c) => c.id === 'conv-replay');
      fakeStore.conversations.splice(fakeStore.conversations.indexOf(target), 1, { ...target, name: 'Renamed remotely' });
      await flushAll(wrapper);
      expect(wrapper.findAll('[data-testid="conversation-tab"]')[2].text()).toContain('Renamed remotely');

      // Remote delete (conversation:deleted) removes the tab live.
      fakeStore.conversations = fakeStore.conversations.filter((c) => c.id !== 'conv-replay');
      fakeStore.activeConversationId = 'conv-root';
      await flushAll(wrapper);
      expect(wrapper.findAll('[data-testid="conversation-tab"]')).toHaveLength(2);
      expect(wrapper.find('[data-testid="replay-context-notice"]').exists()).toBe(false);
    });
  });
});
