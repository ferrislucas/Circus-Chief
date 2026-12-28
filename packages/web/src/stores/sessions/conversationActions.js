import { api } from '../../composables/useApi.js';
import { reconcileWorkLogs } from './reconcileWorkLogs.js';

function isCurrentSession(store, sessionId) {
  return (!store.viewedSessionId || store.viewedSessionId === sessionId) &&
    (!store.currentSession || store.currentSession.id === sessionId);
}

function ownsGeneration(store, sessionId, generation) {
  return store.historyGeneration === generation && isCurrentSession(store, sessionId);
}

// Replace the store's messages with the fetched snapshot, keeping in-memory
// messages (live WS updates not yet in the DB read) at the front.
function mergeConversationMessages(store, messages) {
  const live = new Map(store.messages.map(message => [message.id, message]));
  store.messages = [...messages.map(message => live.get(message.id) || message),
    ...store.messages.filter(message => !messages.some(snapshot => snapshot.id === message.id))];
}


/**
 * Conversation-related actions for the sessions store.
 * These are spread directly into the Pinia store actions, so `this` refers to the store instance.
 */
export const conversationActions = {
  async activateConversationHistory(sessionId, conversationId) {
    const generation = ++this.historyGeneration;
    const loadingOwner = this.historyLoadingActive ? ++this.historyLoadingOwner : null;
    this.activeConversationId = conversationId;
    this.messages = [];
    this.workLogs = {};
    this.runningUsage = null;
    this.clearPartialThinking(sessionId);
    this.error = null;
    if (!sessionId || !conversationId) {
      if (loadingOwner !== null && this.historyLoadingOwner === loadingOwner) {
        this.historyLoadingActive = false;
        this.loading = false;
      }
      return;
    }
    const ownsRequest = () => ownsGeneration(this, sessionId, generation) && this.activeConversationId === conversationId;
    const messagesRequest = Promise.resolve(api.getConversationMessages(sessionId, conversationId)).then(messages => {
      if (!messages || !ownsRequest()) return;
      mergeConversationMessages(this, messages);
    }).catch(err => { if (ownsRequest()) this.error = err.message; }).finally(() => {
      if (loadingOwner !== null && this.historyLoadingOwner === loadingOwner) {
        this.historyLoadingActive = false;
        this.loading = false;
      }
    });
    const previousLogs = this.workLogs;
    const logsRequest = Promise.resolve(api.getSessionWorkLogs(sessionId)).then(workLogs => {
      if (!workLogs) return;
      if (!ownsRequest()) return;
      this.workLogs = reconcileWorkLogs(workLogs, previousLogs, this.workLogs);
    }).catch(err => { if (ownsRequest()) this.error = err.message; });
    await Promise.all([messagesRequest, logsRequest]);
  },
  async fetchConversations(sessionId) {
    // Pre-fetch guard: skip if user navigated away
    if (this.viewedSessionId && this.viewedSessionId !== sessionId) return;

    const generation = this.historyGeneration;
    this.error = null;
    try {
      const conversations = await api.getConversations(sessionId);

      // Post-fetch guard: discard if user navigated away during await
      if (!ownsGeneration(this, sessionId, generation)) return;

      this.conversations = conversations;
      const active = this.conversations.find((c) => c.isActive);
      const selectedId = active?.id || this.conversations[0]?.id || null;
      if (selectedId !== this.activeConversationId) {
        await this.activateConversationHistory(sessionId, selectedId);
      }
    } catch (err) {
      // Only set error/clear state if still on this session
      if (this.viewedSessionId === sessionId && ownsGeneration(this, sessionId, generation)) {
        this.error = err.message;
        this.conversations = [];
        this.activeConversationId = null;
      }
    }
  },

  async createConversation(sessionId, name = null) {
    const generation = ++this.historyGeneration;
    this.error = null;
    try {
      const conversation = await api.createConversation(sessionId, name);
      if (!ownsGeneration(this, sessionId, generation)) return conversation;
      if (!this.conversations.some(c => c.id === conversation.id)) this.conversations.push(conversation);
      this.conversations = this.conversations.map((c) => ({ ...c, isActive: c.id === conversation.id }));
      void this.activateConversationHistory(sessionId, conversation.id);
      return conversation;
    } catch (err) {
      if (ownsGeneration(this, sessionId, generation)) this.error = err.message;
      throw err;
    }
  },

  async switchConversation(sessionId, conversationId) {
    if (this.activeConversationId === conversationId) return;
    const generation = ++this.historyGeneration;
    this.error = null;
    this.runningUsage = null;
    this.clearPartialThinking(sessionId);
    this.messages = [];
    this.workLogs = {};
    try {
      await api.updateConversation(sessionId, conversationId, { isActive: true });
      if (!ownsGeneration(this, sessionId, generation)) return;
      this.conversations = this.conversations.map((c) => ({ ...c, isActive: c.id === conversationId }));
      await this.activateConversationHistory(sessionId, conversationId);
    } catch (err) {
      if (ownsGeneration(this, sessionId, generation)) this.error = err.message;
      throw err;
    }
  },

  async renameConversation(sessionId, conversationId, name) {
    this.error = null;
    try {
      const updated = await api.updateConversation(sessionId, conversationId, { name });
      const index = this.conversations.findIndex((c) => c.id === conversationId);
      if (index !== -1) this.conversations[index] = { ...this.conversations[index], ...updated };
      return updated;
    } catch (err) { this.error = err.message; throw err; }
  },

  async deleteConversation(sessionId, conversationId) {
    this.error = null;
    const generation = this.historyGeneration;
    try {
      await api.deleteConversation(sessionId, conversationId);
      if (!isCurrentSession(this, sessionId)) return;
      this.conversations = this.conversations.filter((c) => c.id !== conversationId);
      if (this.activeConversationId !== conversationId || this.historyGeneration !== generation) return;
      // The deletion response has no promoted conversation; fetch its authoritative state.
      const conversations = await api.getConversations(sessionId);
      if (!ownsGeneration(this, sessionId, generation)) return;
      this.conversations = conversations;
      const active = conversations.find(c => c.isActive) || conversations[0];
      await this.activateConversationHistory(sessionId, active?.id || null);
    } catch (err) {
      if (ownsGeneration(this, sessionId, generation)) this.error = err.message;
      throw err;
    }
  },

  async branchConversation(sessionId, conversationId, options = {}) {
    const { messageId = null, name, prompt } = options || {};
    const generation = ++this.historyGeneration;
    this.error = null;
    try {
      const branchConversation = await api.branchConversation(sessionId, conversationId, {
        messageId,
        ...(name !== undefined && name !== null ? { name } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
      });
      if (!ownsGeneration(this, sessionId, generation)) return branchConversation;
      if (!this.conversations.some((c) => c.id === branchConversation.id)) this.conversations.push(branchConversation);
      this.conversations = this.conversations.map((c) => ({ ...c, isActive: c.id === branchConversation.id }));
      void this.activateConversationHistory(sessionId, branchConversation.id);
      return branchConversation;
    } catch (err) {
      if (ownsGeneration(this, sessionId, generation)) this.error = err.message;
      throw err;
    }
  },

  updateConversation(conversation) {
    if (!conversation?.id) return;
    if (this.currentSession && conversation.sessionId && conversation.sessionId !== this.currentSession.id) return;
    const index = this.conversations.findIndex((c) => c.id === conversation.id);
    if (index !== -1) this.conversations.splice(index, 1, { ...this.conversations[index], ...conversation });
    if (conversation.isActive) {
      this.conversations = this.conversations.map((c) => ({ ...c, isActive: c.id === conversation.id }));
      if (this.activeConversationId !== conversation.id) void this.activateConversationHistory(conversation.sessionId || this.currentSession?.id, conversation.id);
    }
  },

  addConversation(conversation) {
    if (!conversation?.id) return;
    if (this.currentSession && conversation.sessionId && conversation.sessionId !== this.currentSession.id) return;
    if (!this.conversations.some((c) => c.id === conversation.id)) this.conversations.push(conversation);
    if (conversation.isActive) {
      this.conversations = this.conversations.map((c) => ({ ...c, isActive: c.id === conversation.id }));
      if (this.activeConversationId !== conversation.id) void this.activateConversationHistory(conversation.sessionId || this.currentSession?.id, conversation.id);
    }
  },

  removeConversation(conversationId, newActiveConversation = null, sessionId = null) {
    if (this.currentSession && sessionId && sessionId !== this.currentSession.id) return;
    this.conversations = this.conversations.filter((c) => c.id !== conversationId);
    if (newActiveConversation) {
      if (!this.conversations.some((c) => c.id === newActiveConversation.id)) this.conversations.push(newActiveConversation);
      this.conversations = this.conversations.map((c) => ({ ...c, isActive: c.id === newActiveConversation.id }));
      if (this.activeConversationId !== newActiveConversation.id) void this.activateConversationHistory(sessionId || this.currentSession?.id, newActiveConversation.id);
    } else if (this.activeConversationId === conversationId) {
      void this.activateConversationHistory(sessionId || this.currentSession?.id, this.conversations[0]?.id || null);
    }
  },

  clearConversations() { this.historyGeneration++; this.conversations = []; this.activeConversationId = null; },
};
