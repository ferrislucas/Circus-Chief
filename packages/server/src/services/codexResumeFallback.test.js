import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const wsMocks = vi.hoisted(() => ({
  broadcastToSession: vi.fn(),
  broadcastToProject: vi.fn(),
}));

vi.mock('../ws/index.js', () => ({
  WebSocketManager: class {},
  webSocketManager: { broadcast: vi.fn(), broadcastToSession: vi.fn(), broadcastToProject: vi.fn() },
  initWebSocket: vi.fn(),
  broadcast: vi.fn(),
  broadcastToSession: wsMocks.broadcastToSession,
  broadcastToProject: wsMocks.broadcastToProject,
  broadcastToSessionAndProject: vi.fn(),
  broadcastCommandRunOutput: vi.fn(),
  setCommandRunOutputAuthorizer: vi.fn(),
  getWebSocketServer: vi.fn(() => null),
}));

import { WS_MESSAGE_TYPES } from '@circuschief/shared';
import { _executeSession } from './sessionExecution.js';
import {
  CONTEXT_REPLAY_RESUME_MISS_MESSAGE,
  isRecoverableCodexResumeMiss,
  prepareCodexReplayRetry,
} from './codexResumeFallback.js';
import { SessionRepository } from '../db/SessionRepository.js';
import { MessageRepository } from '../db/MessageRepository.js';
import { ProjectRepository } from '../db/ProjectRepository.js';
import { sessions, conversations, messages } from '../database.js';
import { activeSessions, claimSessionExecution } from './sessionExecutionOwnership.js';

const STALE_THREAD_ID = '0f0e8fa1-1c2b-4d3e-9f4a-5a6b7c8d9e0f';

// An agent whose execute() always rejects with the given provider error code,
// matching agent.execute()'s async-iterable contract.
function makeThrowingAgent(code, message) {
  return {
    // eslint-disable-next-line require-yield -- always rejects before yielding
    execute: vi.fn(async function* () {
      throw Object.assign(new Error(message), { code });
    }),
    supportsResume: () => true,
    needsConversationContext: () => false,
  };
}

describe('context:replay protocol type', () => {
  it('exposes CONTEXT_REPLAY as a shared WebSocket message type', () => {
    expect(WS_MESSAGE_TYPES.CONTEXT_REPLAY).toBe('context:replay');
  });
});

describe('isRecoverableCodexResumeMiss', () => {
  const queryParams = options => ({ prompt: 'p', options });

  it('recovers a CODEX_RESUME_NOT_FOUND error that carried a resume handle', () => {
    expect(isRecoverableCodexResumeMiss(
      Object.assign(new Error('no rollout'), { code: 'CODEX_RESUME_NOT_FOUND' }),
      queryParams({ resume: STALE_THREAD_ID }),
    )).toBe(true);
  });

  it('ignores resume-miss errors without a resume handle', () => {
    expect(isRecoverableCodexResumeMiss(
      Object.assign(new Error('no rollout'), { code: 'CODEX_RESUME_NOT_FOUND' }),
      queryParams({}),
    )).toBe(false);
  });

  it('ignores unrelated provider errors even when a resume handle was set', () => {
    expect(isRecoverableCodexResumeMiss(
      Object.assign(new Error('boom'), { code: 'CODEX_CLI_EXIT' }),
      queryParams({ resume: STALE_THREAD_ID }),
    )).toBe(false);
    expect(isRecoverableCodexResumeMiss(
      Object.assign(new Error('no CLI'), { code: 'CODEX_CLI_NOT_FOUND' }),
      queryParams({ resume: STALE_THREAD_ID }),
    )).toBe(false);
    expect(isRecoverableCodexResumeMiss(null, queryParams({ resume: STALE_THREAD_ID }))).toBe(false);
  });
});

describe('prepareCodexReplayRetry', () => {
  let projectRepo;
  let sessionRepo;
  let tempDir;

  beforeEach(() => {
    vi.clearAllMocks();
    projectRepo = new ProjectRepository();
    sessionRepo = new SessionRepository();
    tempDir = projectRepo.create('Replay Retry Project', '/tmp/replay-retry').workingDirectory;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function seedConversation(sessionId, currentPrompt = 'next turn') {
    const conv = conversations.ensureActiveConversation(sessionId);
    messages.create(sessionId, 'user', 'first question', { conversationId: conv.id });
    messages.create(sessionId, 'assistant', 'first answer', { conversationId: conv.id });
    // The dispatcher persists the current user prompt before the turn runs;
    // the continuation builder drops exactly that trailing message.
    messages.create(sessionId, 'user', currentPrompt, { conversationId: conv.id });
    conversations.update(conv.id, { claudeSessionId: STALE_THREAD_ID });
    return conv;
  }

  function makeQueryParams(sessionId, prompt = 'next turn') {
    return {
      prompt,
      options: {
        cwd: tempDir,
        resume: STALE_THREAD_ID,
        model: 'gpt-5.6',
        abortController: new AbortController(),
        env: {},
      },
      sessionId,
    };
  }

  it('clears the stale handle, broadcasts context:replay, and strips resume from the retry', () => {
    const session = sessionRepo.create(projectRepo.create('P1', tempDir).id, 'Codex Session', 'Initial prompt');
    const conv = seedConversation(session.id);
    const providerQueryParams = makeQueryParams(session.id);
    const agentCallMeta = { sessionId: session.id, conversationId: conv.id, callType: 'continueSession', isResume: true, promptLength: providerQueryParams.prompt.length };

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { retryQueryParams, retryAgentCallMeta } = prepareCodexReplayRetry({ sessionId: session.id, providerQueryParams, agentCallMeta });

      // Logs the miss for diagnosis.
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('retrying with conversation transcript replay'),
        expect.objectContaining({ sessionId: session.id, conversationId: conv.id, staleThreadId: STALE_THREAD_ID }),
      );
      // Clears the stale handle BEFORE retrying.
      expect(conversations.getById(conv.id).claudeSessionId).toBeNull();
      // Notifies viewers exactly per FR-29.
      expect(wsMocks.broadcastToSession).toHaveBeenCalledExactlyOnceWith(
        session.id,
        WS_MESSAGE_TYPES.CONTEXT_REPLAY,
        {
          sessionId: session.id,
          conversationId: conv.id,
          reason: 'resume_miss',
          message: CONTEXT_REPLAY_RESUME_MISS_MESSAGE,
        },
      );
      // The retry is a fresh thread turn with transcript replay.
      expect(retryQueryParams.options.resume).toBeUndefined();
      expect(retryQueryParams.prompt.startsWith('<conversation_history>')).toBe(true);
      expect(retryQueryParams.prompt).toContain('first answer');
      expect(retryQueryParams.prompt.endsWith('next turn')).toBe(true);
      expect(retryAgentCallMeta.isResume).toBe(false);
      expect(retryAgentCallMeta.promptLength).toBe(retryQueryParams.prompt.length);
      // No duplicate user message was inserted into the conversation.
      const persisted = messages.getByConversationId(conv.id).map(m => m.content);
      expect(persisted.filter(c => c === 'next turn')).toHaveLength(1);
      expect(persisted.filter(c => c === 'replayed reply')).toHaveLength(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('falls back to the session active conversation when agentCallMeta has none', () => {
    const session = sessionRepo.create(projectRepo.create('P2', tempDir).id, 'Fallback Conv Session', 'Initial prompt');
    const conv = seedConversation(session.id);
    const providerQueryParams = makeQueryParams(session.id);

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { retryQueryParams } = prepareCodexReplayRetry({ sessionId: session.id, providerQueryParams, agentCallMeta: {} });
      expect(conversations.getById(conv.id).claudeSessionId).toBeNull();
      expect(retryQueryParams.prompt.startsWith('<conversation_history>')).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('still broadcasts a replay notice when the conversation cannot be resolved', () => {
    const sessionId = 'no-such-session';
    const providerQueryParams = makeQueryParams(sessionId);

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { retryQueryParams } = prepareCodexReplayRetry({ sessionId, providerQueryParams, agentCallMeta: {} });
      expect(retryQueryParams.options.resume).toBeUndefined();
      expect(retryQueryParams.prompt).toBe(providerQueryParams.prompt);
      expect(wsMocks.broadcastToSession).toHaveBeenCalledWith(
        sessionId,
        WS_MESSAGE_TYPES.CONTEXT_REPLAY,
        expect.objectContaining({ reason: 'resume_miss', message: CONTEXT_REPLAY_RESUME_MISS_MESSAGE }),
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('the replay retry drops resumeInstructions so the fresh thread receives the full preamble', () => {
    const sessionId = 'no-such-session';
    const providerQueryParams = {
      prompt: 'next turn',
      options: {
        cwd: tempDir,
        resume: STALE_THREAD_ID,
        resumeInstructions: 'PROJECT INSTRUCTIONS',
        systemPrompt: 'FULL PREAMBLE',
        model: 'gpt-5.6',
        abortController: new AbortController(),
        env: {},
      },
    };

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { retryQueryParams } = prepareCodexReplayRetry({ sessionId, providerQueryParams, agentCallMeta: {} });
      // The retry is unambiguously a fresh-thread turn: no resume handle and
      // no compact resume prompt — the full preamble must reach it.
      expect(retryQueryParams.options.resume).toBeUndefined();
      expect(retryQueryParams.options.resumeInstructions).toBeUndefined();
      expect(retryQueryParams.options.systemPrompt).toBe('FULL PREAMBLE');
    } finally {
      vi.restoreAllMocks();
    }
  });
});

// ── Integration: the recovery loop inside _executeSession ───────────────────

describe('Codex resume-miss single-retry recovery (FR-26/FR-29/AC-16)', () => {
  let projectRepo;
  let sessionRepo;
  let messageRepo;
  let tempDir;
  let project;

  beforeEach(() => {
    vi.clearAllMocks();
    projectRepo = new ProjectRepository();
    sessionRepo = new SessionRepository();
    messageRepo = new MessageRepository();
    project = projectRepo.create('Recovery Integration', '/tmp/recovery-integration');
    tempDir = project.workingDirectory;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [sessionId] of activeSessions) activeSessions.delete(sessionId);
  });

  function seedResumableConversation(sessionId, currentPrompt = 'next turn') {
    const conv = conversations.ensureActiveConversation(sessionId);
    messages.create(sessionId, 'user', 'earlier question', { conversationId: conv.id });
    messages.create(sessionId, 'assistant', 'earlier answer', { conversationId: conv.id });
    // The dispatcher persists the current user prompt before the turn runs;
    // the continuation builder drops exactly that trailing message.
    messages.create(sessionId, 'user', currentPrompt, { conversationId: conv.id });
    conversations.update(conv.id, { claudeSessionId: STALE_THREAD_ID });
    return conv;
  }

  const noopCallbacks = () => ({
    handleTemplateTriggerIfNeeded: async () => {},
    handleAutoSendIfNeeded: async () => false,
  });

  function makeAgent() {
    return {
      execute: vi.fn(async function* (queryParams) {
        if (queryParams.options.resume) {
          throw Object.assign(new Error(`no rollout found for thread id ${queryParams.options.resume}`), { code: 'CODEX_RESUME_NOT_FOUND' });
        }
        yield { type: 'system', subtype: 'init', session_id: 'fresh-thread-1', model: 'gpt-5.6', slash_commands: [] };
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'replayed reply' }] } };
        yield { type: 'result', subtype: 'success' };
      }),
      supportsResume: () => true,
      needsConversationContext: () => false,
    };
  }

  it('retries exactly once on replay and completes the turn cleanly', async () => {
    const session = sessionRepo.create(project.id, 'Codex Recovery', 'Initial prompt', 'standard');
    const conv = seedResumableConversation(session.id);
    sessions.update(session.id, { status: 'running', agentType: 'codex' });
    const agent = makeAgent();
    const prompt = 'next turn';
    const providerQueryParams = {
      prompt,
      options: {
        cwd: tempDir,
        resume: STALE_THREAD_ID,
        resumeInstructions: 'PROJECT INSTRUCTIONS',
        systemPrompt: 'FULL PREAMBLE',
        model: 'gpt-5.6',
        abortController: new AbortController(),
        env: {},
      },
    };
    claimSessionExecution(session.id, providerQueryParams.options.abortController);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const result = await _executeSession({
        sessionId: session.id,
        agent,
        queryParams: providerQueryParams,
        agentCallMeta: { sessionId: session.id, conversationId: conv.id, callType: 'continueSession', agentType: 'codex', promptLength: prompt.length },
        controller: providerQueryParams.options.abortController,
        workingDirectory: tempDir,
        callbacks: noopCallbacks(),
      });

      // The retry happened exactly once and ran with the replay prompt.
      expect(agent.execute).toHaveBeenCalledTimes(2);
      const secondCall = agent.execute.mock.calls[1][0];
      expect(secondCall.options.resume).toBeUndefined();
      // The compact resume prompt is dropped with the stale handle; the full
      // preamble must reach the fresh thread (FR-27).
      expect(secondCall.options.resumeInstructions).toBeUndefined();
      expect(secondCall.options.systemPrompt).toBe('FULL PREAMBLE');
      expect(secondCall.prompt.startsWith('<conversation_history>')).toBe(true);
      expect(secondCall.prompt.endsWith(prompt)).toBe(true);
      // The stale handle is cleared, not replaced with junk.
      expect(conversations.getById(conv.id).claudeSessionId).toBe('fresh-thread-1');
      // Viewers were told the turn continued from the transcript.
      expect(wsMocks.broadcastToSession).toHaveBeenCalledWith(
        session.id,
        WS_MESSAGE_TYPES.CONTEXT_REPLAY,
        expect.objectContaining({ reason: 'resume_miss', message: CONTEXT_REPLAY_RESUME_MISS_MESSAGE }),
      );
      // The turn completed cleanly: no error status, no replayed error.
      expect(sessionRepo.getById(session.id).status).not.toBe('error');
      expect(sessionRepo.getById(session.id).error).toBeNull();
      // A clean turn returns no structured failure/reschedule receipt.
      expect(result).toBeUndefined();
      // The streamed assistant output landed once (no duplicate output).
      const contents = messageRepo.getByConversationId(conv.id).map(m => m.content);
      expect(contents.filter(c => c === 'replayed reply')).toHaveLength(1);
      // The miss is logged for diagnosis.
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('retrying with conversation transcript replay'),
        expect.objectContaining({ sessionId: session.id }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('stores the fresh thread id captured from system/init', async () => {
    const session = sessionRepo.create(project.id, 'Codex Recovery Pin', 'Initial prompt', 'standard');
    const conv = seedResumableConversation(session.id);
    sessions.update(session.id, { status: 'running', agentType: 'codex' });
    const agent = makeAgent();
    const controller = new AbortController();
    claimSessionExecution(session.id, controller);
    await _executeSession({
      sessionId: session.id,
      agent,
      queryParams: {
        prompt: 'next turn',
        options: { cwd: tempDir, resume: STALE_THREAD_ID, model: 'gpt-5.6', abortController: controller, env: {} },
      },
      agentCallMeta: { sessionId: session.id, conversationId: conv.id, callType: 'continueSession', agentType: 'codex' },
      controller,
      workingDirectory: tempDir,
      callbacks: noopCallbacks(),
    });
    // streamEventHandler pins system/init session ids onto the active conversation.
    expect(conversations.getById(conv.id).claudeSessionId).toBe('fresh-thread-1');
  });

  it('does not loop: a CODEX_RESUME_NOT_FOUND on the replay retry propagates', async () => {
    const session = sessionRepo.create(project.id, 'Codex No Loop', 'Initial prompt', 'standard');
    seedResumableConversation(session.id);
    sessions.update(session.id, { status: 'running', agentType: 'codex' });
    const agent = makeThrowingAgent('CODEX_RESUME_NOT_FOUND', 'no rollout found for thread id x');
    const controller = new AbortController();
    claimSessionExecution(session.id, controller);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(_executeSession({
        sessionId: session.id,
        agent,
        queryParams: {
          prompt: 'next turn',
          options: { cwd: tempDir, resume: STALE_THREAD_ID, model: 'gpt-5.6', abortController: controller, env: {} },
        },
        agentCallMeta: { sessionId: session.id, callType: 'continueSession', agentType: 'codex' },
        controller,
        workingDirectory: tempDir,
        callbacks: noopCallbacks(),
      })).rejects.toMatchObject({ code: 'CODEX_RESUME_NOT_FOUND' });
      expect(agent.execute).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('does not recover when the controller aborted before the error arrived', async () => {
    const session = sessionRepo.create(project.id, 'Codex Abort Guard', 'Initial prompt', 'standard');
    const conv = seedResumableConversation(session.id);
    sessions.update(session.id, { status: 'running', agentType: 'codex' });
    const controller = new AbortController();
    const agent = makeThrowingAgent('CODEX_RESUME_NOT_FOUND', 'no rollout found for thread id x');
    const originalExecute = agent.execute;
    agent.execute = vi.fn(async function* (queryParams) {
      // Abort before the provider error so the turn looks user-cancelled.
      controller.abort();
      yield* originalExecute(queryParams);
    });
    claimSessionExecution(session.id, controller);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(_executeSession({
        sessionId: session.id,
        agent,
        queryParams: {
          prompt: 'next turn',
          options: { cwd: tempDir, resume: STALE_THREAD_ID, model: 'gpt-5.6', abortController: controller, env: {} },
        },
        agentCallMeta: { sessionId: session.id, conversationId: conv.id, callType: 'continueSession', agentType: 'codex' },
        controller,
        workingDirectory: tempDir,
        callbacks: noopCallbacks(),
      })).rejects.toMatchObject({ code: 'CODEX_RESUME_NOT_FOUND' });
      expect(agent.execute).toHaveBeenCalledTimes(1);
      // No state was cleared and no replay notice was broadcast.
      expect(conversations.getById(conv.id).claudeSessionId).toBe(STALE_THREAD_ID);
      expect(wsMocks.broadcastToSession).not.toHaveBeenCalledWith(
        session.id,
        WS_MESSAGE_TYPES.CONTEXT_REPLAY,
        expect.anything(),
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each(['CODEX_CLI_NOT_FOUND', 'CODEX_CLI_EXIT'])('treats %s as terminal (no replay retry)', async (code) => {
    const session = sessionRepo.create(project.id, `Codex Non-Miss ${code}`, 'Initial prompt', 'standard');
    const conv = seedResumableConversation(session.id);
    sessions.update(session.id, { status: 'running', agentType: 'codex' });
    const agent = makeThrowingAgent(
      code,
      code === 'CODEX_CLI_NOT_FOUND' ? 'Codex CLI not found' : 'fatal CLI error',
    );
    const controller = new AbortController();
    claimSessionExecution(session.id, controller);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(_executeSession({
        sessionId: session.id,
        agent,
        queryParams: {
          prompt: 'next turn',
          options: { cwd: tempDir, resume: STALE_THREAD_ID, model: 'gpt-5.6', abortController: controller, env: {} },
        },
        agentCallMeta: { sessionId: session.id, conversationId: conv.id, callType: 'continueSession', agentType: 'codex' },
        controller,
        workingDirectory: tempDir,
        callbacks: noopCallbacks(),
      })).rejects.toMatchObject({ code });
      expect(agent.execute).toHaveBeenCalledTimes(1);
      expect(conversations.getById(conv.id).claudeSessionId).toBe(STALE_THREAD_ID);
      expect(wsMocks.broadcastToSession).not.toHaveBeenCalledWith(session.id, WS_MESSAGE_TYPES.CONTEXT_REPLAY, expect.anything());
    } finally {
      vi.restoreAllMocks();
    }
  });
});
