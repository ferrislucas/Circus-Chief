import { conversations } from '../database.js';
import { broadcastToSession } from '../websocket.js';
import { WS_MESSAGE_TYPES } from '@circuschief/shared';
import { buildConversationContextForContinuation } from './conversationContext.js';

// FR-29: the toast viewers see when a Codex turn degrades to transcript replay.
export const CONTEXT_REPLAY_RESUME_MISS_MESSAGE = "The agent's thread couldn't be restored — this turn continued from the conversation transcript.";

/**
 * FR-26 gate: only a `CODEX_RESUME_NOT_FOUND` rejection from a turn that was
 * actually attempting a native resume is recoverable. Everything else
 * (missing CLI, generic CLI exit, no resume handle) is terminal.
 */
export function isRecoverableCodexResumeMiss(error, providerQueryParams) {
  return Boolean(error?.code === 'CODEX_RESUME_NOT_FOUND' && providerQueryParams?.options?.resume);
}

/**
 * Prepare the single replay retry after a resume miss (FR-26):
 * log the miss, clear the stale thread handle, notify viewers via
 * `context:replay`, and rebuild the query params as a fresh-thread turn whose
 * prompt carries the conversation transcript. Never spawns the retry itself.
 */
export function prepareCodexReplayRetry({ sessionId, providerQueryParams, agentCallMeta }) {
  const staleThreadId = providerQueryParams?.options?.resume ?? null;
  const conversationId = agentCallMeta?.conversationId
    || conversations.getActiveBySessionId(sessionId)?.id
    || null;
  console.warn('[CodexResume] Thread could not be restored; retrying with conversation transcript replay', {
    sessionId,
    conversationId,
    staleThreadId,
  });
  if (conversationId) {
    conversations.update(conversationId, { claudeSessionId: null });
  }
  broadcastToSession(sessionId, WS_MESSAGE_TYPES.CONTEXT_REPLAY, {
    sessionId,
    conversationId,
    reason: 'resume_miss',
    message: CONTEXT_REPLAY_RESUME_MISS_MESSAGE,
  });
  // The retry is a fresh-thread turn: drop the stale handle together with the
  // compact resume prompt (FR-27) so it unambiguously receives the full preamble.
  const { resume: _strippedResume, resumeInstructions: _strippedResumeInstructions, ...optionsWithoutResume } = providerQueryParams?.options ?? {};
  const replayContext = conversationId ? buildConversationContextForContinuation(conversationId) : '';
  const retryPrompt = replayContext + (providerQueryParams?.prompt ?? '');
  return {
    retryQueryParams: { ...providerQueryParams, prompt: retryPrompt, options: optionsWithoutResume },
    retryAgentCallMeta: { ...agentCallMeta, isResume: false, promptLength: retryPrompt.length },
  };
}
