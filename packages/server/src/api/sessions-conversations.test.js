import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import { projects, sessions, messages, conversations } from '../database.js';
import { createHttpTestServer } from '../../test/httpTestServer.js';

vi.mock('../services/nativeFork.js', () => ({ prepareNativeFork: vi.fn() }));
import { prepareNativeFork } from '../services/nativeFork.js';

// Mock websocket before importing the router
vi.mock('../websocket.js', () => ({
  broadcastToSession: vi.fn(),
  broadcastToProject: vi.fn(),
}));

// Mock sessionManager
vi.mock('../services/sessionManager.js', () => ({
  runSession: vi.fn().mockResolvedValue(undefined),
  continueSession: vi.fn().mockResolvedValue(undefined),
  continueSessionWithExistingMessage: vi.fn().mockResolvedValue(undefined),
  stopSession: vi.fn(),
  restartSession: vi.fn(),
  cleanupActiveSession: vi.fn(),
}));

// Mock summaryService
vi.mock('../services/summaryService.js', () => ({
  getSummary: vi.fn().mockResolvedValue(null),
  regenerateSummary: vi.fn().mockResolvedValue(null),
  cleanupSession: vi.fn(),
}));

// Import after mocks are set up
import sessionsRouter from './sessions.js';
import { continueSessionWithExistingMessage } from '../services/sessionManager.js';
import { broadcastToSession } from '../websocket.js';

describe('Sessions API - Conversation Routes (sessions-conversations.js)', () => {
  let app;
  let client;
  let closeServer;
  let project;
  let session;
  // Keep the remaining request call sites on the explicitly owned listener.
  const request = () => client;

  beforeEach(async () => {
    vi.clearAllMocks();

    app = express();
    app.use(express.json());
    app.use('/api/sessions', sessionsRouter);
    ({ client, close: closeServer } = await createHttpTestServer(app));

    project = projects.create('Test Project', '/tmp/test');
    session = sessions.create(project.id, 'Test Session', 'Initial prompt', 'standard');
    sessions.update(session.id, { status: 'waiting' });
  });

  afterEach(async () => {
    await closeServer?.();
  });

  it.each(['starting', 'running'])('preserves conversation identity while %s', async (status) => {
    const source = conversations.create(session.id, 'Source', true);
    const other = conversations.create(session.id, 'Other', false);
    const reply = messages.create(session.id, 'assistant', 'Answer', { conversationId: source.id });
    const before = conversations.getBySessionIdWithBranchInfo(session.id);
    sessions.update(session.id, { status });
    vi.clearAllMocks();

    expect((await client.post(`/api/sessions/${session.id}/conversations`).send({})).status).toBe(400);
    expect((await client.post(`/api/sessions/${session.id}/conversations/${source.id}/branch`).send({ messageId: reply.id })).status).toBe(400);
    expect((await client.patch(`/api/sessions/${session.id}/conversations/${other.id}`).send({ isActive: true })).status).toBe(400);
    expect((await client.delete(`/api/sessions/${session.id}/conversations/${source.id}`)).status).toBe(400);
    expect(conversations.getBySessionIdWithBranchInfo(session.id)).toEqual(before);
    expect(messages.getByConversationId(source.id).map(m => m.id)).toEqual([reply.id]);
    expect(broadcastToSession).not.toHaveBeenCalled();
    expect(continueSessionWithExistingMessage).not.toHaveBeenCalled();
    expect((await client.patch(`/api/sessions/${session.id}/conversations/${source.id}`).send({ name: 'Renamed' })).status).toBe(200);
  });

  describe('GET /api/sessions/:id/conversations', () => {
    it('returns conversations for the session', async () => {
      const res = await client.get(`/api/sessions/${session.id}/conversations`);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      // Session auto-creates an initial conversation
      expect(res.body.length).toBeGreaterThanOrEqual(1);
    });

    it('returns 404 for non-existent session', async () => {
      const res = await client.get('/api/sessions/non-existent/conversations');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/sessions/:id/conversations', () => {
    it('creates a new conversation', async () => {
      const res = await client
        .post(`/api/sessions/${session.id}/conversations`)
        .send({ name: 'New Conversation' });

      expect(res.status).toBe(201);
      expect(res.body.name).toBe('New Conversation');
      expect(res.body.sessionId).toBe(session.id);
      expect(res.body.isActive).toBe(true);
    });

    it('creates conversation with null name when not provided', async () => {
      const res = await client
        .post(`/api/sessions/${session.id}/conversations`)
        .send({});

      expect(res.status).toBe(201);
      expect(res.body.name).toBeNull();
    });

    it('returns 400 when session is running', async () => {
      sessions.update(session.id, { status: 'running' });

      const res = await client
        .post(`/api/sessions/${session.id}/conversations`)
        .send({ name: 'Test' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Cannot create new conversation while session is running');
    });
  });

  describe('GET /api/sessions/:id/conversations/:convId', () => {
    it('returns conversation with message count', async () => {
      const conv = conversations.create(session.id, 'Test Conv', true);
      messages.create(session.id, 'user', 'Hello', { conversationId: conv.id });

      const res = await client
        .get(`/api/sessions/${session.id}/conversations/${conv.id}`);

      expect(res.status).toBe(200);
      expect(res.body.id).toBe(conv.id);
      expect(res.body.messageCount).toBe(1);
    });

    it('returns 404 for non-existent conversation', async () => {
      const res = await client
        .get(`/api/sessions/${session.id}/conversations/non-existent`);

      expect(res.status).toBe(404);
    });

    it('returns 404 when conversation belongs to a different session', async () => {
      const otherSession = sessions.create(project.id, 'Other', 'Prompt', 'standard');
      const conv = conversations.create(otherSession.id, 'Other Conv', true);

      const res = await client
        .get(`/api/sessions/${session.id}/conversations/${conv.id}`);

      expect(res.status).toBe(404);
    });
  });

  describe('PATCH /api/sessions/:id/conversations/:convId', () => {
    it('updates conversation name', async () => {
      const conv = conversations.create(session.id, 'Original', true);

      const res = await client
        .patch(`/api/sessions/${session.id}/conversations/${conv.id}`)
        .send({ name: 'Updated Name' });

      expect(res.status).toBe(200);
      expect(res.body.name).toBe('Updated Name');
    });

    it('blocks switching when session is running', async () => {
      const conv = conversations.create(session.id, 'Test', false);
      sessions.update(session.id, { status: 'running' });

      const res = await client
        .patch(`/api/sessions/${session.id}/conversations/${conv.id}`)
        .send({ isActive: true });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Cannot switch conversation while session is running');
    });

    it('returns 404 for non-existent conversation', async () => {
      const res = await request(app)
        .patch(`/api/sessions/${session.id}/conversations/non-existent`)
        .send({ name: 'Test' });

      expect(res.status).toBe(404);
    });
  });

  describe('DELETE /api/sessions/:id/conversations/:convId', () => {
    it('deletes a conversation', async () => {
      // Create two conversations so we can delete one
      conversations.create(session.id, 'Keep', true);
      const conv2 = conversations.create(session.id, 'Delete', false);

      const res = await request(app)
        .delete(`/api/sessions/${session.id}/conversations/${conv2.id}`);

      expect(res.status).toBe(204);
    });

    it('returns 400 when session is running', async () => {
      const conv = conversations.create(session.id, 'Test', true);
      sessions.update(session.id, { status: 'running' });

      const res = await request(app)
        .delete(`/api/sessions/${session.id}/conversations/${conv.id}`);

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Cannot delete conversation while session is running');
    });

    it('returns a routed 404 when the conversation does not exist', async () => {
      const res = await client
        .delete(`/api/sessions/${session.id}/conversations/non-existent`)
        .expect(404);

      expect(res.body).toEqual({ error: 'Conversation not found' });
    });
  });

  describe('POST /api/sessions/:id/conversations/:convId/branch', () => {
    it('finalizes a native fork and maps copied runtime IDs before broadcasting', async () => {
      const conv = conversations.create(session.id, 'Source', true);
      conversations.update(conv.id, { claudeSessionId: 'source-thread' });
      const reply = messages.create(session.id, 'assistant', 'Answer', { conversationId: conv.id, agentMessageId: 'source-reply' });
      prepareNativeFork.mockResolvedValueOnce({ handle: 'child-thread', mapping: { 'source-reply': 'child-reply' } });
      const res = await client.post(`/api/sessions/${session.id}/conversations/${conv.id}/branch`).send({ messageId: reply.id });
      expect(res.status).toBe(201);
      expect(prepareNativeFork).toHaveBeenCalledWith(expect.objectContaining({ handle: 'source-thread', messageId: 'source-reply', directory: '/tmp/test' }));
      expect(res.body).toMatchObject({ forkMode: 'native', forkModeReason: null, claudeSessionId: 'child-thread' });
      expect(messages.getByConversationId(res.body.id)[0].agentMessageId).toBe('child-reply');
      expect(broadcastToSession).toHaveBeenCalledWith(session.id, expect.anything(), expect.objectContaining({ conversation: expect.objectContaining({ forkMode: 'native' }) }));
      prepareNativeFork.mockResolvedValueOnce({ handle: 'grandchild-thread', mapping: { 'child-reply': 'grandchild-reply' } });
      const copiedReply = messages.getByConversationId(res.body.id)[0];
      const nested = await client.post(`/api/sessions/${session.id}/conversations/${res.body.id}/branch`).send({ messageId: copiedReply.id });
      expect(prepareNativeFork).toHaveBeenLastCalledWith(expect.objectContaining({ handle: 'child-thread', messageId: 'child-reply' }));
      expect(nested.body).toMatchObject({ forkMode: 'native', claudeSessionId: 'grandchild-thread' });
      expect(messages.getByConversationId(nested.body.id)[0].agentMessageId).toBe('grandchild-reply');
    });
    it('falls back to replay when the mapping omits a copied assistant ID', async () => {
      const conv = conversations.create(session.id, 'Source', true);
      conversations.update(conv.id, { claudeSessionId: 'source-thread' });
      const reply = messages.create(session.id, 'assistant', 'Answer', { conversationId: conv.id, agentMessageId: 'source-reply' });
      prepareNativeFork.mockResolvedValueOnce({ handle: 'child-thread', mapping: {} });
      const res = await client.post(`/api/sessions/${session.id}/conversations/${conv.id}/branch`).send({ messageId: reply.id });
      expect(res.body).toMatchObject({ forkMode: 'replay', forkModeReason: 'Native transcript mapping was incomplete', claudeSessionId: null });
      expect(messages.getByConversationId(res.body.id)[0].agentMessageId).toBeNull();
    });
    it.each(['running', 'starting'])('does not create or broadcast a fork when the session becomes %s during preparation', async (status) => {
      const conv = conversations.create(session.id, 'Source', true);
      const reply = messages.create(session.id, 'assistant', 'Answer', { conversationId: conv.id });
      prepareNativeFork.mockImplementationOnce(async () => {
        sessions.update(session.id, { status });
        return { reason: 'Native forking failed' };
      });
      const before = conversations.getBySessionId(session.id).length;
      const res = await client.post(`/api/sessions/${session.id}/conversations/${conv.id}/branch`).send({ messageId: reply.id });
      expect(res.status).toBe(400);
      expect(conversations.getById(conv.id).isActive).toBe(true);
      expect(continueSessionWithExistingMessage).not.toHaveBeenCalled();
      expect(conversations.getBySessionId(session.id)).toHaveLength(before);
      expect(broadcastToSession).not.toHaveBeenCalled();
    });
    it.each([
      ['draft autosave', () => sessions.update(session.id, { pendingPrompt: 'typed draft' }), 201],
      ['new message', (conv) => messages.create(session.id, 'user', 'late', { conversationId: conv.id }), 409],
      ['active conversation', () => conversations.create(session.id, 'Other', true), 409],
      ['status', () => sessions.update(session.id, { status: 'error' }), 409],
    ])('handles %s during preparation', async (_label, mutate, expected) => {
      const conv = conversations.create(session.id, 'Source', true);
      const reply = messages.create(session.id, 'assistant', 'Answer', { conversationId: conv.id });
      prepareNativeFork.mockImplementationOnce(async () => { mutate(conv); return { reason: 'Native forking failed' }; });
      const before = conversations.getBySessionId(session.id).length;
      const res = await client.post(`/api/sessions/${session.id}/conversations/${conv.id}/branch`).send({ messageId: reply.id });
      expect(res.status).toBe(expected);
      if (expected === 201) {
        expect(res.body.forkMode).toBe('replay');
        expect(conversations.getById(conv.id).isActive).toBe(false);
        expect(conversations.getBySessionId(session.id)).toHaveLength(before + 1);
        expect(broadcastToSession).toHaveBeenCalledOnce();
      } else {
        expect(conversations.getBySessionId(session.id)).toHaveLength(before + (_label === 'active conversation' ? 1 : 0));
        expect(broadcastToSession).not.toHaveBeenCalled();
      }
    });
    it('creates an active fork through the selected reply without dispatching a turn', async () => {
      const conv = conversations.create(session.id, 'Source', true);
      messages.create(session.id, 'user', 'Question', { conversationId: conv.id });
      const reply = messages.create(session.id, 'assistant', 'Answer', { conversationId: conv.id });
      const res = await client.post(`/api/sessions/${session.id}/conversations/${conv.id}/branch`)
        .send({ messageId: reply.id });
      expect(res.status).toBe(201);
      expect(res.body.isActive).toBe(true);
      expect(conversations.getById(conv.id).isActive).toBe(false);
      expect(messages.getByConversationId(res.body.id).map(m => m.content)).toEqual(['Question', 'Answer']);
      expect(continueSessionWithExistingMessage).not.toHaveBeenCalled();
    });
    it('returns 400 when messageId is missing', async () => {
      const conv = conversations.create(session.id, 'Test', true);

      const res = await client
        .post(`/api/sessions/${session.id}/conversations/${conv.id}/branch`)
        .send({ prompt: 'branch prompt' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('messageId is required');
    });

    it('returns 400 when the branch point is missing from the conversation', async () => {
      const conv = conversations.create(session.id, 'Test', true);

      const res = await client
        .post(`/api/sessions/${session.id}/conversations/${conv.id}/branch`)
        .send({ messageId: 'msg-1' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Branch point message not found in conversation');
    });

    it('returns 400 when session is running', async () => {
      const conv = conversations.create(session.id, 'Test', true);
      sessions.update(session.id, { status: 'running' });

      const res = await client
        .post(`/api/sessions/${session.id}/conversations/${conv.id}/branch`)
        .send({ messageId: 'msg-1', prompt: 'branch' });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Cannot branch conversation while session is running');
    });

    it('returns 404 for non-existent conversation', async () => {
      const res = await client
        .post(`/api/sessions/${session.id}/conversations/non-existent/branch`)
        .send({ messageId: 'msg-1', prompt: 'branch' });

      expect(res.status).toBe(404);
    });
  });
});
