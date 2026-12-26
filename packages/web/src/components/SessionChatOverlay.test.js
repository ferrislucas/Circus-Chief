import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createRouter, createMemoryHistory } from 'vue-router';
import { h, defineComponent, nextTick } from 'vue';
import SessionChatOverlay from './SessionChatOverlay.vue';
import sessionChatOverlaySource from './SessionChatOverlay.vue?raw';
import sessionChatContentSource from './SessionChatContent.vue?raw';
import { api } from '../composables/useApi.js';
import { generateWorktreeBranch } from '@circuschief/shared';

// jsdom has no scrollIntoView. Several descendant overlay code paths can call
// it after focus transitions fire; stub it globally for mounted tests.
if (!HTMLElement.prototype.scrollIntoView) {
  HTMLElement.prototype.scrollIntoView = function scrollIntoViewStub() {};
}

Object.defineProperty(window, 'scrollTo', {
  configurable: true,
  writable: true,
  value: vi.fn(),
});

if (!window.requestAnimationFrame) {
  Object.defineProperty(window, 'requestAnimationFrame', {
    configurable: true,
    writable: true,
    value: (callback) => window.setTimeout(() => callback(performance.now()), 0),
  });
}
globalThis.requestAnimationFrame = window.requestAnimationFrame;

if (!window.cancelAnimationFrame) {
  Object.defineProperty(window, 'cancelAnimationFrame', {
    configurable: true,
    writable: true,
    value: (id) => window.clearTimeout(id),
  });
}
globalThis.cancelAnimationFrame = window.cancelAnimationFrame;

// Mock @circuschief/shared
vi.mock('@circuschief/shared', () => ({
  generateWorktreeBranch: vi.fn(() => 'circus-chief/abcd-new-session'),
}));

// Mock sessions store
const mockSessionsStore = {
  currentSession: null,
  sessions: [],
  messages: [],
  conversations: [],
  activeConversationId: null,
  getSessionById: vi.fn(),
  getSessionPath: vi.fn(),
  getRootSession: vi.fn(),
  getAllDescendants: vi.fn(),
  getChildSessions: vi.fn(),
  hasChildren: vi.fn(),
  fetchSession: vi.fn(),
  fetchSessions: vi.fn(),
  fetchConversations: vi.fn(),
  fetchMessages: vi.fn(),
  fetchWorkLogs: vi.fn(),
  workLogs: {},
  updateSessionStatus: vi.fn(),
  addMessage: vi.fn(),
  clearPartialText: vi.fn(),
  clearRunningUsage: vi.fn(),
  setPartialText: vi.fn(),
  updateSession: vi.fn(),
  addConversation: vi.fn(),
  updateConversation: vi.fn(),
  createSession: vi.fn(),
  addSessionToList: vi.fn(),
};

vi.mock('../stores/sessions.js', () => ({
  useSessionsStore: () => mockSessionsStore,
}));

// Mock todos store
const mockTodosStore = {
  items: [],
  loading: false,
  error: null,
  expanded: false,
  currentConversationId: null,
  clearTodos: vi.fn(),
  fetchTodos: vi.fn(),
  toggleExpanded: vi.fn(),
  setExpanded: vi.fn(),
};

vi.mock('../stores/todos.js', () => ({
  useTodosStore: () => mockTodosStore,
}));

// Mock overlay store factories — return the same mock stores so existing
// assertions against mockSessionsStore / mockTodosStore continue to work.
// Add $dispose and $cleanup as no-ops since the overlay disposes on unmount.
mockSessionsStore.$dispose = vi.fn();
mockTodosStore.$dispose = vi.fn();
mockSessionsStore.$cleanup = vi.fn();
mockTodosStore.$cleanup = vi.fn();

vi.mock('../stores/createOverlaySessionsStore.js', () => ({
  createOverlaySessionsStore: () => mockSessionsStore,
}));

vi.mock('../stores/createOverlayTodosStore.js', () => ({
  createOverlayTodosStore: () => mockTodosStore,
}));

vi.mock('../composables/useOverlayStore.js', () => ({
  SESSIONS_STORE_KEY: Symbol('test-sessions-store'),
  TODOS_STORE_KEY: Symbol('test-todos-store'),
  useInjectedSessionsStore: () => mockSessionsStore,
  useInjectedTodosStore: () => mockTodosStore,
}));

// Mock useSessionSubscription
const mockSubscribe = vi.fn();
const mockUnsubscribe = vi.fn();
const mockOnStatus = vi.fn(() => vi.fn());
const mockOnMessage = vi.fn(() => vi.fn());
const mockOnPartial = vi.fn(() => vi.fn());
const mockOnSessionUpdate = vi.fn(() => vi.fn());
const mockOnConversationCreated = vi.fn(() => vi.fn());
const mockOnConversationUpdated = vi.fn(() => vi.fn());
const mockOnPrompt = vi.fn(() => vi.fn());
const mockOnPromptResolved = vi.fn(() => vi.fn());

vi.mock('../composables/useSessionSubscription.js', () => ({
  useSessionSubscription: () => ({
    subscribe: mockSubscribe,
    unsubscribe: mockUnsubscribe,
    onStatus: mockOnStatus,
    onMessage: mockOnMessage,
    onPartial: mockOnPartial,
    onSessionUpdate: mockOnSessionUpdate,
    onConversationCreated: mockOnConversationCreated,
    onConversationDeleted: vi.fn(() => vi.fn()),
    onConversationUpdated: mockOnConversationUpdated,
    onTierFailover: vi.fn(() => vi.fn()),
    onTierDegraded: vi.fn(() => vi.fn()),
    onContextReplay: vi.fn(() => vi.fn()),
    onPrompt: mockOnPrompt,
    onPromptResolved: mockOnPromptResolved,
  }),
}));

// Mock useSessionPolling
vi.mock('../composables/useSessionPolling.js', () => ({
  useSessionPolling: () => ({
    hasChanges: { value: false },
    changesFileCount: { value: 0 },
    checkForChanges: vi.fn(),
    startPolling: vi.fn(),
    stopPolling: vi.fn(),
    reset: vi.fn(),
  }),
}));

// Mock API
vi.mock('../composables/useApi.js', () => ({
  api: {
    getSessionSummary: vi.fn().mockResolvedValue(null),
    getProjectSessions: vi.fn().mockResolvedValue([]),
    createSession: vi.fn().mockResolvedValue({ id: 'new-sess', name: 'New Session', status: 'waiting', projectId: 'proj-123' }),
    createWorkspaceSession: vi.fn().mockResolvedValue({ id: 'new-sess', name: 'New Session', status: 'waiting', projectId: 'proj-123' }),
    updateSession: vi.fn().mockResolvedValue({}),
  },
}));

// Mock UI store
const mockUiStore = {
  error: vi.fn(),
  success: vi.fn(),
  addToast: vi.fn(),
  removeToast: vi.fn(),
  toasts: [],
};

vi.mock('../stores/ui.js', () => ({
  useUiStore: () => mockUiStore,
}));

// Mock ConversationTab with a lightweight stub
vi.mock('./ConversationTab.vue', () => ({
  default: defineComponent({
    name: 'ConversationTab',
    props: ['sessionId'],
    emits: ['prompt-focus', 'prompt-blur'],
    render() {
      return h('div', { class: 'conversation-tab-mock', 'data-session-id': this.sessionId }, 'ConversationTab');
    },
  }),
}));

// Mock SessionChatPicker
vi.mock('./SessionChatPicker.vue', () => ({
  default: defineComponent({
    name: 'SessionChatPicker',
    props: ['sessions', 'activeSessionId', 'summaries'],
    emits: ['select'],
    render() {
      return h('div', {
        class: 'session-chat-picker-stub',
        'data-testid': 'session-chat-picker',
      }, this.sessions?.map(s =>
        h('div', {
          key: s.session.id,
          role: 'option',
          onClick: () => this.$emit('select', s.session.id),
        }, s.session.name)
      ));
    },
  }),
}));

describe('SessionChatOverlay', () => {
  let pinia;
  let router;
  const rootSession = {
    id: 'sess-root',
    name: 'Root Workspace',
    status: 'waiting',
    parentSessionId: null,
    projectId: 'proj-123',
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    pinia = createPinia();
    setActivePinia(pinia);

    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div />' } },
        { path: '/sessions/:id', component: { template: '<div />' } },
        { path: '/projects/:id/sessions', component: { template: '<div />' } },
      ],
    });
    await router.push('/sessions/sess-root');
    await router.isReady();

    mockSessionsStore.currentSession = { ...rootSession };
    mockSessionsStore.sessions = [];
    mockSessionsStore.addSessionToList.mockImplementation((session) => {
      if (!mockSessionsStore.sessions.some(s => s.id === session.id)) {
        mockSessionsStore.sessions.unshift(session);
      }
    });
    mockSessionsStore.getSessionById.mockReturnValue(null);
    mockSessionsStore.getSessionPath.mockReturnValue([rootSession]);
    mockSessionsStore.getRootSession.mockReturnValue(rootSession);
    mockSessionsStore.getAllDescendants.mockReturnValue([]);
    mockSessionsStore.getChildSessions.mockReturnValue([]);
    mockSessionsStore.hasChildren.mockReturnValue(false);
    mockSessionsStore.fetchSession.mockResolvedValue(undefined);
    mockSessionsStore.fetchSessions.mockResolvedValue(undefined);
    mockSessionsStore.fetchConversations.mockResolvedValue(undefined);
    mockSessionsStore.fetchMessages.mockResolvedValue(undefined);
    mockSessionsStore.fetchWorkLogs.mockResolvedValue(undefined);
  });

  afterEach(() => {
    // Clean up teleported content
    document.querySelectorAll('[data-testid="session-chat-overlay"]').forEach(el => el.remove());
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 1024,
    });
  });

  function setViewportWidth(width) {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: width,
    });
  }

  function mountOverlay(propsOverrides = {}) {
    return mount(SessionChatOverlay, {
      props: {
        sessionId: 'sess-root',
        ...propsOverrides,
      },
      global: {
        plugins: [router],
      },
      attachTo: document.body,
    });
  }

  async function mountOverlaySettled(propsOverrides = {}) {
    const wrapper = mountOverlay(propsOverrides);
    await nextTick();
    await new Promise(r => setTimeout(r, 10));
    return wrapper;
  }

  function getStyleSource(selector) {
    return sessionChatOverlaySource.includes(`${selector} {`)
      ? sessionChatOverlaySource
      : sessionChatContentSource;
  }

  function getStyleSelector(selector) {
    if (selector === '.overlay-content') return '.session-chat-content';
    if (selector.startsWith('.session-chat-overlay :deep(')) {
      return selector.replace('.session-chat-overlay', '.session-chat-content');
    }
    return selector;
  }

  function getStyleBlock(selector) {
    const styleSelector = getStyleSelector(selector);
    const source = getStyleSource(styleSelector);
    const start = source.indexOf(`${styleSelector} {`);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = source.indexOf('\n}', start);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end + 2);
  }

  function getStyleBlocks(selector) {
    const styleSelector = getStyleSelector(selector);
    const source = getStyleSource(styleSelector);
    const escaped = styleSelector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`${escaped}\\s*\\{[^}]*\\}`, 'g');
    const blocks = source.match(pattern) || [];
    expect(blocks.length).toBeGreaterThan(0);
    return blocks;
  }

  async function waitForTransition() {
    // In jsdom, CSS transitions don't actually run, so we manually
    // trigger the afterLeave hook to simulate the transition completing
    await nextTick();
    await new Promise(r => setTimeout(r, 10)); // Small delay for Vue to process state changes
  }

  describe('rendering', () => {
    it('renders overlay with correct test id', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      const overlay = document.querySelector('[data-testid="session-chat-overlay"]');
      expect(overlay).toBeTruthy();
      wrapper.unmount();
    });

    it('does not display root workspace name in header', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      const name = document.querySelector('.overlay-root-name');
      expect(name).toBeNull();
      wrapper.unmount();
    });

    it('renders ConversationTab with correct workspace id', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      // Wait for async onMounted to complete (loadSessionData + setupSubscription)
      // before ConversationTab renders, since switchingSession starts as true.
      await new Promise(r => setTimeout(r, 10));
      const conv = document.querySelector('.conversation-tab-mock');
      expect(conv).toBeTruthy();
      expect(conv.getAttribute('data-session-id')).toBe('sess-root');
      wrapper.unmount();
    });

    it('renders back to workspaces link in header', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({
        ...rootSession,
        projectId: 'proj-123',
      });
      const wrapper = mountOverlay();
      await nextTick();
      const backLink = document.querySelector('.back-to-sessions-link');
      expect(backLink).toBeTruthy();
      expect(backLink.getAttribute('href')).toBe('/projects/proj-123/sessions');
      expect(backLink.getAttribute('title')).toBe('Back to Workspaces');
      // Verify SVG icons are present
      expect(backLink.querySelectorAll('svg').length).toBe(2);
      // Verify "Workspaces" text label is present
      expect(backLink.textContent).toContain('Workspaces');
      wrapper.unmount();
    });

    it('back link defaults to home when workspace has no projectId', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({
        ...rootSession,
        projectId: null,
      });
      mockSessionsStore.currentSession = { ...rootSession, projectId: null };
      const wrapper = mountOverlay();
      await nextTick();
      const backLink = document.querySelector('.back-to-sessions-link');
      expect(backLink).toBeTruthy();
      expect(backLink.getAttribute('href')).toBe('/');
      wrapper.unmount();
    });

    it('back link has Workspaces text label', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({
        ...rootSession,
        projectId: 'proj-123',
      });
      const wrapper = mountOverlay();
      await nextTick();
      const textSpan = document.querySelector('.back-to-sessions-text');
      expect(textSpan).toBeTruthy();
      expect(textSpan.textContent).toBe('Workspaces');
      wrapper.unmount();
    });

    it('back link has accessible minimum click target size', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({
        ...rootSession,
        projectId: 'proj-123',
      });
      const wrapper = mountOverlay();
      await nextTick();
      const backLink = document.querySelector('.back-to-sessions-link');
      expect(backLink).toBeTruthy();
      // Verify the class is applied (scoped CSS handles the actual sizing)
      expect(backLink.classList.contains('back-to-sessions-link')).toBe(true);
      wrapper.unmount();
    });

    it('back link has sufficient spacing from adjacent buttons', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({
        ...rootSession,
        projectId: 'proj-123',
      });
      const wrapper = mountOverlay();
      await nextTick();
      const backLink = document.querySelector('.back-to-sessions-link');
      const addBtn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      expect(backLink).toBeTruthy();
      expect(addBtn).toBeTruthy();
      // Verify both elements are siblings in the same row
      expect(backLink.parentElement).toBe(addBtn.parentElement);
      // Back link should come before the add button
      expect(backLink.compareDocumentPosition(addBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      wrapper.unmount();
    });

    it('renders close handle with correct test id', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      const handle = document.querySelector('[data-testid="session-chat-overlay-close-handle"]');
      expect(handle).toBeTruthy();
      wrapper.unmount();
    });

    it('close handle has correct ARIA attributes', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      const handle = document.querySelector('[data-testid="session-chat-overlay-close-handle"]');
      expect(handle).toBeTruthy();
      expect(handle.getAttribute('role')).toBe('button');
      expect(handle.getAttribute('aria-label')).toBe('Close workspace chat');
      expect(handle.getAttribute('tabindex')).toBe('0');
      wrapper.unmount();
    });
  });

  describe('close behavior', () => {
    it('emits close on Escape when picker is closed', async () => {
      const onClose = vi.fn();
      const wrapper = mount(SessionChatOverlay, {
        props: { sessionId: 'sess-root' },
        attrs: { onClose },
        attachTo: document.body,
      });
      await nextTick();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await nextTick();
      await waitForTransition();
      wrapper.vm.afterLeave(); // Manually trigger the transition complete hook
      expect(onClose).toHaveBeenCalled();
      wrapper.unmount();
    });

    it('emits close when clicking the backdrop', async () => {
      const onClose = vi.fn();
      const wrapper = mount(SessionChatOverlay, {
        props: { sessionId: 'sess-root' },
        attrs: { onClose },
        attachTo: document.body,
      });
      await nextTick();
      // Click the backdrop (overlay-backdrop) directly, not the content
      const backdrop = document.querySelector('[data-testid="session-chat-overlay"]');
      backdrop.click();
      await nextTick();
      await waitForTransition();
      wrapper.vm.afterLeave(); // Manually trigger the transition complete hook
      expect(onClose).toHaveBeenCalled();
      wrapper.unmount();
    });

    it('does not emit close when clicking inside overlay content', async () => {
      const onClose = vi.fn();
      const wrapper = mount(SessionChatOverlay, {
        props: { sessionId: 'sess-root' },
        attrs: { onClose },
        attachTo: document.body,
      });
      await nextTick();
      // Click inside the overlay content area
      const content = document.querySelector('.overlay-content');
      content.click();
      await nextTick();
      expect(onClose).not.toHaveBeenCalled();
      wrapper.unmount();
    });

    it('emits close when close handle is clicked', async () => {
      const onClose = vi.fn();
      const wrapper = mount(SessionChatOverlay, {
        props: { sessionId: 'sess-root' },
        attrs: { onClose },
        attachTo: document.body,
      });
      await nextTick();
      const handle = document.querySelector('[data-testid="session-chat-overlay-close-handle"]');
      expect(handle).toBeTruthy();
      handle.click();
      await nextTick();
      await waitForTransition();
      wrapper.vm.afterLeave(); // Manually trigger the transition complete hook
      expect(onClose).toHaveBeenCalled();
      wrapper.unmount();
    });

    it('emits close when Enter is pressed on close handle', async () => {
      const onClose = vi.fn();
      const wrapper = mount(SessionChatOverlay, {
        props: { sessionId: 'sess-root' },
        attrs: { onClose },
        attachTo: document.body,
      });
      await nextTick();
      const handle = document.querySelector('[data-testid="session-chat-overlay-close-handle"]');
      expect(handle).toBeTruthy();
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await nextTick();
      await waitForTransition();
      wrapper.vm.afterLeave(); // Manually trigger the transition complete hook
      expect(onClose).toHaveBeenCalled();
      wrapper.unmount();
    });

    it('emits close when Space is pressed on close handle', async () => {
      const onClose = vi.fn();
      const wrapper = mount(SessionChatOverlay, {
        props: { sessionId: 'sess-root' },
        attrs: { onClose },
        attachTo: document.body,
      });
      await nextTick();
      const handle = document.querySelector('[data-testid="session-chat-overlay-close-handle"]');
      expect(handle).toBeTruthy();
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
      await nextTick();
      await waitForTransition();
      wrapper.vm.afterLeave(); // Manually trigger the transition complete hook
      expect(onClose).toHaveBeenCalled();
      wrapper.unmount();
    });
  });

  describe('close animation', () => {
    it('delays close event until after transition completes', async () => {
      const onClose = vi.fn();
      const wrapper = mount(SessionChatOverlay, {
        props: { sessionId: 'sess-root' },
        attrs: { onClose },
        attachTo: document.body,
      });
      await nextTick();

      // Trigger close
      const handle = document.querySelector('[data-testid="session-chat-overlay-close-handle"]');
      handle.click();
      await nextTick();

      // Immediately after click, close should NOT have been emitted yet
      expect(onClose).not.toHaveBeenCalled();

      // Wait for transition
      await waitForTransition();

      // Manually trigger afterLeave to simulate transition completing
      wrapper.vm.afterLeave();

      // Now close should have been emitted
      expect(onClose).toHaveBeenCalledTimes(1);
      wrapper.unmount();
    });

    it('sets closing state when close is triggered', async () => {
      const wrapper = mountOverlay();
      await nextTick();

      // Initially not closing
      expect(wrapper.vm.closing).toBe(false);

      // Trigger close
      const handle = document.querySelector('[data-testid="session-chat-overlay-close-handle"]');
      handle.click();
      await nextTick();

      // Should be in closing state
      expect(wrapper.vm.closing).toBe(true);
      expect(wrapper.vm.visible).toBe(false);

      // Clean up
      document.querySelectorAll('[data-testid="session-chat-overlay"]').forEach(el => el.remove());
    });

    it('guards against rapid close attempts', async () => {
      const onClose = vi.fn();
      const wrapper = mount(SessionChatOverlay, {
        props: { sessionId: 'sess-root' },
        attrs: { onClose },
        attachTo: document.body,
      });
      await nextTick();

      const handle = document.querySelector('[data-testid="session-chat-overlay-close-handle"]');

      // Click close multiple times rapidly
      handle.click();
      await nextTick();
      handle.click();
      await nextTick();
      handle.click();
      await nextTick();

      // Wait for transition
      await waitForTransition();

      // Manually trigger afterLeave to simulate transition completing
      wrapper.vm.afterLeave();

      // Should only emit close once
      expect(onClose).toHaveBeenCalledTimes(1);
      wrapper.unmount();
    });

    it('component remains mounted during transition', async () => {
      const wrapper = mountOverlay();
      await nextTick();

      const handle = document.querySelector('[data-testid="session-chat-overlay-close-handle"]');
      const backdrop = document.querySelector('[data-testid="session-chat-overlay"]');

      // Trigger close
      handle.click();
      await nextTick();

      // Component should still be in DOM
      expect(backdrop).toBeTruthy();

      // Wait for transition
      await waitForTransition();

      // After transition, parent would unmount, so we manually unmount here
      wrapper.unmount();
    });

    it('all close triggers use the same guarded close method', async () => {
      const onClose = vi.fn();

      // Test each close trigger
      const triggers = [
        () => document.querySelector('[data-testid="session-chat-overlay-close-handle"]').click(),
        () => document.querySelector('[data-testid="session-chat-overlay"]').click(),
      ];

      for (const trigger of triggers) {
        const testWrapper = mount(SessionChatOverlay, {
          props: { sessionId: 'sess-root' },
          attrs: { onClose },
          attachTo: document.body,
        });
        await nextTick();

        trigger();
        await nextTick();

        // Should not emit immediately
        expect(onClose).not.toHaveBeenCalled();

        // Wait for transition
        await waitForTransition();

        // Manually trigger afterLeave to simulate transition completing
        testWrapper.vm.afterLeave();

        // Should emit once
        expect(onClose).toHaveBeenCalledTimes(1);

        // Clean up
        onClose.mockClear();
        document.querySelectorAll('[data-testid="session-chat-overlay"]').forEach(el => el.remove());
      }
    });
  });

  describe('workspace tree picker integration', () => {
    const childSession = {
      id: 'child-1',
      name: 'Child Workspace',
      status: 'running',
      parentSessionId: 'sess-root',
      projectId: 'proj-123',
    };

    const chainSessions = [{ session: rootSession, depth: 0 }, { session: childSession, depth: 1 }];
    const chainSummaries = {
      'sess-root': { shortSummary: 'Root summary' },
      'child-1': { shortSummary: 'Child summary' },
    };

    function mountWithPicker(propsOverrides = {}) {
      return mount(SessionChatOverlay, {
        props: {
          sessionId: 'sess-root',
          sessionChain: chainSessions,
          summariesMap: chainSummaries,
          ...propsOverrides,
        },
        global: {
          plugins: [router],
        },
        attachTo: document.body,
      });
    }

    it('does not show picker when sessionChain has only 1 workspace', async () => {
      const wrapper = mount(SessionChatOverlay, {
        props: {
          sessionId: 'sess-root',
          sessionChain: [{ session: rootSession, depth: 0 }],
          summariesMap: {},
        },
        global: { plugins: [router] },
        attachTo: document.body,
      });
      await nextTick();
      const trigger = document.querySelector('[data-testid="overlay-picker-trigger"]');
      expect(trigger).toBeFalsy();
      wrapper.unmount();
    });

    it('shows dropdown trigger when sessionChain has multiple workspaces', async () => {
      const wrapper = mountWithPicker();
      await nextTick();
      const trigger = document.querySelector('[data-testid="overlay-picker-trigger"]');
      expect(trigger).toBeTruthy();
      wrapper.unmount();
    });

    it('clicking dropdown trigger toggles picker open/closed', async () => {
      const wrapper = mountWithPicker();
      await nextTick();

      const trigger = document.querySelector('[data-testid="overlay-picker-trigger"]');

      // Initially picker should not be shown
      expect(document.querySelector('[data-testid="session-chat-picker"]')).toBeFalsy();

      // Click to open
      trigger.click();
      await nextTick();
      expect(document.querySelector('[data-testid="session-chat-picker"]')).toBeTruthy();

      // Click to close
      trigger.click();
      await nextTick();
      expect(document.querySelector('[data-testid="session-chat-picker"]')).toBeFalsy();

      wrapper.unmount();
    });

    it('SessionChatPicker receives correct props', async () => {
      const wrapper = mountWithPicker();
      await nextTick();

      // Open picker
      wrapper.vm.pickerOpen = true;
      await nextTick();

      const picker = document.querySelector('[data-testid="session-chat-picker"]');
      expect(picker).toBeTruthy();
      // The mock renders session names as text content
      expect(picker.textContent).toContain('Root Workspace');
      expect(picker.textContent).toContain('Child Workspace');

      wrapper.unmount();
    });

    it('selecting a workspace calls selectSession and closes picker', async () => {
      mockSessionsStore.getSessionById.mockImplementation((id) => {
        if (id === 'sess-root') return rootSession;
        if (id === 'child-1') return childSession;
        return null;
      });

      const wrapper = mountWithPicker();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      // Open picker
      wrapper.vm.pickerOpen = true;
      await nextTick();

      // Call handlePickerSelect directly
      expect(typeof wrapper.vm.handlePickerSelect).toBe('function');
      wrapper.vm.handlePickerSelect('child-1');
      await nextTick();

      // Verify picker was closed
      expect(wrapper.vm.pickerOpen).toBe(false);
      // Verify session was switched
      expect(wrapper.vm.activeSessionId).toBe('child-1');

      wrapper.unmount();
    });

    it('Escape key closes picker without closing the overlay', async () => {
      const onClose = vi.fn();
      const wrapper = mount(SessionChatOverlay, {
        props: {
          sessionId: 'sess-root',
          sessionChain: chainSessions,
          summariesMap: chainSummaries,
        },
        attrs: { onClose },
        global: { plugins: [router] },
        attachTo: document.body,
      });
      await nextTick();

      // Open picker
      wrapper.vm.pickerOpen = true;
      await nextTick();
      expect(document.querySelector('[data-testid="session-chat-picker"]')).toBeTruthy();

      // Press Escape
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      await nextTick();

      // Picker should be closed but overlay should stay open
      expect(wrapper.vm.pickerOpen).toBe(false);
      expect(wrapper.vm.visible).toBe(true);
      expect(onClose).not.toHaveBeenCalled();

      wrapper.unmount();
    });

    it('displays active workspace name in dropdown trigger', async () => {
      mockSessionsStore.getSessionById.mockReturnValue(rootSession);

      const wrapper = mountWithPicker();
      await nextTick();

      const triggerEl = document.querySelector('[data-testid="overlay-picker-trigger"]');
      expect(triggerEl).toBeTruthy();
      const nameEl = triggerEl.querySelector('.dropdown-name');
      expect(nameEl.textContent).toBeTruthy();

      wrapper.unmount();
    });

    it('shows down chevron when picker is closed', async () => {
      const wrapper = mountWithPicker();
      await nextTick();

      const chevron = document.querySelector('.dropdown-chevron');
      expect(chevron.textContent).toBe('▼');

      wrapper.unmount();
    });

    it('shows up chevron when picker is open', async () => {
      const wrapper = mountWithPicker();
      await nextTick();

      const trigger = document.querySelector('[data-testid="overlay-picker-trigger"]');
      trigger.click();
      await nextTick();

      const chevron = document.querySelector('.dropdown-chevron');
      expect(chevron.textContent).toBe('▲');

      wrapper.unmount();
    });

    it('forwards the chat active-session-change to the parent', async () => {
      // Note: wrapper.emitted() is unreliable with Vue 3 script setup SFCs
      // (same as ScheduledChildCard.test.js) — capture via attrs listener.
      const spy = vi.fn();
      const wrapper = mount(SessionChatOverlay, {
        props: {
          sessionId: 'sess-root',
          sessionChain: chainSessions,
          summariesMap: chainSummaries,
        },
        attrs: { onActiveSessionChange: spy },
        global: {
          plugins: [router],
        },
        attachTo: document.body,
      });
      await nextTick();

      const content = wrapper.findComponent({ name: 'SessionChatContent' });
      expect(content.exists()).toBe(true);
      content.vm.$emit('active-session-change', { id: 'child-1', status: 'running' });
      await nextTick();

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith({ id: 'child-1', status: 'running' });

      wrapper.unmount();
    });
  });

  describe('data loading', () => {
    it('calls fetchConversations on mount', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      // Give async onMounted time to run
      await new Promise(r => setTimeout(r, 10));
      expect(mockSessionsStore.fetchConversations).toHaveBeenCalledWith('sess-root');
      wrapper.unmount();
    });

    it('subscribes to WebSocket on mount', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));
      expect(mockSubscribe).toHaveBeenCalled();
      wrapper.unmount();
    });

    it('unsubscribes from WebSocket on unmount', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));
      wrapper.unmount();
      expect(mockUnsubscribe).toHaveBeenCalled();
    });
  });

  describe('defaults', () => {
    it('defaults activeSessionId to the prop value', async () => {
      const wrapper = mountOverlay({ sessionId: 'my-session' });
      await nextTick();
      expect(wrapper.vm.activeSessionId).toBe('my-session');
      wrapper.unmount();
    });
  });

  describe('animation', () => {
    it('applies correct transition classes on mount', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      const backdrop = document.querySelector('.overlay-backdrop');
      expect(backdrop).toBeTruthy();
      wrapper.unmount();
    });

    it('positions overlay on right side of viewport', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      const backdrop = document.querySelector('[data-testid="session-chat-overlay"]');
      expect(backdrop).toBeTruthy();
      // Verify the backdrop class exists which has justify-content: flex-end
      expect(backdrop.classList.contains('overlay-backdrop')).toBe(true);
      wrapper.unmount();
    });

    it('has overlay content with correct structure', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      const content = document.querySelector('.overlay-content');
      expect(content).toBeTruthy();
      // Verify the content has the correct class
      expect(content.classList.contains('overlay-content')).toBe(true);
      wrapper.unmount();
    });
  });

  describe('Add Session button', () => {
    it('renders add session button in overlay', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      const btn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      expect(btn).toBeTruthy();
      expect(btn.textContent.trim()).toContain('New Session');
      wrapper.unmount();
    });

    it('uses addSessionToList when creating a child workspace', async () => {
      const newSession = { id: 'new-sess', name: 'New Session', status: 'waiting', projectId: 'proj-123', parentSessionId: 'sess-root' };
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, projectId: 'proj-123' });
      api.createWorkspaceSession.mockResolvedValue(newSession);

      const onSessionCreated = vi.fn();
      const wrapper = mount(SessionChatOverlay, {
        props: { sessionId: 'sess-root' },
        attrs: { onSessionCreated },
        global: { plugins: [router] },
        attachTo: document.body,
      });
      await nextTick();

      const btn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      btn.click();
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      expect(mockSessionsStore.addSessionToList).toHaveBeenCalledWith(newSession);
      expect(mockSessionsStore.sessions.filter(s => s.id === newSession.id)).toHaveLength(1);
      expect(onSessionCreated).toHaveBeenCalledWith(newSession);
      wrapper.unmount();
    });

    it('does not duplicate a child workspace already present in the main store', async () => {
      const newSession = { id: 'new-sess', name: 'New Session', status: 'waiting', projectId: 'proj-123', parentSessionId: 'sess-root' };
      mockSessionsStore.sessions = [newSession];
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, projectId: 'proj-123' });
      api.createWorkspaceSession.mockResolvedValue(newSession);

      const wrapper = mountOverlay();
      await nextTick();

      const btn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      btn.click();
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      expect(mockSessionsStore.addSessionToList).toHaveBeenCalledWith(newSession);
      expect(mockSessionsStore.sessions.filter(s => s.id === newSession.id)).toHaveLength(1);
      wrapper.unmount();
    });

    it('inherits git settings from parent workspace with worktree', async () => {
      const newSession = { id: 'new-sess', name: 'New Session', status: 'waiting', projectId: 'proj-123', parentSessionId: 'sess-root' };
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, projectId: 'proj-123', gitBranch: 'feature/parent-branch', gitWorktree: '/path/to/worktree' });
      api.createWorkspaceSession.mockResolvedValue(newSession);

      const wrapper = mountOverlay();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      const btn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      btn.click();
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      expect(generateWorktreeBranch).not.toHaveBeenCalled();
      expect(api.createWorkspaceSession).toHaveBeenCalledWith('sess-root', {
        prompt: ' ',
        name: 'New Session',
        parentSessionId: 'sess-root',
        startImmediately: false,
        gitMode: 'worktree',
        gitBranch: 'feature/parent-branch',
      });
      wrapper.unmount();
    });

    it('omits git settings when parent has branch but no worktree', async () => {
      const newSession = { id: 'new-sess', name: 'New Session', status: 'waiting', projectId: 'proj-123', parentSessionId: 'sess-root' };
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, projectId: 'proj-123', gitBranch: 'feature/parent-branch', gitWorktree: null });
      api.createWorkspaceSession.mockResolvedValue(newSession);

      const wrapper = mountOverlay();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      const btn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      btn.click();
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      expect(generateWorktreeBranch).not.toHaveBeenCalled();
      // Without a gitWorktree, git params should NOT be sent to avoid
      // triggering git checkout in directories that may not be git repos
      expect(api.createWorkspaceSession).toHaveBeenCalledWith('sess-root', {
        prompt: ' ',
        name: 'New Session',
        parentSessionId: 'sess-root',
        startImmediately: false,
      });
      wrapper.unmount();
    });

    it('omits git settings when parent has no git config', async () => {
      const newSession = { id: 'new-sess', name: 'New Session', status: 'waiting', projectId: 'proj-123', parentSessionId: 'sess-root' };
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, projectId: 'proj-123', gitBranch: null, gitWorktree: null });
      api.createWorkspaceSession.mockResolvedValue(newSession);

      const wrapper = mountOverlay();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      const btn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      btn.click();
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      expect(api.createWorkspaceSession).toHaveBeenCalledWith('sess-root', {
        prompt: ' ',
        name: 'New Session',
        parentSessionId: 'sess-root',
        startImmediately: false,
      });
      wrapper.unmount();
    });

    it('after creation, overlay switches activeSessionId to new workspace', async () => {
      const newSession = { id: 'new-sess', name: 'New Session', status: 'waiting', projectId: 'proj-123', parentSessionId: 'sess-root' };
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, projectId: 'proj-123', gitBranch: 'feature/parent-branch', gitWorktree: '/path/to/worktree' });
      api.createWorkspaceSession.mockResolvedValue(newSession);

      const wrapper = mountOverlay();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      const btn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      btn.click();
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      expect(wrapper.vm.activeSessionId).toBe('new-sess');
      expect(mockSessionsStore.fetchSession).toHaveBeenCalledWith('new-sess', false);
      expect(mockSessionsStore.fetchConversations).toHaveBeenCalledWith('new-sess');
      expect(mockSessionsStore.fetchMessages).toHaveBeenCalledWith('new-sess', false, mockSessionsStore.activeConversationId);
      expect(mockSessionsStore.fetchWorkLogs).toHaveBeenCalledWith('new-sess');
      wrapper.unmount();
    });

    it('emits workspace-created event after creation', async () => {
      const newSession = { id: 'new-sess', name: 'New Session', status: 'waiting', projectId: 'proj-123', parentSessionId: 'sess-root' };
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, projectId: 'proj-123', gitBranch: 'feature/parent-branch', gitWorktree: '/path/to/worktree' });
      api.createWorkspaceSession.mockResolvedValue(newSession);

      const onSessionCreated = vi.fn();
      const wrapper = mount(SessionChatOverlay, {
        props: { sessionId: 'sess-root' },
        attrs: { onSessionCreated },
        global: { plugins: [router] },
        attachTo: document.body,
      });
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      const btn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      btn.click();
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      expect(onSessionCreated).toHaveBeenCalledWith(newSession);
      wrapper.unmount();
    });

    it('button shows disabled state while creating', async () => {
      let resolveCreate;
      const createPromise = new Promise(resolve => { resolveCreate = resolve; });
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, projectId: 'proj-123', gitBranch: 'feature/parent-branch', gitWorktree: '/path/to/worktree' });
      api.createWorkspaceSession.mockReturnValue(createPromise);

      const wrapper = mountOverlay();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      const btn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      btn.click();
      await nextTick();

      // Button should be disabled while creating
      expect(btn.disabled).toBe(true);
      expect(btn.textContent.trim()).toContain('Creating...');

      // Resolve the creation
      resolveCreate({ id: 'new-sess', name: 'New Session', status: 'waiting', projectId: 'proj-123' });
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      // Button should be re-enabled
      expect(wrapper.vm.isCreatingSession).toBe(false);
      wrapper.unmount();
    });

    it('shows error toast on API failure', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, projectId: 'proj-123', gitBranch: 'feature/parent-branch', gitWorktree: '/path/to/worktree' });
      api.createWorkspaceSession.mockRejectedValue(new Error('Network error'));

      const wrapper = mountOverlay();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      const btn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      btn.click();
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      expect(mockUiStore.error).toHaveBeenCalledWith('Network error');
      wrapper.unmount();
    });

    it('shows error toast when no project context', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, projectId: null });
      mockSessionsStore.currentSession = { ...rootSession, projectId: null };

      const wrapper = mountOverlay();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      const btn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      btn.click();
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      expect(api.createWorkspaceSession).not.toHaveBeenCalled();
      expect(mockUiStore.error).toHaveBeenCalledWith('Cannot create workspace: no project context');
      wrapper.unmount();
    });

    it('does not send gitBranch for non-git project workspaces', async () => {
      const nonGitSession = { ...rootSession, projectId: 'proj-123', gitBranch: null };
      mockSessionsStore.getSessionById.mockReturnValue(nonGitSession);
      api.createWorkspaceSession.mockResolvedValue({ id: 'new-sess', name: 'New Session', status: 'waiting', projectId: 'proj-123' });

      const wrapper = mountOverlay();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      const btn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      btn.click();
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      expect(generateWorktreeBranch).not.toHaveBeenCalled();
      expect(api.createWorkspaceSession).toHaveBeenCalledWith('sess-root', {
        prompt: ' ',
        name: 'New Session',
        parentSessionId: 'sess-root',
        startImmediately: false,
      });
      wrapper.unmount();
    });

    it('propagates parent model to child workspace when parent has a model', async () => {
      const codexSession = { ...rootSession, projectId: 'proj-123', model: 'gpt-5.4', gitBranch: null, gitWorktree: null };
      mockSessionsStore.getSessionById.mockReturnValue(codexSession);
      api.createWorkspaceSession.mockResolvedValue({ id: 'new-sess', name: 'New Session', status: 'waiting', projectId: 'proj-123' });

      const wrapper = mountOverlay();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      const btn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      btn.click();
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      expect(api.createWorkspaceSession).toHaveBeenCalledWith('sess-root', {
        prompt: ' ',
        name: 'New Session',
        parentSessionId: 'sess-root',
        startImmediately: false,
        model: 'gpt-5.4',
      });
      wrapper.unmount();
    });

    it('does not include model field when parent has no model', async () => {
      const noModelSession = { ...rootSession, projectId: 'proj-123', gitBranch: null, gitWorktree: null };
      // Ensure no 'model' key is present at all
      delete noModelSession.model;
      mockSessionsStore.getSessionById.mockReturnValue(noModelSession);
      api.createWorkspaceSession.mockResolvedValue({ id: 'new-sess', name: 'New Session', status: 'waiting', projectId: 'proj-123' });

      const wrapper = mountOverlay();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      const btn = document.querySelector('[data-testid="overlay-add-session-btn"]');
      btn.click();
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      expect(api.createWorkspaceSession).toHaveBeenCalledWith('sess-root', {
        prompt: ' ',
        name: 'New Session',
        parentSessionId: 'sess-root',
        startImmediately: false,
      });
      wrapper.unmount();
    });
  });

  describe('workspace switch loading state', () => {
    const childSession = {
      id: 'child-1',
      name: 'Child Workspace',
      status: 'running',
      parentSessionId: 'sess-root',
      projectId: 'proj-123',
    };
    const chainSessions = [
      { session: rootSession, depth: 0 },
      { session: childSession, depth: 1 },
    ];

    it('shows loading spinner when switching workspaces', async () => {
      // Setup: make fetchSession return a pending promise so we can
      // observe the spinner while data is loading.
      let resolveFetch;
      mockSessionsStore.fetchSession.mockReturnValue(
        new Promise(resolve => { resolveFetch = resolve; })
      );
      mockSessionsStore.fetchConversations.mockResolvedValue(undefined);
      mockSessionsStore.getSessionById.mockImplementation((id) => {
        if (id === 'sess-root') return rootSession;
        if (id === 'child-1') return childSession;
        return null;
      });

      const wrapper = mount(SessionChatOverlay, {
        props: {
          sessionId: 'sess-root',
          sessionChain: chainSessions,
          summariesMap: {},
        },
        global: { plugins: [router] },
        attachTo: document.body,
      });
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      // Trigger session switch (don't await — we want to check mid-flight)
      wrapper.vm.handlePickerSelect('child-1');
      await nextTick();

      // Spinner should be visible
      const spinner = document.querySelector('.session-switch-loading');
      expect(spinner).toBeTruthy();
      expect(spinner.textContent).toContain('Loading workspace...');

      // ConversationTab should NOT be visible
      const conv = document.querySelector('.conversation-tab-mock');
      expect(conv).toBeFalsy();

      // Resolve the fetch to clean up
      resolveFetch();
      await new Promise(r => setTimeout(r, 50));

      wrapper.unmount();
    });

    it('hides loading spinner after data loads', async () => {
      mockSessionsStore.getSessionById.mockImplementation((id) => {
        if (id === 'sess-root') return rootSession;
        if (id === 'child-1') return childSession;
        return null;
      });
      mockSessionsStore.fetchSession.mockResolvedValue(undefined);
      mockSessionsStore.fetchConversations.mockResolvedValue(undefined);

      const wrapper = mount(SessionChatOverlay, {
        props: {
          sessionId: 'sess-root',
          sessionChain: chainSessions,
          summariesMap: {},
        },
        global: { plugins: [router] },
        attachTo: document.body,
      });
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      // Trigger switch and wait for it to complete
      wrapper.vm.handlePickerSelect('child-1');
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      // Spinner should be gone
      expect(document.querySelector('.session-switch-loading')).toBeFalsy();
      // ConversationTab should be visible with new session ID
      const conv = document.querySelector('.conversation-tab-mock');
      expect(conv).toBeTruthy();
      expect(conv.getAttribute('data-session-id')).toBe('child-1');

      wrapper.unmount();
    });

    it('clears spinner even when fetchSession rejects (error caught in loadSessionData)', async () => {
      // Note: loadSessionData has its own try/catch that swallows errors.
      // So fetchSession rejection doesn't propagate to switchToSession.
      // The spinner still clears because loadSessionData completes normally
      // (after catching the error internally).
      mockSessionsStore.getSessionById.mockImplementation((id) => {
        if (id === 'sess-root') return rootSession;
        if (id === 'child-1') return childSession;
        return null;
      });
      mockSessionsStore.fetchSession.mockRejectedValue(new Error('Network error'));

      const wrapper = mount(SessionChatOverlay, {
        props: {
          sessionId: 'sess-root',
          sessionChain: chainSessions,
          summariesMap: {},
        },
        global: { plugins: [router] },
        attachTo: document.body,
      });
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      wrapper.vm.handlePickerSelect('child-1');
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      // Spinner should be cleared despite the error
      expect(wrapper.vm.switchingSession).toBe(false);
      expect(document.querySelector('.session-switch-loading')).toBeFalsy();

      wrapper.unmount();
    });

    it('does not show spinner when selecting the already-active workspace', async () => {
      const wrapper = mount(SessionChatOverlay, {
        props: {
          sessionId: 'sess-root',
          sessionChain: chainSessions,
          summariesMap: {},
        },
        global: { plugins: [router] },
        attachTo: document.body,
      });
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      // Select the same session that's already active
      wrapper.vm.handlePickerSelect('sess-root');
      await nextTick();

      // No spinner should appear
      expect(wrapper.vm.switchingSession).toBe(false);
      expect(document.querySelector('.session-switch-loading')).toBeFalsy();

      wrapper.unmount();
    });
  });

  describe('active workspace spinner indicator', () => {
    it('shows spinner when workspace is running', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, status: 'running' });
      mockSessionsStore.currentSession = { ...rootSession, status: 'running' };
      const wrapper = mountOverlay();
      await nextTick();
      const spinner = document.querySelector('.active-spinner');
      expect(spinner).toBeTruthy();
      wrapper.unmount();
    });

    it('shows spinner when workspace is starting', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, status: 'starting' });
      mockSessionsStore.currentSession = { ...rootSession, status: 'starting' };
      const wrapper = mountOverlay();
      await nextTick();
      const spinner = document.querySelector('.active-spinner');
      expect(spinner).toBeTruthy();
      wrapper.unmount();
    });

    it('does not show spinner when workspace is waiting', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, status: 'waiting' });
      mockSessionsStore.currentSession = { ...rootSession, status: 'waiting' };
      const wrapper = mountOverlay();
      await nextTick();
      const spinner = document.querySelector('.active-spinner');
      expect(spinner).toBeFalsy();
      wrapper.unmount();
    });

    it('does not show spinner when workspace is completed', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, status: 'completed' });
      mockSessionsStore.currentSession = { ...rootSession, status: 'completed' };
      const wrapper = mountOverlay();
      await nextTick();
      const spinner = document.querySelector('.active-spinner');
      expect(spinner).toBeFalsy();
      wrapper.unmount();
    });

    it('does not show spinner when workspace is error', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, status: 'error' });
      mockSessionsStore.currentSession = { ...rootSession, status: 'error' };
      const wrapper = mountOverlay();
      await nextTick();
      const spinner = document.querySelector('.active-spinner');
      expect(spinner).toBeFalsy();
      wrapper.unmount();
    });

    it('close handle ARIA label reflects running workspace status', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, status: 'running' });
      mockSessionsStore.currentSession = { ...rootSession, status: 'running' };
      const wrapper = mountOverlay();
      await nextTick();
      const handle = document.querySelector('[data-testid="session-chat-overlay-close-handle"]');
      expect(handle.getAttribute('aria-label')).toBe('Workspace running...');
      expect(handle.getAttribute('title')).toBe('Workspace running...');
      wrapper.unmount();
    });

    it('close handle ARIA label reflects starting workspace status', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, status: 'starting' });
      mockSessionsStore.currentSession = { ...rootSession, status: 'starting' };
      const wrapper = mountOverlay();
      await nextTick();
      const handle = document.querySelector('[data-testid="session-chat-overlay-close-handle"]');
      expect(handle.getAttribute('aria-label')).toBe('Workspace starting...');
      expect(handle.getAttribute('title')).toBe('Workspace starting...');
      wrapper.unmount();
    });

    it('close handle ARIA label is "Close workspace chat" for inactive workspaces', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, status: 'waiting' });
      mockSessionsStore.currentSession = { ...rootSession, status: 'waiting' };
      const wrapper = mountOverlay();
      await nextTick();
      const handle = document.querySelector('[data-testid="session-chat-overlay-close-handle"]');
      expect(handle.getAttribute('aria-label')).toBe('Close workspace chat');
      expect(handle.getAttribute('title')).toBe('Close workspace chat');
      wrapper.unmount();
    });

    it('spinner has correct title for running status', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, status: 'running' });
      mockSessionsStore.currentSession = { ...rootSession, status: 'running' };
      const wrapper = mountOverlay();
      await nextTick();
      const spinner = document.querySelector('.active-spinner');
      expect(spinner.getAttribute('title')).toBe('Workspace running...');
      wrapper.unmount();
    });

    it('spinner has correct title for starting status', async () => {
      mockSessionsStore.getSessionById.mockReturnValue({ ...rootSession, status: 'starting' });
      mockSessionsStore.currentSession = { ...rootSession, status: 'starting' };
      const wrapper = mountOverlay();
      await nextTick();
      const spinner = document.querySelector('.active-spinner');
      expect(spinner.getAttribute('title')).toBe('Workspace starting...');
      wrapper.unmount();
    });
  });

  describe('workspace switching state reset', () => {
    const childSession = {
      id: 'child-1',
      name: 'Child Workspace',
      status: 'running',
      parentSessionId: 'sess-root',
      projectId: 'proj-123',
    };

    const chainSessions = [{ session: rootSession, depth: 0 }, { session: childSession, depth: 1 }];

    it('clears stale state when switching workspaces', async () => {
      mockSessionsStore.getSessionById.mockImplementation((id) => {
        if (id === 'sess-root') return rootSession;
        if (id === 'child-1') return childSession;
        return null;
      });

      const wrapper = mount(SessionChatOverlay, {
        props: {
          sessionId: 'sess-root',
          sessionChain: chainSessions,
          summariesMap: {},
        },
        global: { plugins: [router] },
        attachTo: document.body,
      });
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      // Switch to child session
      wrapper.vm.handlePickerSelect('child-1');
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      // Verify stale state was cleared
      expect(mockSessionsStore.clearRunningUsage).toHaveBeenCalled();
      expect(mockSessionsStore.clearPartialText).toHaveBeenCalled();
      expect(mockSessionsStore.messages).toEqual([]);
      expect(mockSessionsStore.workLogs).toEqual({});
      expect(mockTodosStore.clearTodos).toHaveBeenCalled();

      wrapper.unmount();
    });

    it('fetches todos for new workspace after loading data', async () => {
      mockSessionsStore.getSessionById.mockImplementation((id) => {
        if (id === 'sess-root') return rootSession;
        if (id === 'child-1') return childSession;
        return null;
      });

      // After fetchConversations, activeConversationId should be set
      mockSessionsStore.fetchConversations.mockImplementation(async () => {
        mockSessionsStore.activeConversationId = 'conv-child-1';
      });

      const wrapper = mount(SessionChatOverlay, {
        props: {
          sessionId: 'sess-root',
          sessionChain: chainSessions,
          summariesMap: {},
        },
        global: { plugins: [router] },
        attachTo: document.body,
      });
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      // Reset mocks after initial mount calls
      mockTodosStore.fetchTodos.mockClear();

      // Switch to child session
      wrapper.vm.handlePickerSelect('child-1');
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      // Verify todos were fetched for the new session
      expect(mockTodosStore.fetchTodos).toHaveBeenCalledWith('child-1', 'conv-child-1');

      wrapper.unmount();
    });

    it('does not fetch todos when no activeConversationId', async () => {
      mockSessionsStore.getSessionById.mockImplementation((id) => {
        if (id === 'sess-root') return rootSession;
        if (id === 'child-1') return childSession;
        return null;
      });

      // After fetchConversations, activeConversationId remains null
      mockSessionsStore.fetchConversations.mockImplementation(async () => {
        mockSessionsStore.activeConversationId = null;
      });

      const wrapper = mount(SessionChatOverlay, {
        props: {
          sessionId: 'sess-root',
          sessionChain: chainSessions,
          summariesMap: {},
        },
        global: { plugins: [router] },
        attachTo: document.body,
      });
      await nextTick();
      await new Promise(r => setTimeout(r, 10));

      // Reset mocks after initial mount calls
      mockTodosStore.fetchTodos.mockClear();

      // Switch to child session
      wrapper.vm.handlePickerSelect('child-1');
      await nextTick();
      await new Promise(r => setTimeout(r, 50));

      // Verify todos were NOT fetched (no active conversation)
      expect(mockTodosStore.fetchTodos).not.toHaveBeenCalled();

      wrapper.unmount();
    });
  });

  describe('fullscreen shell CSS contract', () => {
    it('does not write inline geometry on the backdrop', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      const backdrop = document.querySelector('[data-testid="session-chat-overlay"]');
      expect(backdrop).toBeTruthy();
      expect(backdrop.style.top).toBe('');
      expect(backdrop.style.right).toBe('');
      expect(backdrop.style.bottom).toBe('');
      expect(backdrop.style.left).toBe('');
      expect(backdrop.style.width).toBe('');
      expect(backdrop.style.height).toBe('');
      wrapper.unmount();
    });

    it('backdrop stylesheet keeps the shell fixed to the full viewport', () => {
      const block = getStyleBlock('.overlay-backdrop');
      expect(block).toMatch(/position:\s*fixed/);
      expect(block).toMatch(/inset:\s*0/);
      expect(block).toMatch(/width:\s*100vw/);
      expect(block).toMatch(/max-width:\s*100vw/);
      expect(block).toMatch(/z-index:\s*1200/);
      expect(block).toMatch(/touch-action:\s*none/);
      expect(block).not.toMatch(/min-height:\s*100dvh/);
    });

    it('no backdrop stylesheet block uses visual viewport shell geometry', () => {
      const blocks = getStyleBlocks('.overlay-backdrop');
      for (const block of blocks) {
        expect(block).not.toMatch(/--viewport-offset-top/);
        expect(block).not.toMatch(/--visual-viewport-height/);
        expect(block).not.toMatch(/height:\s*var\(/);
        expect(block).not.toMatch(/top:\s*var\(/);
        expect(block).not.toMatch(/bottom:\s*auto/);
        expect(block).not.toMatch(/(?:^|[;\s])top\s*:/);
        expect(block).not.toMatch(/(?:^|[;\s])right\s*:/);
        expect(block).not.toMatch(/(?:^|[;\s])bottom\s*:/);
        expect(block).not.toMatch(/(?:^|[;\s])left\s*:/);
        expect(block).not.toMatch(/(?:^|[;\s])height\s*:/);
      }
    });

    it('source has no tablet media-query backdrop rule using visual viewport variables', () => {
      expect(sessionChatOverlaySource).not.toMatch(
        /@media\s*\(min-width:\s*700px\)\s*and\s*\(min-height:\s*700px\)\s*\{[\s\S]*?\.overlay-backdrop\s*\{[\s\S]*?--viewport-offset-top/
      );
      expect(sessionChatOverlaySource).not.toMatch(
        /@media\s*\(min-width:\s*700px\)\s*and\s*\(min-height:\s*700px\)\s*\{[\s\S]*?\.overlay-backdrop\s*\{[\s\S]*?--visual-viewport-height/
      );
    });

    it('panel-wrapper stylesheet is child geometry inside the backdrop', () => {
      const block = getStyleBlock('.overlay-panel-wrapper');
      expect(block).toMatch(/position:\s*absolute/);
      expect(block).toMatch(/inset:\s*0 0 0 auto/);
      expect(block).toMatch(/width:\s*100%/);
      expect(block).toMatch(/max-width:\s*900px/);
      expect(block).toMatch(/min-width:\s*0/);
      expect(block).toMatch(/height:\s*100%/);
      expect(block).toMatch(/min-height:\s*0/);
      expect(block).toMatch(/overflow:\s*hidden/);
      expect(block).not.toMatch(/position:\s*fixed/);
      expect(block).not.toMatch(/--viewport-offset-top/);
      expect(block).not.toMatch(/--visual-viewport-height/);
      expect(block).not.toMatch(/top:\s*var\(/);
    });

    it('overlay content is a fixed-height grid without visual viewport padding', () => {
      const block = getStyleBlock('.overlay-content');
      expect(block).toMatch(/height:\s*100%/);
      expect(block).toMatch(/min-height:\s*0/);
      expect(block).toMatch(/display:\s*grid/);
      expect(block).toMatch(/grid-template-rows:\s*auto minmax\(0,\s*1fr\)/);
      expect(block).toMatch(/overflow:\s*hidden/);
      expect(block).toMatch(/padding:\s*0/);
      expect(block).not.toMatch(/min-height:\s*100dvh/);
      expect(block).not.toMatch(/padding-top/);
      expect(block).not.toMatch(/--viewport-offset-top/);
      expect(block).not.toMatch(/--visual-viewport-height/);
    });

    it('overlay header is normal flow and does not consume a top chrome inset', () => {
      const block = getStyleBlock('.overlay-header');
      expect(block).toMatch(/--overlay-header-base-padding-top:\s*0\.75rem/);
      expect(block).toMatch(/position:\s*relative/);
      expect(block).toMatch(/top:\s*auto/);
      expect(block).toMatch(/max\(var\(--overlay-header-base-padding-top\),\s*env\(safe-area-inset-top\)\)/);
      expect(block).not.toMatch(/position:\s*-webkit-sticky/);
      expect(block).not.toMatch(/position:\s*sticky/);
      expect(block).not.toMatch(/--session-overlay-top-chrome-inset/);
      expect(block).not.toMatch(/--viewport-offset-top/);
      expect(block).not.toMatch(/--visual-viewport-height/);
    });

    it('overlay body is the only vertical scroll container', () => {
      const block = getStyleBlock('.overlay-body');
      expect(block).toMatch(/overflow-y:\s*auto/);
      expect(block).toMatch(/-webkit-overflow-scrolling:\s*touch/);
      expect(block).toMatch(/touch-action:\s*pan-y/);
      expect(getStyleBlock('.overlay-content')).toMatch(/overflow:\s*hidden/);
      expect(sessionChatContentSource).toMatch(/\.session-chat-content :deep\(\.messages\)/);
      expect(getStyleBlock('.session-chat-overlay :deep(.messages)')).toMatch(/overflow-y:\s*visible !important/);
    });

    it('conversation tab is not an overflow ancestor for sticky scroll controls', () => {
      const block = getStyleBlock('.session-chat-overlay :deep(.conversation-tab)');
      expect(block).toMatch(/width:\s*100%/);
      expect(block).toMatch(/max-width:\s*100%/);
      expect(block).toMatch(/min-width:\s*0/);
      expect(block).not.toMatch(/overflow/);
    });

    it('overlay shell keeps visual viewport variables out of all shell geometry', () => {
      const shellBlocks = [
        ...getStyleBlocks('.overlay-backdrop'),
        ...getStyleBlocks('.overlay-panel-wrapper'),
        ...getStyleBlocks('.overlay-content'),
        ...getStyleBlocks('.overlay-header'),
      ].join('\n');
      expect(shellBlocks).not.toMatch(/--viewport-offset-top/);
      expect(shellBlocks).not.toMatch(/--visual-viewport-height/);
      expect(shellBlocks).not.toMatch(/--session-overlay-keyboard-bottom-inset/);
    });

    it('only the composer spacer consumes the workspace keyboard bottom inset', () => {
      const spacerBlock = getStyleBlock('.session-chat-overlay--composer-focused :deep(.session-overlay-keyboard-spacer)');
      expect(spacerBlock).toMatch(/--session-overlay-keyboard-bottom-inset/);

      for (const selector of ['.overlay-backdrop', '.overlay-panel-wrapper', '.overlay-content', '.overlay-header', '.overlay-body']) {
        const blocks = getStyleBlocks(selector).join('\n');
        expect(blocks).not.toMatch(/--session-overlay-keyboard-bottom-inset/);
      }
    });

    it('prompt focus toggles only the composer-focused overlay class', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));
      const content = document.querySelector('.session-chat-overlay');
      const conversationTab = wrapper.findComponent({ name: 'ConversationTab' });

      expect(content.classList.contains('session-chat-overlay--composer-focused')).toBe(false);

      await conversationTab.vm.$emit('prompt-focus', new FocusEvent('focus'));
      await nextTick();
      expect(content.classList.contains('session-chat-overlay--composer-focused')).toBe(true);

      const blurredPrompt = document.createElement('textarea');
      Object.defineProperty(document, 'activeElement', {
        configurable: true,
        value: document.body,
      });
      await conversationTab.vm.$emit('prompt-blur', { target: blurredPrompt });
      await nextTick();
      await vi.waitFor(() => {
        expect(document.querySelector('.session-chat-overlay').classList.contains('session-chat-overlay--composer-focused')).toBe(false);
      });

      wrapper.unmount();
    });

    it('prompt focus schedules an initial prompt visibility adjustment', async () => {
      const requestAnimationFrameSpy = vi
        .spyOn(window, 'requestAnimationFrame')
        .mockImplementation(() => 1);
      const wrapper = mountOverlay();
      await nextTick();
      await new Promise(r => setTimeout(r, 10));
      requestAnimationFrameSpy.mockClear();

      await wrapper.findComponent({ name: 'ConversationTab' }).vm.$emit('prompt-focus', new FocusEvent('focus'));

      expect(requestAnimationFrameSpy).toHaveBeenCalledTimes(1);

      requestAnimationFrameSpy.mockRestore();
      wrapper.unmount();
    });

    it('has no overlay drift watchdog or header visibility repair source', () => {
      expect(sessionChatOverlaySource).not.toMatch(/DRIFT_CHECK_INTERVAL_MS/);
      expect(sessionChatOverlaySource).not.toMatch(/checkOverlayViewportDrift/);
      expect(sessionChatOverlaySource).not.toMatch(/ensureOverlayHeaderVisible/);
      expect(sessionChatOverlaySource).not.toMatch(/scheduleEnsureOverlayHeaderVisible/);
      expect(sessionChatOverlaySource).not.toMatch(/clearHeaderVisibilityRaf/);
    });

    it('content, header, and body declare solid backgrounds', () => {
      for (const selector of ['.overlay-content', '.overlay-header', '.overlay-body']) {
        const block = getStyleBlock(selector);
        const declaration = block.match(/background(?:-color)?:\s*([^;]+);/);
        expect(declaration).toBeTruthy();
        expect(declaration[1]).not.toMatch(/\btransparent\b|rgba\(/);
      }
    });

    it('source keeps visual viewport reads centralized in the composable', () => {
      // SessionChatOverlay may request viewport refreshes, but direct viewport
      // reads stay centralized in useVisualViewport.js.
      expect(sessionChatOverlaySource).not.toMatch(/window\.visualViewport/);
      expect(sessionChatOverlaySource).not.toMatch(/syncToVisualViewport/);
      expect(sessionChatOverlaySource).not.toMatch(/markRecentBlur/);
      expect(sessionChatOverlaySource).not.toMatch(/applyLayoutViewport/);
      expect(sessionChatOverlaySource).not.toMatch(/inputFocused/);
      expect(sessionChatOverlaySource).not.toMatch(/focusOutRaf/);
    });

    it('locks background scroll with classes without moving the page app', async () => {
      const app = document.createElement('div');
      app.id = 'app';
      document.body.appendChild(app);
      const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
      Object.defineProperty(window, 'scrollY', {
        configurable: true,
        value: 123,
      });

      const wrapper = mountOverlay();
      await nextTick();

      expect(document.documentElement.classList.contains('session-overlay-open')).toBe(true);
      expect(document.body.classList.contains('session-overlay-open')).toBe(true);
      expect(app.style.position).toBe('');
      expect(app.style.top).toBe('');
      expect(app.style.left).toBe('');
      expect(app.style.right).toBe('');
      expect(app.style.width).toBe('');
      expect(document.body.style.position).toBe('');
      expect(document.body.style.top).toBe('');
      expect(document.body.style.overflow).toBe('');
      expect(scrollToSpy).not.toHaveBeenCalled();

      wrapper.unmount();
      expect(document.documentElement.classList.contains('session-overlay-open')).toBe(false);
      expect(document.body.classList.contains('session-overlay-open')).toBe(false);
      expect(app.style.position).toBe('');
      expect(app.style.top).toBe('');

      scrollToSpy.mockRestore();
      Object.defineProperty(window, 'scrollY', {
        configurable: true,
        value: 0,
      });
      app.remove();
    });

    it('restores saved scroll on unmount only if background scroll changed while locked', async () => {
      let currentScrollY = 123;
      Object.defineProperty(window, 'scrollY', {
        configurable: true,
        get: () => currentScrollY,
      });
      const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation((x, y) => {
        currentScrollY = y;
      });

      const wrapper = mountOverlay();
      await nextTick();
      currentScrollY = 150;
      wrapper.unmount();

      expect(scrollToSpy).toHaveBeenCalledWith(0, 123);
      scrollToSpy.mockRestore();
      Object.defineProperty(window, 'scrollY', {
        configurable: true,
        value: 0,
      });
    });

    it('does not call scrollTo on unmount when page scroll did not change', async () => {
      Object.defineProperty(window, 'scrollY', {
        configurable: true,
        value: 123,
      });
      const scrollToSpy = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

      const wrapper = mountOverlay();
      await nextTick();
      wrapper.unmount();

      expect(scrollToSpy).not.toHaveBeenCalled();
      scrollToSpy.mockRestore();
      Object.defineProperty(window, 'scrollY', {
        configurable: true,
        value: 0,
      });
    });

    it('does not expose dead focus or visual viewport settling state', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      expect(wrapper.vm.inputFocused).toBeUndefined();
      expect(wrapper.vm.handleOverlayFocusin).toBeUndefined();
      expect(wrapper.vm.handleOverlayFocusout).toBeUndefined();
      // Note: requestVisualViewportSettle is imported at <script setup> top level.
      // On Node 20, Vue exposes all <script setup> bindings on wrapper.vm regardless
      // of defineExpose. It is NOT in defineExpose, so parent components cannot
      // access it through template refs. Only check dead/wrapper functions above.
      wrapper.unmount();
    });

    it('does not expose the deleted viewport helpers on the component', async () => {
      const wrapper = mountOverlay();
      await nextTick();
      expect(wrapper.vm.syncToVisualViewport).toBeUndefined();
      expect(wrapper.vm.applyLayoutViewport).toBeUndefined();
      expect(wrapper.vm.markRecentBlur).toBeUndefined();
      expect(wrapper.vm.isRecentBlur).toBeUndefined();
      expect(wrapper.vm.ensureOverlayHeaderVisible).toBeUndefined();
      expect(wrapper.vm.scheduleEnsureOverlayHeaderVisible).toBeUndefined();
      expect(wrapper.vm.clearHeaderVisibilityRaf).toBeUndefined();
      expect(wrapper.vm.overlayBodyRef).toBeDefined();
      expect(typeof wrapper.vm.afterLeave).toBe('function');
      wrapper.unmount();
    });

    it('focus returning before delayed blur does not clear composer focus state', async () => {
      const wrapper = await mountOverlaySettled();
      const conversationTab = wrapper.findComponent({ name: 'ConversationTab' });
      const textarea = document.createElement('textarea');

      await conversationTab.vm.$emit('prompt-focus', new FocusEvent('focus'));
      await nextTick();
      Object.defineProperty(document, 'activeElement', {
        configurable: true,
        value: textarea,
      });
      await conversationTab.vm.$emit('prompt-blur', { target: textarea });
      await new Promise(r => setTimeout(r, 90));
      await nextTick();

      expect(document.querySelector('.session-chat-overlay').classList.contains('session-chat-overlay--composer-focused')).toBe(true);

      wrapper.unmount();
    });

    it('blur handling does not mutate overlay-body scrollTop', async () => {
      const wrapper = await mountOverlaySettled();
      const body = document.querySelector('.overlay-body');
      body.scrollTop = 500;

      await wrapper.findComponent({ name: 'ConversationTab' }).vm.$emit('prompt-blur', {
        target: document.createElement('textarea'),
      });

      expect(body.scrollTop).toBe(500);
      wrapper.unmount();
    });

    it('unmount cancels prompt visibility RAF and delayed blur timer', async () => {
      const cancelAnimationFrameSpy = vi.spyOn(window, 'cancelAnimationFrame');
      const clearTimeoutSpy = vi.spyOn(window, 'clearTimeout');
      const requestAnimationFrameSpy = vi
        .spyOn(window, 'requestAnimationFrame')
        .mockImplementation(() => 123);
      const wrapper = await mountOverlaySettled();
      const conversationTab = wrapper.findComponent({ name: 'ConversationTab' });

      requestAnimationFrameSpy.mockClear();
      await conversationTab.vm.$emit('prompt-focus', new FocusEvent('focus'));
      await conversationTab.vm.$emit('prompt-blur', {
        target: document.createElement('textarea'),
      });

      wrapper.unmount();

      expect(cancelAnimationFrameSpy).toHaveBeenCalledWith(123);
      expect(clearTimeoutSpy).toHaveBeenCalled();

      requestAnimationFrameSpy.mockRestore();
      cancelAnimationFrameSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    });
  });

});
