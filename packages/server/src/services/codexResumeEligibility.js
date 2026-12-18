export function isCodexThreadId(handle) {
  return typeof handle === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(handle);
}

export function canResumeConversation(agentType, agent, handle, modelChanged) {
  if (!handle || modelChanged || !agent.supportsResume()) return false;
  return agentType !== 'codex' || isCodexThreadId(handle);
}
