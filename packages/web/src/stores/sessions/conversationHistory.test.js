import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useSessionsStore } from '../sessions.js';
import { api } from '../../composables/useApi.js';

vi.mock('../../composables/useApi.js', () => ({ api: {
  getConversationMessages: vi.fn(), getSessionWorkLogs: vi.fn(), updateConversation: vi.fn(), branchConversation: vi.fn(), createConversation: vi.fn(), deleteConversation: vi.fn(), getConversations: vi.fn(),
} }));

const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

describe('live conversation history', () => {
  beforeEach(() => { setActivePinia(createPinia()); vi.resetAllMocks(); });
  it('replaces the visible history when reconnect discovers a different active conversation', async () => {
    const store = useSessionsStore();
    store.viewedSessionId = 's'; store.currentSession = { id: 's' };
    store.activeConversationId = 'main';
    store.messages = [{ id: 'main-later', sessionId: 's' }];
    api.getConversations.mockResolvedValue([{ id: 'main' }, { id: 'fork', isActive: true }]);
    api.getConversationMessages.mockResolvedValue([{ id: 'copied', sessionId: 's' }]);
    api.getSessionWorkLogs.mockResolvedValue({});
    await store.fetchConversations('s');
    expect(store.activeConversationId).toBe('fork');
    expect(store.messages).toEqual([{ id: 'copied', sessionId: 's' }]);
  });
  it('releases initial loading when a remote activation supersedes it', async () => {
    const store = useSessionsStore();
    store.viewedSessionId = 's'; store.currentSession = { id: 's' }; store.activeConversationId = 'main';
    const old = deferred();
    api.getConversationMessages.mockReturnValueOnce(old.promise).mockResolvedValueOnce([{ id: 'fork' }]);
    api.getSessionWorkLogs.mockResolvedValue({});
    const pending = store.fetchMessages('s');
    store.addConversation({ id: 'fork', sessionId: 's', isActive: true });
    await vi.waitFor(() => expect(store.messages).toEqual([{ id: 'fork' }]));
    expect(store.loading).toBe(false);
    old.resolve([{ id: 'old' }]); await pending;
    expect(store.loading).toBe(false);
  });
  it('does not resurrect a stale unassociated work log after a live association', async () => {
    const store = useSessionsStore();
    store.viewedSessionId = 's'; store.currentSession = { id: 's' }; store.activeConversationId = 'main';
    const snapshot = deferred();
    store.addWorkLog({ id: 'log', sessionId: 's' });
    api.getSessionWorkLogs.mockReturnValue(snapshot.promise);
    const pending = store.fetchWorkLogs('s');
    store.associateWorkLogs('assistant-a');
    snapshot.resolve({ _unassociated: [{ id: 'log', sessionId: 's' }] });
    await pending;
    store.associateWorkLogs('assistant-b');
    expect((store.workLogs['assistant-a'] || []).map(log => log.id)).toEqual(['log']);
    expect(store.workLogs['assistant-b'] || []).toEqual([]);
    expect(store.workLogs._unassociated || []).toEqual([]);
  });
  it('loads a remotely created active fork and clears the previous history', async () => {
    const store = useSessionsStore();
    store.viewedSessionId = 's'; store.currentSession = { id: 's' };
    store.activeConversationId = 'main'; store.messages = [{ id: 'old' }];
    store.workLogs = { old: [{ id: 'old-log' }] }; store.runningUsage = { inputTokens: 4 };
    api.getConversationMessages.mockResolvedValue([{ id: 'copied' }]);
    api.getSessionWorkLogs.mockResolvedValue({ copied: [{ id: 'log' }] });
    store.addConversation({ id: 'fork', sessionId: 's', isActive: true });
    expect(store.messages).toEqual([]);
    await vi.waitFor(() => expect(store.messages).toEqual([{ id: 'copied' }]));
    expect(store.workLogs).toEqual({ copied: [{ id: 'log' }] });
    expect(store.runningUsage).toBeNull();
  });
  it('discards older history and work logs after rapid A to B to A activation', async () => {
    const store = useSessionsStore();
    store.viewedSessionId = 's'; store.currentSession = { id: 's' };
    const first = deferred(); const logs = deferred();
    api.getConversationMessages.mockReturnValueOnce(first.promise).mockResolvedValueOnce([{ id: 'b' }]).mockResolvedValueOnce([{ id: 'new-a' }]);
    api.getSessionWorkLogs.mockReturnValueOnce(logs.promise).mockResolvedValueOnce({ b: [] }).mockResolvedValueOnce({ 'new-a': [] });
    store.addConversation({ id: 'a', sessionId: 's', isActive: true });
    store.addConversation({ id: 'b', sessionId: 's', isActive: true });
    store.updateConversation({ id: 'a', sessionId: 's', isActive: true });
    await vi.waitFor(() => expect(store.messages).toEqual([{ id: 'new-a' }]));
    first.resolve([{ id: 'old-a' }]); logs.resolve({ 'old-a': [] });
    await Promise.resolve(); await Promise.resolve();
    expect(store.messages).toEqual([{ id: 'new-a' }]);
    expect(store.workLogs).toEqual({ 'new-a': [] });
  });
  it('ignores a late failure after navigating to another session', async () => {
    const store = useSessionsStore();
    store.viewedSessionId = 's'; store.currentSession = { id: 's' };
    let reject;
    api.getConversationMessages.mockReturnValue(new Promise((_resolve, r) => { reject = r; }));
    api.getSessionWorkLogs.mockResolvedValue({});
    store.addConversation({ id: 'fork', sessionId: 's', isActive: true });
    store.viewedSessionId = 'other'; store.currentSession = { id: 'other' }; store.error = 'current error';
    reject(new Error('stale error'));
    await Promise.resolve(); await Promise.resolve();
    expect(store.error).toBe('current error');
  });
  it('loads the promoted conversation after remote deletion', async () => {
    const store = useSessionsStore();
    store.viewedSessionId = 's'; store.currentSession = { id: 's' };
    store.conversations = [{ id: 'main' }, { id: 'fork', isActive: true }];
    store.activeConversationId = 'fork'; store.messages = [{ id: 'stale' }];
    api.getConversationMessages.mockResolvedValue([{ id: 'main-message' }]);
    api.getSessionWorkLogs.mockResolvedValue({ 'main-message': [] });
    store.removeConversation('fork', { id: 'main', isActive: true }, 's');
    expect(store.messages).toEqual([]);
    await vi.waitFor(() => expect(store.messages).toEqual([{ id: 'main-message' }]));
    expect(store.conversations).toEqual([{ id: 'main', isActive: true }]);
  });

  it('does not apply a slow local activation after a newer remote activation', async () => {
    const store = useSessionsStore();
    store.viewedSessionId = 's'; store.currentSession = { id: 's' };
    store.activeConversationId = 'main';
    const update = deferred();
    api.updateConversation.mockReturnValue(update.promise);
    api.getConversationMessages.mockResolvedValue([{ id: 'remote-message' }]);
    api.getSessionWorkLogs.mockResolvedValue({ remote: [] });
    const pending = store.switchConversation('s', 'local');
    store.addConversation({ id: 'remote', sessionId: 's', isActive: true });
    await vi.waitFor(() => expect(store.messages).toEqual([{ id: 'remote-message' }]));
    update.resolve({ id: 'local' });
    await pending;
    expect(store.activeConversationId).toBe('remote');
    expect(store.messages).toEqual([{ id: 'remote-message' }]);
  });

  it('does not let a late local fork response supersede a newer activation', async () => {
    const store = useSessionsStore();
    store.viewedSessionId = 's'; store.currentSession = { id: 's' };
    store.activeConversationId = 'main';
    const response = deferred();
    api.branchConversation.mockReturnValue(response.promise);
    api.getConversationMessages.mockResolvedValue([{ id: 'remote-message' }]);
    api.getSessionWorkLogs.mockResolvedValue({ remote: [] });
    const pending = store.branchConversation('s', 'main', { messageId: 'answer' });
    store.addConversation({ id: 'remote', sessionId: 's', isActive: true });
    await vi.waitFor(() => expect(store.messages).toEqual([{ id: 'remote-message' }]));
    response.resolve({ id: 'fork', sessionId: 's', isActive: true });
    await pending;
    expect(store.activeConversationId).toBe('remote');
    expect(store.messages).toEqual([{ id: 'remote-message' }]);
  });

  it('deduplicates a create event followed by its HTTP response', async () => {
    const store = useSessionsStore();
    store.viewedSessionId = 's'; store.currentSession = { id: 's' }; store.activeConversationId = 'main';
    const response = deferred();
    api.createConversation.mockReturnValue(response.promise);
    api.getConversationMessages.mockResolvedValue([]);
    api.getSessionWorkLogs.mockResolvedValue({});
    const pending = store.createConversation('s');
    const created = { id: 'new', sessionId: 's', isActive: true };
    store.addConversation(created);
    response.resolve(created);
    await pending;
    expect(store.conversations.filter(c => c.id === 'new')).toHaveLength(1);
    expect(api.getConversationMessages).toHaveBeenCalledTimes(1);
  });

  it('does not replace a newer activation after a local deletion', async () => {
    const store = useSessionsStore();
    store.viewedSessionId = 's'; store.currentSession = { id: 's' }; store.activeConversationId = 'old';
    store.conversations = [{ id: 'old', isActive: true }, { id: 'main' }, { id: 'remote' }];
    const list = deferred();
    api.deleteConversation.mockResolvedValue(); api.getConversations.mockReturnValue(list.promise);
    api.getConversationMessages.mockResolvedValue([{ id: 'remote-message' }]); api.getSessionWorkLogs.mockResolvedValue({});
    const pending = store.deleteConversation('s', 'old');
    await vi.waitFor(() => expect(api.getConversations).toHaveBeenCalled());
    store.updateConversation({ id: 'remote', sessionId: 's', isActive: true });
    await vi.waitFor(() => expect(store.messages).toEqual([{ id: 'remote-message' }]));
    list.resolve([{ id: 'main', isActive: true }, { id: 'remote' }]);
    await pending;
    expect(store.activeConversationId).toBe('remote');
    expect(store.messages).toEqual([{ id: 'remote-message' }]);
  });

  it('ignores an initial history and conversation list after a remote activation', async () => {
    const store = useSessionsStore();
    store.viewedSessionId = 's'; store.currentSession = { id: 's' }; store.activeConversationId = 'main';
    const oldMessages = deferred(); const oldList = deferred();
    api.getConversationMessages.mockReturnValueOnce(oldMessages.promise).mockResolvedValueOnce([{ id: 'fork-message' }]);
    api.getConversations.mockReturnValue(oldList.promise);
    api.getSessionWorkLogs.mockResolvedValue({});
    const history = store.fetchMessages('s'); const list = store.fetchConversations('s');
    store.addConversation({ id: 'fork', sessionId: 's', isActive: true });
    await vi.waitFor(() => expect(store.messages).toEqual([{ id: 'fork-message' }]));
    oldMessages.resolve([{ id: 'main-later', sessionId: 's' }]);
    oldList.resolve([{ id: 'main', isActive: true }]);
    await Promise.all([history, list]);
    expect(store.activeConversationId).toBe('fork');
    expect(store.messages).toEqual([{ id: 'fork-message' }]);
  });

  it('shows messages independently of slow logs and preserves live messages', async () => {
    const store = useSessionsStore();
    store.viewedSessionId = 's'; store.currentSession = { id: 's' };
    const logs = deferred();
    api.getConversationMessages.mockResolvedValue([{ id: 'snapshot' }]);
    api.getSessionWorkLogs.mockReturnValue(logs.promise);
    const pending = store.activateConversationHistory('s', 'fork');
    await vi.waitFor(() => expect(store.messages).toEqual([{ id: 'snapshot' }]));
    store.addMessage({ id: 'live', sessionId: 's' });
    logs.resolve({}); await pending;
    expect(store.messages.map(m => m.id)).toEqual(['snapshot', 'live']);
  });

});
