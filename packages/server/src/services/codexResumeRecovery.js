import { conversations } from '../database.js';
import { broadcastToSession } from '../websocket.js';
import { WS_MESSAGE_TYPES } from '@circuschief/shared';
import { buildConversationContextForContinuation } from './conversationContext.js';
import { isCodexThreadId } from './codexResumeEligibility.js';

/** Retry a missing Codex thread once, within the owning turn. */
export async function executeWithCodexResumeRecovery({ query, controller, execute, clear, notify, replay }) {
  try {
    return await execute(query);
  } catch (error) {
    if (!query.options?.resume || error.code !== 'CODEX_RESUME_NOT_FOUND' || controller.signal.aborted) throw error;
    clear();
    notify();
    const { resume: _resume, ...options } = query.options;
    return execute({ ...query, prompt: replay() + query.prompt, options });
  }
}

export function executeProviderWithCodexRecovery({ sessionId, agentCallMeta, query, controller, execute }) {
  const conversationId = agentCallMeta?.conversationId;
  if (agentCallMeta?.agentType !== 'codex' || !conversationId) return execute(query);
  return executeWithCodexResumeRecovery({
    query, controller, execute,
    clear: () => conversations.update(conversationId, { claudeSessionId: null }),
    notify: () => broadcastToSession(sessionId, WS_MESSAGE_TYPES.CONTEXT_REPLAY, { sessionId, conversationId }),
    replay: () => buildConversationContextForContinuation(conversationId),
  });
}

export function preserveLegacyCodexHandle(sessionId, agentType, event) {
  if (agentType !== 'codex' || event.type !== 'system' || event.subtype !== 'init') return event;
  const handle = conversations.getActiveBySessionId(sessionId)?.claudeSessionId;
  return handle && !isCodexThreadId(handle) ? { ...event, preserveSessionId: true } : event;
}
