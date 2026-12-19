import { createClaudeCodeSpawner } from './nodeSpawnHelper.js';
import { DEFAULT_SYSTEM_PROMPT } from '@circuschief/shared';
import { resolveClaudeMcpServers, resolveCodexMcpServers } from './claudeMcpConfigResolver.js';
import {
  buildSystemPromptConfig,
  PLAN_MODE_PROMPT,
  getGeminiApprovalModeForSession,
  getMuseApprovalModeForSession,
  getPermissionModeForSession,
  getSandboxModeForSession,
} from './sessionPrompts.js';
import { isE2ESpawnCaptureEnabled } from './e2eSpawnCapture.js';
import { buildInteractionCallbacks } from './promptCallbacks.js';

/**
 * `pw.sh` always sets VCR_MODE=replay by default for E2E runs. The scripted
 * spawn-capture seam (e2eSpawnCapture.js — see model-tiers-e2e-coverage-plan.md
 * Phase 1) needs the REAL requested model to reach the spawn helpers so it can
 * be matched against a per-(providerId, modelId) scripted outcome; forcing the
 * fixed VCR cassette model here would silently break that. Mirrors the same
 * gate `sessionExecution.js#createAgentForSession` already uses to skip the
 * VCRAgentAdapter wrapper when spawn capture is enabled.
 */
function isVcrModeActive() {
  return Boolean(process.env.VCR_MODE) && !isE2ESpawnCaptureEnabled();
}

/**
 * Build query parameters for the Claude Code adapter.
 * @returns {Object}
 */
function buildClaudeCodeQueryParams({
  prompt, workingDirectory, controller, session, sessionId, systemPrompt,
  model, sessionEnv, resumeSessionId = null, claudeMcpConfigHomeDirectory,
  conversationId = null,
}) {
  const isVCR = isVcrModeActive();
  const effectiveModel = isVCR ? 'claude-haiku-4-5-20251001' : model;
  const { mcpServers } = resolveClaudeMcpServers({
    workingDirectory,
    ...(claudeMcpConfigHomeDirectory ? { homeDirectory: claudeMcpConfigHomeDirectory } : {}),
  });

  return {
    prompt,
    options: {
      cwd: workingDirectory,
      abortController: controller,
      includePartialMessages: true,
      permissionMode: getPermissionModeForSession(session.mode),
      // The provider allowance observer attributes in-stream rate-limit
      // events to the provider configured for this session.
      providerId: session?.providerId ?? null,
      // Match normal Claude Code CLI behavior: load user-level settings
      // such as configured MCP servers, then project/local overrides.
      settingSources: ['user', 'project', 'local'],
      ...(resumeSessionId && { resume: resumeSessionId }),
      env: sessionEnv,
      spawnClaudeCodeProcess: createClaudeCodeSpawner(),
      model: effectiveModel,
      systemPrompt: buildSystemPromptConfig(sessionId, session.projectId, systemPrompt, session.mode),
      ...buildInteractionCallbacks({ sessionId, conversationId }),
      toolConfig: { askUserQuestion: { previewFormat: 'markdown' } },
      ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
    },
  };
}

/**
 * Build query parameters for the Codex adapter.
 *
 * Forwards the current CLI configuration and any eligible native thread handle.
 * Claude-specific options are not passed to the Codex adapter.
 *
 * @returns {Object}
 */
function buildCodexQueryParams({
  prompt, workingDirectory, controller, session, sessionId, systemPrompt, model, sessionEnv,
  claudeMcpConfigHomeDirectory, resumeSessionId = null,
}) {
  const isVCR = isVcrModeActive();
  const effectiveModel = isVCR ? 'gpt-4o-mini' : model;
  const { mcpServers } = resolveCodexMcpServers({
    workingDirectory,
    ...(claudeMcpConfigHomeDirectory ? { homeDirectory: claudeMcpConfigHomeDirectory } : {}),
  });

  return {
    prompt,
    options: {
      cwd: workingDirectory,
      abortController: controller,
      env: sessionEnv,
      model: effectiveModel,
      // The adapter must observe against the provider configured for this
      // session, never a display name or process-wide default.
      providerId: session?.providerId ?? null,
      effortLevel: session?.effortLevel ?? null,
      systemPrompt: buildSystemPromptConfig(sessionId, session.projectId, systemPrompt, session.mode),
      sandboxMode: getSandboxModeForSession(session?.mode),
      ...(resumeSessionId && { resumeInstructions: [session?.mode === 'plan' ? PLAN_MODE_PROMPT : '', systemPrompt || DEFAULT_SYSTEM_PROMPT].filter(Boolean).join('\n\n') }),
      ...(resumeSessionId && { resume: resumeSessionId }),
      ...(Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
    },
  };
}

/**
 * Build query parameters for the Gemini adapter.
 *
 * Gemini CLI is prompt-driven via `-p` flag. It does not need Claude-specific
 * options (permissionMode, settingSources, resume) or Codex-specific options
 * (sandboxMode, effortLevel).
 *
 * @returns {Object}
 */
function buildGeminiQueryParams({
  prompt, workingDirectory, controller, session, sessionId, systemPrompt, model, sessionEnv,
}) {
  const isVCR = isVcrModeActive();
  const effectiveModel = isVCR ? 'gemini-2.5-flash' : model;

  return {
    prompt,
    options: {
      cwd: workingDirectory,
      abortController: controller,
      env: sessionEnv,
      model: effectiveModel,
      approvalMode: getGeminiApprovalModeForSession(session?.mode),
      systemPrompt: buildSystemPromptConfig(sessionId, session.projectId, systemPrompt, session.mode),
    },
  };
}

/**
 * Build query parameters for the Muse adapter (`muse exec` transport).
 *
 * Exec persists its native history under a caller-supplied UUID, so the
 * adapter needs the workspace root, model, approval posture, and optional
 * resume handle — not Claude-specific options (permissionMode,
 * settingSources) or Codex-specific ones (sandboxMode). The CLI has no
 * dedicated system-prompt field, so the composed system prompt is forwarded
 * in `options.systemPrompt` and the adapter prepends it to the user turn
 * (same `composeCliPrompt` parity as the Codex/Gemini CLI adapters).
 *
 * Exec is headless: there is deliberately no `canUseTool` interaction
 * callback (unlike the Claude path) — gated modes enforce policy via CLI
 * flags (`--approval-mode`, `--disable-write`) and denials surface as run
 * failures, never as interactive prompts.
 *
 * @returns {Object}
 */
function buildMuseQueryParams({
  prompt, workingDirectory, controller, session, sessionId, systemPrompt, model, sessionEnv,
  resumeSessionId = null,
}) {
  const isVCR = Boolean(process.env.VCR_MODE);
  const effectiveModel = isVCR ? 'muse-spark-1.3' : model;

  return {
    prompt,
    options: {
      cwd: workingDirectory,
      abortController: controller,
      env: sessionEnv,
      model: effectiveModel,
      effortLevel: session?.effortLevel ?? null,
      approvalMode: getMuseApprovalModeForSession(session?.mode),
      systemPrompt: buildSystemPromptConfig(sessionId, session.projectId, systemPrompt, session.mode),
      ...(resumeSessionId ? { resume: resumeSessionId } : {}),
    },
  };
}

function buildGrokQueryParams({
  prompt, workingDirectory, controller, session, sessionId, systemPrompt, model, sessionEnv,
  resumeSessionId = null, conversationId = null,
}) {
  return {
    prompt,
    options: {
      cwd: workingDirectory,
      abortController: controller,
      env: sessionEnv,
      model,
      effortLevel: session?.effortLevel && session.effortLevel !== 'auto' ? session.effortLevel : null,
      systemPrompt: buildSystemPromptConfig(sessionId, session.projectId, systemPrompt, session.mode),
      sessionId,
      conversationId,
      providerId: session?.providerId ?? null,
      ...(resumeSessionId ? { resume: resumeSessionId } : {}),
    },
  };
}

/**
 * Build query parameters for executing a session via the configured agent.
 * Shared by runSession, continueSession, and continueSessionWithExistingMessage.
 *
 * @param {Object} options
 * @param {string} options.prompt - The prompt text to send
 * @param {string} options.workingDirectory - Session working directory
 * @param {AbortController} options.controller - Abort controller for the session
 * @param {Object} options.session - Session object from DB
 * @param {string} options.sessionId - Session ID
 * @param {string|null} options.systemPrompt - Custom system prompt from project settings
 * @param {string|null} options.model - Model to use
 * @param {Object} options.sessionEnv - Environment variables for the session
 * @param {string|null} [options.resumeSessionId] - Session ID to resume (null for new session)
 * @param {string} [options.agentType] - 'claude-code' (default) | 'codex' | 'gemini' | 'muse' | 'grok-build'
 * @returns {Object} Query parameters for agent.execute()
 */
export function buildQueryParams(options) {
  const { agentType = 'claude-code' } = options || {};
  if (agentType === 'codex') {
    return buildCodexQueryParams(options);
  }
  if (agentType === 'gemini') {
    return buildGeminiQueryParams(options);
  }
  if (agentType === 'muse') {
    return buildMuseQueryParams(options);
  }
  if (agentType === 'grok-build') {
    return buildGrokQueryParams(options);
  }
  return buildClaudeCodeQueryParams(options);
}
