import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getDatabase, modelProviders, projects, sessions, conversations, messages } from '../database.js';
import { sweepNonGrokDiscoveredModelsOnce } from '../db/migrations/providerMigrationHelpers.js';
import { resolveProviderFromModel, resolveProviderMetadataFromModel, resolveDurableProviderId, resolveAgentTypeFromModel, resolveTierMemberProvider, buildSessionEnv } from './sessionProvider.js';
import { reconcileAgentTypeForRun } from './sessionAgentGuard.js';
import { resolveInitialSessionModelEnv } from './sessionExecution.js';
import { agentGateway } from '../agents/AgentGateway.js';
import { continueSessionWithExistingMessage } from './sessionBranchContinue.js';
import { buildContinueModelAndEnv, prepareContinueAttempt } from './sessionContinueDispatch.js';

const model = 'claude-opus-5';

describe('historical concrete provider binding after discovery sweep', () => {
  let session;
  beforeEach(() => {
    const db = getDatabase();
    db.prepare('DELETE FROM app_settings WHERE key = ?').run('provider_models_sweep_non_grok_discovered_v1');
    if (!modelProviders.getById('anthropic-default').models.some((m) => m.modelId === model)) {
      modelProviders.addModel('anthropic-default', { modelId: model, displayName: model });
    }
    modelProviders.addModel('xai-default', { modelId: model, displayName: model, description: 'Reported by the local Grok Build CLI' });
    const project = projects.create('Historical provider', '/tmp/historical-provider');
    const row = sessions.create(project.id, 'Grok', 'prompt', 'standard');
    sessions.update(row.id, { status: 'waiting', model, providerId: 'xai-default', agentType: 'grok-build', lastExecutedModel: model, lastExecutedProviderId: 'xai-default' });
    session = sessions.getById(row.id);
    expect(sweepNonGrokDiscoveredModelsOnce(db).removed).toBe(1);
  });

  it('preserves the exact owner while excluding the row from active catalog and tiers', () => {
    expect(modelProviders.getHistoricalModel('xai-default', model)).toBeTruthy();
    expect(modelProviders.getById('xai-default').models.some((m) => m.modelId === model)).toBe(false);
    expect(modelProviders.getById('anthropic-default').models.some((m) => m.modelId === model)).toBe(true);
    expect(resolveProviderFromModel(model, session.providerId)?.id).toBe('xai-default');
    expect(resolveProviderMetadataFromModel(model, session.providerId)?.id).toBe('xai-default');
    expect(resolveDurableProviderId(model, session.providerId)).toBe('xai-default');
    expect(resolveAgentTypeFromModel(model, session.providerId)).toBe('grok-build');
    expect(() => resolveTierMemberProvider(model, session.providerId)).toThrow();
  });

  it('keeps the dispatched pair and resume eligibility for an unchanged continuation', () => {
    const result = buildContinueModelAndEnv(session, session.id, null);
    expect(result.dispatchedPair).toEqual({ model, providerId: 'xai-default' });
    expect(result.modelChanged).toBe(false);
    expect(result.session.lastExecutedProviderId).toBe('xai-default');
    expect(result.session.agentType).toBe('grok-build');
    expect(buildSessionEnv(resolveProviderFromModel(model, session.providerId), true, 'high', { shellEnv: {} }).CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
  });

  it('keeps the persisted provider for startup and draft agent reconciliation', async () => {
    sessions.update(session.id, { agentType: 'claude-code', thinkingEnabled: true, effortLevel: 'high' });
    const draft = sessions.getById(session.id);
    expect(reconcileAgentTypeForRun(draft, draft.id, null).agentType).toBe('grok-build');
    const env = await resolveInitialSessionModelEnv(draft, null);
    expect(env.sessionEnv.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
  });

  it('passes the native resume ID to the Grok continuation', async () => {
    const conversation = conversations.ensureActiveConversation(session.id);
    conversations.update(conversation.id, { claudeSessionId: 'native-grok-id' });
    const { dispatch } = await prepareContinueAttempt(session.id, { session }, {
      model: null, providerId: null, activeConversation: conversation,
      promptWithAttachments: 'continue', workingDirectory: '/tmp',
      controller: new AbortController(), firstAttempt: true,
    });
    expect(dispatch.agentType).toBe('grok-build');
    expect(dispatch.queryParams.options.resume).toBe('native-grok-id');
    expect(dispatch.agentCallMeta.isResume).toBe(true);
  });

  it('retains fallback and built-in Anthropic identity for non-owning hints', () => {
    for (const hint of [null, 'missing-provider', 'openai-default']) {
      expect(resolveDurableProviderId(model, hint)).toBe('anthropic-default');
      expect(resolveAgentTypeFromModel(model, hint)).toBe('claude-code');
    }
    expect(resolveProviderFromModel(model, 'anthropic-default')).toBeNull();
    expect(resolveDurableProviderId(model, 'anthropic-default')).toBe('anthropic-default');
  });

  it('resumes and streams through the existing-message continuation', async () => {
    const conversation = conversations.ensureActiveConversation(session.id);
    conversations.update(conversation.id, { claudeSessionId: 'native-branch-id' });
    messages.create(session.id, 'user', 'continue', { conversationId: conversation.id });
    const execute = vi.fn(async function* () {
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Grok streamed response' }] } };
      yield { type: 'result', subtype: 'success' };
    });
    const spy = vi.spyOn(agentGateway, 'createAgent').mockReturnValue({
      execute, supportsResume: () => true, needsConversationContext: () => false,
    });
    try {
      await continueSessionWithExistingMessage(session.id, conversation.id, '/tmp', { callbacks: {} });
      expect(spy.mock.calls[0][0]).toBe('grok-build');
      expect(execute.mock.calls[0][0].options.resume).toBe('native-branch-id');
      expect(sessions.getById(session.id).lastExecutedProviderId).toBe('xai-default');
      expect(messages.getBySessionId(session.id).some((message) => message.content?.includes('Grok streamed response'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('invalidates the resume chain for a genuinely changed model', () => {
    modelProviders.addModel('xai-default', { modelId: 'grok-new', displayName: 'Grok New' });
    const result = buildContinueModelAndEnv(session, session.id, 'grok-new', { providerId: 'xai-default' });
    expect(result.modelChanged).toBe(true);
    expect(result.dispatchedPair).toEqual({ model: 'grok-new', providerId: 'xai-default' });
  });
});
