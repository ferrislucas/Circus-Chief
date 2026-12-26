import { sessions, sessionTemplates, attachments } from '../database.js';
import { resolveUsableSystemDefault } from '../services/defaultModelPolicy.js';
import * as slashCommandService from '../services/slashCommandService.js';
import { setupGitForSession } from '../services/gitSessionSetup.js';
import { resolveCommitAttributionOverrideForModel } from '../services/sessionProvider.js';
import { executeHookAsync } from '../services/hookService.js';
import { broadcastToProject } from '../websocket.js';
import { normalizeFinalErrorMessage } from '../services/visibleFinalErrorMessage.js';
import { WS_MESSAGE_TYPES, DEFAULT_RESCHEDULE_DELAY_MINUTES, DEFAULT_MAX_RESCHEDULE_COUNT } from '@circuschief/shared';

const SCHEDULED_AT_FORMAT_MESSAGE = 'scheduledAt must be a valid ISO 8601 date-time string with a timezone, for example "2026-06-12T14:00:00Z".';
const ISO_8601_DATE_TIME_WITH_TIMEZONE = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d+)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/**
 * Generate an initial session name from the prompt
 * This will be replaced by a better name when the summary is generated
 * @param {string} prompt - The user's initial prompt
 * @returns {string} A truncated version of the prompt (max 50 chars)
 */
export function generateInitialName(prompt) {
  const cleaned = prompt.trim().replace(/\s+/g, ' ');
  if (cleaned.length <= 50) return cleaned;
  const truncated = cleaned.substring(0, 50);
  const lastSpace = truncated.lastIndexOf(' ');
  return `${lastSpace > 20 ? truncated.substring(0, lastSpace) : truncated  }...`;
}

/**
 * Parse a boolean-like value from a request body field.
 * Handles true, false, 'true', 'false', and undefined/null.
 * @param {*} value - The raw value from request body
 * @returns {{ explicit: boolean, provided: boolean }} parsed result
 */
export function parseBooleanField(value) {
  if (value === true || value === 'true') return { explicit: true, provided: true };
  if (value === false || value === 'false') return { explicit: false, provided: true };
  return { explicit: undefined, provided: false };
}

/**
 * Resolve a value with cascading defaults: explicit > project default > system default
 * @param {*} explicit - Explicitly provided value
 * @param {*} projectDefault - Project-level default
 * @param {*} systemDefault - System-level default
 * @returns {*} The resolved value
 */
export function resolveDefault(explicit, projectDefault, systemDefault) {
  if (explicit) return explicit;
  if (projectDefault) return projectDefault;
  return systemDefault;
}

/**
 * Normalize provider IDs from JSON or multipart request fields.
 * @param {*} value - Raw providerId value
 * @returns {string|null|undefined}
 */
export function normalizeProviderId(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new TypeError('providerId must be a string or null');
  }
  return value;
}

/**
 * Resolve thinkingEnabled with special boolean handling.
 * @param {object} body - Request body
 * @param {object|null} projectDefs - Project defaults
 * @param {object} systemDefaults - System defaults
 * @returns {boolean}
 */
export function resolveThinkingEnabled(body, projectDefs, systemDefaults) {
  const thinkingParsed = parseBooleanField(body.thinkingEnabled);
  if (thinkingParsed.provided) {
    return thinkingParsed.explicit;
  }
  if (projectDefs?.thinkingEnabled !== undefined && projectDefs?.thinkingEnabled !== null) {
    return projectDefs.thinkingEnabled;
  }
  return systemDefaults.thinkingEnabled;
}

function hasValidDateParts(year, month, day) {
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day;
}

/**
 * Parse scheduledAt from the public API contract.
 * @param {*} value - Raw scheduledAt value
 * @returns {{ value: number|undefined, error: string|null }}
 */
export function parseScheduledAt(value) {
  if (value === undefined || value === null || value === '') {
    return { value: undefined, error: null };
  }

  if (typeof value !== 'string') {
    return { value: undefined, error: SCHEDULED_AT_FORMAT_MESSAGE };
  }

  const match = ISO_8601_DATE_TIME_WITH_TIMEZONE.exec(value);
  if (!match) {
    return { value: undefined, error: SCHEDULED_AT_FORMAT_MESSAGE };
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!hasValidDateParts(year, month, day)) {
    return { value: undefined, error: SCHEDULED_AT_FORMAT_MESSAGE };
  }

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    return { value: undefined, error: SCHEDULED_AT_FORMAT_MESSAGE };
  }

  return { value: timestamp, error: null };
}

/**
 * Parse scheduling fields from request body.
 * @param {object} body - Request body
 * @returns {object} Scheduling configuration
 */
export function parseSchedulingConfig(body) {
  const scheduledAt = parseScheduledAt(body.scheduledAt);
  return {
    scheduledAt: scheduledAt.value,
    schedulingError: scheduledAt.error,
    autoRescheduleEnabled: body.autoRescheduleEnabled !== false && body.autoRescheduleEnabled !== 'false',
    rescheduleDelayMinutes: body.rescheduleDelayMinutes ? parseInt(body.rescheduleDelayMinutes, 10) : DEFAULT_RESCHEDULE_DELAY_MINUTES,
    rescheduleOnTokenLimit: body.rescheduleOnTokenLimit !== false && body.rescheduleOnTokenLimit !== 'false',
    rescheduleOnServiceError: body.rescheduleOnServiceError !== false && body.rescheduleOnServiceError !== 'false',
    maxRescheduleCount: body.maxRescheduleCount ? parseInt(body.maxRescheduleCount, 10) : DEFAULT_MAX_RESCHEDULE_COUNT,
    maxTotalTokens: body.maxTotalTokens ? parseInt(body.maxTotalTokens, 10) : null,
    rescheduleAtTokenCount: body.rescheduleAtTokenCount ? parseInt(body.rescheduleAtTokenCount, 10) : null,
  };
}

/**
 * Resolve startImmediately with special boolean handling.
 * Default is true unless overridden by project/system defaults.
 * @param {object} body - Request body
 * @param {object|null} projectDefs - Project defaults
 * @param {object} systemDefaults - System defaults
 * @returns {boolean}
 */
export function resolveStartImmediately(body, projectDefs, systemDefaults) {
  let startImmediately = body.startImmediately !== false && body.startImmediately !== 'false';
  if (body.startImmediately === undefined || body.startImmediately === null) {
    if (projectDefs?.startImmediately !== undefined && projectDefs?.startImmediately !== null) {
      startImmediately = projectDefs.startImmediately;
    } else {
      startImmediately = systemDefaults.startImmediately;
    }
  }
  return startImmediately;
}

/**
 * The fully-implicit branch of the model/provider cascade: system defaults
 * first, then the shared usable-default policy. An explicitly supplied
 * providerId keeps provider-only semantics (no invented model) — the same
 * rule as the old null-system-default path.
 * @param {{ explicitProviderId: string|null|undefined, systemModel: *, systemProviderId: string|null }} params
 * @returns {{ model: string|null, providerId: string|null }}
 */
function resolveImplicitSelection({ explicitProviderId, systemModel, systemProviderId }) {
  if (explicitProviderId !== undefined) {
    return { model: systemModel || null, providerId: explicitProviderId };
  }
  if (systemModel) {
    return { model: systemModel, providerId: systemProviderId ?? null };
  }
  if (systemProviderId) {
    return { model: null, providerId: systemProviderId };
  }
  const implicit = resolveUsableSystemDefault();
  if (!implicit) return { model: null, providerId: null };
  return { model: implicit.modelId, providerId: implicit.providerId };
}

/**
 * Build session configuration from request body, project defaults, and system defaults.
 * @param {object} body - The request body
 * @param {object|null} projectDefs - Project-level defaults
 * @param {object} systemDefaults - System-level defaults
 * @returns {object} Session configuration
 */
export function prepareSessionConfig(body, projectDefs, systemDefaults) {
  let effortLevel = resolveDefault(body.effortLevel || null, projectDefs?.effortLevel, systemDefaults.effortLevel);
  // Normalize 'auto' to null
  if (effortLevel === 'auto') {
    effortLevel = null;
  }

  const explicitProviderId = normalizeProviderId(body.providerId);
  const projectProviderId = normalizeProviderId(projectDefs?.providerId);
  const systemProviderId = normalizeProviderId(systemDefaults.providerId);
  // An explicitly chosen provider is never dropped: it wins over the default
  // cascades even when the model itself is defaulted (providerId-only
  // creation persists the provider as session metadata). Tier bindings still
  // resolve downstream — a tier-ref model always clears the provider in
  // validatePreparedConfig.
  //
  // When the whole cascade yields no model (no body model, no project
  // default, null system default), the shared implicit-default policy
  // (FRD 8) resolves one usable (model, provider) pair from the live
  // catalog — an OpenAI-only install dispatches the OpenAI model, not a
  // Claude alias. Nothing is persisted as a project/system override; the
  // pair lands on the session row only. With no usable provider the pair
  // stays null and validation below fails the request with guidance (AC13).
  const selection = body.model !== undefined
    ? { model: body.model, providerId: explicitProviderId ?? null }
    : projectDefs?.model != null
      ? { model: projectDefs.model, providerId: explicitProviderId !== undefined ? explicitProviderId : (projectProviderId ?? null) }
      : resolveImplicitSelection({ explicitProviderId, systemModel: systemDefaults.model, systemProviderId });

  return {
    prompt: body.prompt,
    name: body.name,
    mode: resolveDefault(body.mode, projectDefs?.mode, systemDefaults.mode),
    model: selection.model,
    providerId: selection.providerId,
    effortLevel,
    gitBranch: resolveDefault(body.gitBranch, projectDefs?.gitBranch, null),
    gitMode: resolveDefault(body.gitMode, projectDefs?.gitMode, systemDefaults.gitMode),
    templateId: body.templateId,
    parentSessionId: body.parentSessionId || null,
    files: [],
    thinkingEnabled: resolveThinkingEnabled(body, projectDefs, systemDefaults),
    startImmediately: resolveStartImmediately(body, projectDefs, systemDefaults),
    ...parseSchedulingConfig(body),
  };
}

/**
 * Apply template overrides to session config.
 * Mutates the config object in place.
 * @param {object} configInput - Session config to modify
 */
export function applyTemplateOverrides(configInput) {
  const config = configInput;
  if (!config.templateId) return;

  const template = sessionTemplates.getById(config.templateId);
  if (!template) return;

  if (template.thinkingEnabled !== null && template.thinkingEnabled !== undefined) {
    config.thinkingEnabled = template.thinkingEnabled;
  }
  if (template.gitBranch) {
    config.gitBranch = template.gitBranch;
  }
  if (template.gitMode) {
    config.gitMode = template.gitMode;
  }
  if (template.model) {
    config.model = template.model;
    config.providerId = template.providerId ?? null;
  }
  if (template.effortLevel !== null && template.effortLevel !== undefined) {
    config.effortLevel = template.effortLevel;
    // Normalize 'auto' to null (same as prepareSessionConfig)
    if (config.effortLevel === 'auto') {
      config.effortLevel = null;
    }
  }
  config.nextTemplateId = config.templateId;
}

/**
 * Resolve the nextTemplateId from explicit body value or template-derived value.
 * @param {object} body - Request body
 * @param {string|null} derivedNextTemplateId - nextTemplateId derived from templateId
 * @returns {{ nextTemplateId: string|null, error: string|null }}
 */
export function resolveNextTemplateId(body, derivedNextTemplateId) {
  if (body.nextTemplateId === undefined) {
    return { nextTemplateId: derivedNextTemplateId, error: null };
  }

  if (body.nextTemplateId === null) {
    return { nextTemplateId: null, error: null };
  }

  // Raw body value on a non-Zod path — reject non-strings before the lookup
  // so objects cannot throw inside the database binding (500).
  if (typeof body.nextTemplateId !== 'string') {
    return { nextTemplateId: null, error: 'nextTemplateId must be a string or null' };
  }

  const nextTemplate = sessionTemplates.getById(body.nextTemplateId);
  if (!nextTemplate) {
    return { nextTemplateId: null, error: 'nextTemplateId references a non-existent template' };
  }
  return { nextTemplateId: body.nextTemplateId, error: null };
}

/**
 * Determine the initial session status based on config.
 * @param {object} config - Session config
 * @returns {string|undefined} Initial status, or undefined for default
 */
export function determineInitialStatus(config) {
  if (config.scheduledAt && config.scheduledAt > Date.now()) return 'scheduled';
  if (!config.startImmediately) return 'waiting';
  return undefined;
}

/**
 * Build the scheduling update object from config.
 * @param {object} config - Session config
 * @param {string|undefined} initialStatus - Initial session status
 * @returns {object} Fields to update on the session for scheduling
 */
export function buildSchedulingUpdate(config, initialStatus) {
  const update = {};
  if (config.scheduledAt !== undefined) update.scheduledAt = config.scheduledAt;
  if (config.autoRescheduleEnabled !== undefined) update.autoRescheduleEnabled = config.autoRescheduleEnabled;
  if (config.rescheduleDelayMinutes !== undefined) update.rescheduleDelayMinutes = config.rescheduleDelayMinutes;
  if (config.rescheduleOnTokenLimit !== undefined) update.rescheduleOnTokenLimit = config.rescheduleOnTokenLimit;
  if (config.rescheduleOnServiceError !== undefined) update.rescheduleOnServiceError = config.rescheduleOnServiceError;
  if (config.maxRescheduleCount !== undefined) update.maxRescheduleCount = config.maxRescheduleCount;
  if (config.maxTotalTokens !== undefined) update.maxTotalTokens = config.maxTotalTokens;
  if (config.rescheduleAtTokenCount !== undefined) update.rescheduleAtTokenCount = config.rescheduleAtTokenCount;

  if (initialStatus === 'waiting' || initialStatus === 'scheduled') {
    update.pendingPrompt = config.prompt;
    update.pendingModel = config.model;
    update.pendingProviderId = config.providerId;
  }

  return update;
}

/**
 * Resolve working directory and optional worktree for a new session.
 *
 * Child session inheritance rules:
 * - If the parent session has a real gitWorktree, the child inherits it (same
 *   worktree path is used for both workingDirectory and gitWorktree).
 * - If the parent session exists but its gitWorktree is null, the child is
 *   pinned to the project's working directory with gitWorktree: null — no new
 *   worktree is created, regardless of the resolved gitMode/gitBranch config.
 *
 * Root sessions (no parentSessionId) go through the normal setupGitForSession
 * path, which honours gitMode/gitBranch and may create a worktree.
 *
 * @param {object} params
 * @returns {Promise<{ workingDirectory: string, gitWorktree: string|null }>}
 */
async function resolveSessionWorkingDirectory({ session, config, project }) {
  const parentSession = config.parentSessionId ? sessions.getById(config.parentSessionId) : null;
  if (parentSession) {
    if (parentSession.gitWorktree) {
      return {
        workingDirectory: parentSession.gitWorktree,
        gitWorktree: parentSession.gitWorktree,
      };
    }
    // Parent exists but is not in a worktree — pin the child to the plain
    // project checkout so it never accidentally creates its own worktree.
    return {
      workingDirectory: project.workingDirectory,
      gitWorktree: null,
    };
  }

  // Normalize 'current' mode to null (no git isolation) for setupGitForSession
  const normalizedGitMode = (config.gitMode === 'current') ? null : (config.gitMode || null);

  const gitSetup = await setupGitForSession({
    projectDir: project.workingDirectory,
    gitMode: normalizedGitMode,
    gitBranch: config.gitBranch || null,
    sessionId: session.id,
    worktreeBasePath: project.worktreePath || null,
    commitAttributionOverride: resolveCommitAttributionOverrideForModel(config.model),
  });
  return { workingDirectory: gitSetup.workingDirectory, gitWorktree: gitSetup.gitWorktree };
}

/**
 * Start a session immediately via sessionManager, recording failures on the session.
 */
async function startSessionImmediately({ session, config, project, workingDirectory, sessionAttachments }) {
  const resolved = await slashCommandService.resolvePromptSkillOrCommand(
    workingDirectory, config.prompt, project.systemPrompt
  );
  const finalPrompt = resolved ? resolved.userMessage : config.prompt;
  const finalSystemPrompt = resolved ? resolved.systemPrompt : project.systemPrompt;

  const { runSession } = await import('../services/sessionManager.js');
  runSession(session.id, finalPrompt, workingDirectory, {
    systemPrompt: finalSystemPrompt,
    fileAttachments: sessionAttachments,
    model: config.model,
    providerId: config.providerId,
  }).catch((error) => {
    console.error('Session error:', error);
    sessions.update(session.id, { status: 'error', error: normalizeFinalErrorMessage(error) });
  });
}

/**
 * Handle git setup, session start, broadcasts, and hooks after session creation.
 * @param {object} params
 * @param {object} params.session - The created session record
 * @param {object} params.config - Session config
 * @param {object} params.project - Project record
 * @param {string} params.projectId - Project ID
 * @param {Array} params.files - Uploaded files
 * @returns {Promise<{ updatedSession: object }>}
 */
export async function setupAndStartSession({ session, config, project, projectId, files }) {
  const { workingDirectory, gitWorktree } = await resolveSessionWorkingDirectory({
    session, config, project,
  });

  if (gitWorktree) {
    sessions.update(session.id, { gitWorktree });
  }

  const sessionAttachments = attachments.createBatch(session.id, null, files, workingDirectory);

  const isScheduled = config.scheduledAt && config.scheduledAt > Date.now();
  if (config.startImmediately && !isScheduled) {
    await startSessionImmediately({
      session, config, project, workingDirectory, sessionAttachments,
    });
  }

  const updatedSession = sessions.getById(session.id);

  // Guard: if a startup timeout already marked the session as 'error', skip the
  // SESSION_CREATED broadcast and hook so the error state is not overwritten.
  if (updatedSession && updatedSession.status === 'error') {
    return { updatedSession };
  }

  broadcastToProject(projectId, WS_MESSAGE_TYPES.SESSION_CREATED, {
    projectId,
    session: updatedSession,
  });

  if (project.onSessionCreated) {
    executeHookAsync(project.onSessionCreated, workingDirectory, {
      sessionId: session.id,
      projectId: project.id,
      sessionName: session.name,
    });
  }

  return { updatedSession };
}
