import { Router } from 'express';
import { messages, conversations, projects, sessions } from '../database.js';
import { prepareNativeFork } from '../services/nativeFork.js';
import { continueSessionWithExistingMessage } from '../services/sessionManager.js';
import { broadcastToSession } from '../websocket.js';
import { WS_MESSAGE_TYPES } from '@circuschief/shared';
import { requireSession } from '../middleware/sessionLookup.js';

const router = Router();
const isBusy = session => session.status === 'starting' || session.status === 'running';

// GET /api/sessions/:id/conversations - List all conversations for a session
router.get('/:id/conversations', requireSession, (req, res) => {
  // Use getBySessionIdWithBranchInfo to include branching metadata
  const sessionConversations = conversations.getBySessionIdWithBranchInfo(req.params.id);
  res.json(sessionConversations);
});

// POST /api/sessions/:id/conversations - Create new conversation
router.post('/:id/conversations', requireSession, async (req, res) => {
  // Block creating new conversation while session is running
  if (isBusy(req.session_)) {
    return res.status(400).json({ error: 'Cannot create new conversation while session is running' });
  }

  const { name } = req.body;

  const conversation = conversations.create(req.params.id, name || null, true);

  // Broadcast conversation created event
  broadcastToSession(req.params.id, WS_MESSAGE_TYPES.CONVERSATION_CREATED, {
    sessionId: req.params.id,
    conversation,
  });

  res.status(201).json(conversation);
});

// GET /api/sessions/:id/conversations/:convId - Get specific conversation
router.get('/:id/conversations/:convId', (req, res) => {
  const conversation = conversations.getById(req.params.convId);
  if (!conversation || conversation.sessionId !== req.params.id) {
    return res.status(404).json({ error: 'Conversation not found' });
  }

  // Include message count
  const messageCount = messages.getCountByConversationId(req.params.convId);
  res.json({ ...conversation, messageCount });
});

// PATCH /api/sessions/:id/conversations/:convId - Update conversation
router.patch('/:id/conversations/:convId', requireSession, async (req, res) => {
  const conversation = conversations.getById(req.params.convId);
  if (!conversation || conversation.sessionId !== req.params.id) {
    return res.status(404).json({ error: 'Conversation not found' });
  }

  const { name, isActive } = req.body;

  // Block switching conversation while session is running
  if (isActive && isBusy(req.session_)) {
    return res.status(400).json({ error: 'Cannot switch conversation while session is running' });
  }

  const updateData = {};
  if (name !== undefined) updateData.name = name;
  if (isActive !== undefined) updateData.isActive = isActive;

  const updated = conversations.update(req.params.convId, updateData);

  // Broadcast conversation updated event
  broadcastToSession(req.params.id, WS_MESSAGE_TYPES.CONVERSATION_UPDATED, {
    sessionId: req.params.id,
    conversation: updated,
  });

  res.json(updated);
});

// DELETE /api/sessions/:id/conversations/:convId - Delete conversation
router.delete('/:id/conversations/:convId', requireSession, (req, res) => {
  // Block deleting conversation while session is running
  if (isBusy(req.session_)) {
    return res.status(400).json({ error: 'Cannot delete conversation while session is running' });
  }

  const conversation = conversations.getById(req.params.convId);
  if (!conversation || conversation.sessionId !== req.params.id) {
    return res.status(404).json({ error: 'Conversation not found' });
  }

  // Delete and handle active conversation logic
  const newActive = conversations.deleteAndHandleActive(req.params.convId);

  // Broadcast conversation deleted event
  broadcastToSession(req.params.id, WS_MESSAGE_TYPES.CONVERSATION_DELETED, {
    sessionId: req.params.id,
    conversationId: req.params.convId,
    newActiveConversation: newActive,
  });

  res.status(204).send();
});

// POST /api/sessions/:id/conversations/:convId/branch - Create a branch from a conversation
router.post('/:id/conversations/:convId/branch', requireSession, async (req, res) => {
  // Block branching while session is running
  if (isBusy(req.session_)) {
    return res.status(400).json({ error: 'Cannot branch conversation while session is running' });
  }

  const conversation = conversations.getById(req.params.convId);
  if (!conversation || conversation.sessionId !== req.params.id) {
    return res.status(404).json({ error: 'Conversation not found' });
  }

  const { messageId, prompt } = req.body;

  if (!messageId) {
    return res.status(400).json({ error: 'messageId is required' });
  }

  if (prompt !== undefined && (typeof prompt !== 'string' || !prompt.trim())) {
    return res.status(400).json({ error: 'prompt is required' });
  }

  try {
    let nativeResult = null;
    if (prompt === undefined) {
      // Prompt-free fork: validate the branch point, attempt a native SDK
      // fork, and re-check optimistic-concurrency before any database write.
      // Sends the 4xx response itself and returns null to stop the request.
      nativeResult = await preparePromptFreeFork(req, res, conversation, messageId);
      if (nativeResult === null) return;
    }
    // Create the branch. Name is auto-generated inside the repository
    // (Fork / Fork N for forks, prompt preview for prompt branches).
    const branchConversation = conversations.branch(
      req.params.convId,
      messageId,
      { initialPrompt: prompt, nativeResult }
    );

    // Broadcast the new conversation to session subscribers
    broadcastToSession(req.params.id, WS_MESSAGE_TYPES.CONVERSATION_CREATED, {
      sessionId: req.params.id,
      conversation: branchConversation,
    });

    await autoStartBranchedConversation(req, branchConversation, prompt);

    res.status(201).json(branchConversation);
  } catch (error) {
    console.error('Branch conversation error:', error);
    res.status(400).json({ error: error.message });
  }
});

function forkGuardFingerprint(session, conversation, history, activeConversations) {
  const { status, agentType, model, providerId } = session;
  const { id, isActive, claudeSessionId } = conversation;
  const last = history.at(-1);
  return JSON.stringify({
    session: { status, agentType, model, providerId },
    activeConversationId: activeConversations.find(item => item.isActive)?.id ?? null,
    conversation: { id, isActive, claudeSessionId },
    history: { count: history.length, lastId: last?.id ?? null, lastTimestamp: last?.timestamp ?? null },
  });
}

/**
 * FR-8: prepare a native fork for a prompt-free branch. Validates the
 * turn-final branch point, runs the SDK fork, then re-checks that neither the
 * session nor the source conversation changed while preparing (the async
 * native step re-opens the race window). Returns the native fork outcome, or
 * null after sending the 4xx response.
 */
async function preparePromptFreeFork(req, res, conversation, messageId) {
  const history = messages.getByConversationId(conversation.id);
  const index = history.findIndex(message => message.id === messageId);
  if (index < 0) throw new Error('Branch point message not found in conversation');
  const next = history.slice(index + 1).find(message => message.role !== 'system');
  if (history[index].role !== 'assistant' || next?.role === 'assistant') {
    throw new Error('Branch point must be the final assistant message of a turn');
  }

  const fingerprint = forkGuardFingerprint(req.session_, conversation, history, conversations.getBySessionId(req.params.id));
  const nativeResult = await attemptNativeFork(req.session_, conversation, history, index);

  const currentSession = sessions.getById(req.params.id);
  if (currentSession && isBusy(currentSession)) {
    res.status(400).json({ error: 'Cannot branch conversation while session is running' });
    return null;
  }
  const currentConversation = conversations.getById(conversation.id);
  if (!currentSession || !currentConversation || fingerprint !== forkGuardFingerprint(
    currentSession, currentConversation, messages.getByConversationId(conversation.id), conversations.getBySessionId(req.params.id),
  )) {
    res.status(409).json({ error: 'Source conversation or session changed while creating fork' });
    return null;
  }
  return nativeResult;
}

async function attemptNativeFork(session, conversation, history, index) {
  if ((session.agentType || 'claude-code') !== 'claude-code') {
    return { reason: "This agent doesn't support native forking yet" };
  }
  const project = projects.getById(session.projectId);
  const nativeResult = await prepareNativeFork({
    handle: conversation.claudeSessionId,
    messageId: history[index].agentMessageId,
    directory: session.gitWorktree || project?.workingDirectory,
  });
  if (nativeResult?.handle && history.slice(0, index + 1).some(message => message.agentMessageId && !nativeResult.mapping?.[message.agentMessageId])) {
    return { reason: 'Native transcript mapping was incomplete' };
  }
  return nativeResult;
}

// Legacy prompt branches auto-submit the branch prompt to the agent; the
// branch already holds the user message, so
// continueSessionWithExistingMessage continues WITHOUT duplicating it.
// Prompt-free forks stay idle (the user drives the next turn). Auto-start
// failure does not fail the request — the user can send manually.
async function autoStartBranchedConversation(req, branchConversation, prompt) {
  if (prompt === undefined) return;
  try {
    const project = projects.getById(req.session_.projectId);
    const workingDirectory = req.session_.gitWorktree || project?.workingDirectory;
    if (!workingDirectory) return;
    await continueSessionWithExistingMessage(
      req.params.id,
      branchConversation.id,
      workingDirectory,
      { systemPrompt: project?.systemPrompt }
    );
  } catch (err) {
    console.error('Failed to auto-start branched conversation:', err);
  }
}

export default router;
