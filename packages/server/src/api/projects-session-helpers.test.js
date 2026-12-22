import { describe, it, expect, vi } from 'vitest';
import {
  generateInitialName,
  parseBooleanField,
  resolveDefault,
  resolveThinkingEnabled,
  resolveStartImmediately,
  parseScheduledAt,
  parseSchedulingConfig,
  prepareSessionConfig,
  applyTemplateOverrides,
  resolveNextTemplateId,
  determineInitialStatus,
  buildSchedulingUpdate,
  setupAndStartSession,
} from './projects-session-helpers.js';
import { DEFAULT_RESCHEDULE_DELAY_MINUTES, DEFAULT_MAX_RESCHEDULE_COUNT } from '@circuschief/shared';

// Mock all external dependencies
vi.mock('../database.js', () => ({
  sessions: {
    getById: vi.fn(),
    update: vi.fn(),
    updateUsage: vi.fn(),
  },
  sessionTemplates: {
    getById: vi.fn(),
  },
  attachments: {
    createBatch: vi.fn(() => []),
  },
  conversations: {
    getById: vi.fn(),
    updateUsage: vi.fn(),
  },
  modelProviders: {
    getById: vi.fn(() => null),
    getProviderMetadataByModelId: vi.fn(() => null),
    getProviderByModelId: vi.fn(() => null),
    // The implicit system-default policy reads the live catalog; an empty
    // facade resolves to null (no usable default) in these unit tests.
    getAll: vi.fn(() => []),
  },
}));

vi.mock('../services/slashCommandService.js', () => ({
  resolvePromptSkillOrCommand: vi.fn(),
}));

vi.mock('../services/gitSessionSetup.js', () => ({
  setupGitForSession: vi.fn(),
}));

vi.mock('../services/hookService.js', () => ({
  executeHookAsync: vi.fn(),
}));

vi.mock('../websocket.js', () => ({
  broadcastToProject: vi.fn(),
}));

vi.mock('@circuschief/shared', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    WS_MESSAGE_TYPES: {
      SESSION_CREATED: 'session_created',
      SESSION_UPDATED: 'session_updated',
    },
  };
});

// ── generateInitialName ──────────────────────────────────────────────────

describe('generateInitialName', () => {
  it('returns short prompt as-is', () => {
    expect(generateInitialName('Hello world')).toBe('Hello world');
  });

  it('truncates long prompt at word boundary', () => {
    const longPrompt = 'This is a very long prompt that definitely exceeds the fifty character limit for session names';
    const result = generateInitialName(longPrompt);
    expect(result.length).toBeLessThanOrEqual(53); // 50 chars + '...'
    expect(result.endsWith('...')).toBe(true);
  });

  it('truncates at 50 chars when no space before position 20', () => {
    const noSpaces = 'a'.repeat(60);
    const result = generateInitialName(noSpaces);
    expect(result).toBe(`${'a'.repeat(50)  }...`);
  });

  it('collapses whitespace', () => {
    const result = generateInitialName('hello   world');
    expect(result).toBe('hello world');
  });

  it('trims leading/trailing whitespace', () => {
    const result = generateInitialName('  hello world  ');
    expect(result).toBe('hello world');
  });
});

// ── parseBooleanField ────────────────────────────────────────────────────

describe('parseBooleanField', () => {
  it('parses true value', () => {
    expect(parseBooleanField(true)).toEqual({ explicit: true, provided: true });
  });

  it('parses "true" string', () => {
    expect(parseBooleanField('true')).toEqual({ explicit: true, provided: true });
  });

  it('parses false value', () => {
    expect(parseBooleanField(false)).toEqual({ explicit: false, provided: true });
  });

  it('parses "false" string', () => {
    expect(parseBooleanField('false')).toEqual({ explicit: false, provided: true });
  });

  it('returns undefined for null/undefined', () => {
    expect(parseBooleanField(undefined)).toEqual({ explicit: undefined, provided: false });
    expect(parseBooleanField(null)).toEqual({ explicit: undefined, provided: false });
  });
});

// ── resolveDefault ───────────────────────────────────────────────────────

describe('resolveDefault', () => {
  it('returns explicit value when truthy', () => {
    expect(resolveDefault('explicit', 'project', 'system')).toBe('explicit');
  });

  it('falls through to projectDefault when explicit is falsy', () => {
    expect(resolveDefault(null, 'project', 'system')).toBe('project');
    expect(resolveDefault(undefined, 'project', 'system')).toBe('project');
  });

  it('falls through to systemDefault when all else is falsy', () => {
    expect(resolveDefault(null, null, 'system')).toBe('system');
  });

  it('returns systemDefault when all are null/undefined', () => {
    expect(resolveDefault(null, null, null)).toBeNull();
    expect(resolveDefault(undefined, undefined, undefined)).toBeUndefined();
  });

  it('allows explicit falsy values like 0 and empty string to fall through (truthiness check)', () => {
    expect(resolveDefault(0, 'project', 'system')).toBe('project');
    expect(resolveDefault('', 'project', 'system')).toBe('project');
  });
});

// ── resolveThinkingEnabled ───────────────────────────────────────────────

describe('resolveThinkingEnabled', () => {
  const systemDefaults = { thinkingEnabled: true };

  it('returns explicit true from body', () => {
    expect(resolveThinkingEnabled({ thinkingEnabled: true }, null, systemDefaults)).toBe(true);
  });

  it('returns explicit false from body', () => {
    expect(resolveThinkingEnabled({ thinkingEnabled: false }, null, systemDefaults)).toBe(false);
  });

  it('falls back to project default when body not provided', () => {
    const projectDefs = { thinkingEnabled: false };
    expect(resolveThinkingEnabled({}, projectDefs, systemDefaults)).toBe(false);
  });

  it('falls back to system default when no project defs', () => {
    expect(resolveThinkingEnabled({}, null, systemDefaults)).toBe(true);
  });

  it('uses system default when projectDefs is null', () => {
    expect(resolveThinkingEnabled({}, null, { thinkingEnabled: false })).toBe(false);
  });
});

// ── resolveStartImmediately ──────────────────────────────────────────────

describe('resolveStartImmediately', () => {
  const systemDefaults = { startImmediately: true };

  it('returns false when body explicitly sets false', () => {
    expect(resolveStartImmediately({ startImmediately: false }, null, systemDefaults)).toBe(false);
  });

  it('returns false when body sets "false" string', () => {
    expect(resolveStartImmediately({ startImmediately: 'false' }, null, systemDefaults)).toBe(false);
  });

  it('defaults to true when not specified', () => {
    expect(resolveStartImmediately({}, null, { startImmediately: true })).toBe(true);
  });

  it('uses project default when body not provided', () => {
    const projectDefs = { startImmediately: false };
    expect(resolveStartImmediately({}, projectDefs, systemDefaults)).toBe(false);
  });

  it('uses system default when no project defs', () => {
    expect(resolveStartImmediately({}, null, { startImmediately: false })).toBe(false);
  });
});

// ── parseSchedulingConfig ────────────────────────────────────────────────

describe('parseSchedulingConfig', () => {
  it('parses valid ISO 8601 scheduledAt strings to Unix milliseconds', () => {
    const result = parseSchedulingConfig({ scheduledAt: '2026-06-12T14:00:00Z' });
    expect(result.scheduledAt).toBe(Date.parse('2026-06-12T14:00:00Z'));
    expect(result.schedulingError).toBeNull();
  });

  it('rejects Unix timestamp strings for scheduledAt', () => {
    const result = parseSchedulingConfig({ scheduledAt: '1700000000000' });
    expect(result.scheduledAt).toBeUndefined();
    expect(result.schedulingError).toContain('ISO 8601');
    expect(result.schedulingError).toContain('2026-06-12T14:00:00Z');
  });

  it('rejects non-string scheduledAt values', () => {
    const result = parseSchedulingConfig({ scheduledAt: 1700000000000 });
    expect(result.scheduledAt).toBeUndefined();
    expect(result.schedulingError).toContain('ISO 8601');
  });

  it('rejects invalid ISO-like scheduledAt values', () => {
    const result = parseScheduledAt('2026-02-30T14:00:00Z');
    expect(result.value).toBeUndefined();
    expect(result.error).toContain('ISO 8601');
  });

  it('accepts ISO 8601 with positive timezone offset', () => {
    const result = parseSchedulingConfig({ scheduledAt: '2026-06-12T19:30:00+05:30' });
    expect(result.scheduledAt).toBe(Date.parse('2026-06-12T19:30:00+05:30'));
    expect(result.schedulingError).toBeNull();
  });

  it('accepts ISO 8601 with negative timezone offset', () => {
    const result = parseScheduledAt('2026-06-12T09:00:00-04:00');
    expect(result.value).toBe(Date.parse('2026-06-12T09:00:00-04:00'));
    expect(result.error).toBeNull();
  });

  it('accepts ISO 8601 with milliseconds', () => {
    const result = parseScheduledAt('2026-06-12T14:00:00.123Z');
    expect(result.value).toBe(Date.parse('2026-06-12T14:00:00.123Z'));
    expect(result.error).toBeNull();
  });

  it('accepts ISO 8601 with sub-millisecond fractional precision', () => {
    const result = parseScheduledAt('2026-06-12T14:00:00.123456Z');
    expect(result.value).toBe(Date.parse('2026-06-12T14:00:00.123456Z'));
    expect(result.error).toBeNull();
  });

  it('returns undefined with no error for null scheduledAt', () => {
    const result = parseScheduledAt(null);
    expect(result.value).toBeUndefined();
    expect(result.error).toBeNull();
  });

  it('returns undefined with no error for empty string scheduledAt', () => {
    const result = parseScheduledAt('');
    expect(result.value).toBeUndefined();
    expect(result.error).toBeNull();
  });

  it('rejects date-only strings without time component', () => {
    const result = parseScheduledAt('2026-06-12');
    expect(result.value).toBeUndefined();
    expect(result.error).toContain('ISO 8601');
  });

  it('rejects ISO strings without timezone', () => {
    const result = parseScheduledAt('2026-06-12T14:00:00');
    expect(result.value).toBeUndefined();
    expect(result.error).toContain('ISO 8601');
  });

  it('rejects boolean scheduledAt values', () => {
    const result = parseScheduledAt(true);
    expect(result.value).toBeUndefined();
    expect(result.error).toContain('ISO 8601');
  });

  it('rejects invalid month in ISO string (month 13)', () => {
    const result = parseScheduledAt('2026-13-01T14:00:00Z');
    expect(result.value).toBeUndefined();
    expect(result.error).toContain('ISO 8601');
  });

  it('rejects Feb 29 on non-leap year', () => {
    const result = parseScheduledAt('2025-02-29T14:00:00Z');
    expect(result.value).toBeUndefined();
    expect(result.error).toContain('ISO 8601');
  });

  it('accepts Feb 29 on leap year', () => {
    const result = parseScheduledAt('2028-02-29T14:00:00Z');
    expect(result.value).toBe(Date.parse('2028-02-29T14:00:00Z'));
    expect(result.error).toBeNull();
  });

  it('coerces autoRescheduleEnabled boolean', () => {
    expect(parseSchedulingConfig({ autoRescheduleEnabled: true }).autoRescheduleEnabled).toBe(true);
    expect(parseSchedulingConfig({ autoRescheduleEnabled: 'true' }).autoRescheduleEnabled).toBe(true);
    expect(parseSchedulingConfig({}).autoRescheduleEnabled).toBe(true);
    expect(parseSchedulingConfig({ autoRescheduleEnabled: false }).autoRescheduleEnabled).toBe(false);
    expect(parseSchedulingConfig({ autoRescheduleEnabled: 'false' }).autoRescheduleEnabled).toBe(false);
  });

  it('defaults rescheduleDelayMinutes to DEFAULT_RESCHEDULE_DELAY_MINUTES', () => {
    expect(parseSchedulingConfig({}).rescheduleDelayMinutes).toBe(DEFAULT_RESCHEDULE_DELAY_MINUTES);
    expect(parseSchedulingConfig({ rescheduleDelayMinutes: '30' }).rescheduleDelayMinutes).toBe(30);
  });

  it('defaults rescheduleOnTokenLimit to true', () => {
    expect(parseSchedulingConfig({}).rescheduleOnTokenLimit).toBe(true);
    expect(parseSchedulingConfig({ rescheduleOnTokenLimit: false }).rescheduleOnTokenLimit).toBe(false);
  });

  it('parses maxRescheduleCount', () => {
    expect(parseSchedulingConfig({ maxRescheduleCount: '5' }).maxRescheduleCount).toBe(5);
    expect(parseSchedulingConfig({}).maxRescheduleCount).toBe(DEFAULT_MAX_RESCHEDULE_COUNT);
  });

  it('returns defaults for null/empty body', () => {
    const result = parseSchedulingConfig({});
    expect(result.scheduledAt).toBeUndefined();
    expect(result.schedulingError).toBeNull();
    expect(result.autoRescheduleEnabled).toBe(true);
    expect(result.rescheduleDelayMinutes).toBe(DEFAULT_RESCHEDULE_DELAY_MINUTES);
    expect(result.rescheduleOnTokenLimit).toBe(true);
    expect(result.rescheduleOnServiceError).toBe(true);
    expect(result.maxRescheduleCount).toBe(DEFAULT_MAX_RESCHEDULE_COUNT);
  });
});

// ── prepareSessionConfig ─────────────────────────────────────────────────

describe('prepareSessionConfig', () => {
  const systemDefaults = {
    mode: 'default',
    model: 'sonnet',
    effortLevel: null,
    thinkingEnabled: true,
    startImmediately: true,
  };

  it('builds full config with all fields', () => {
    const body = {
      prompt: 'test prompt',
      name: 'My Session',
      mode: 'yolo',
      model: 'opus',
      providerId: 'anthropic-default',
      thinkingEnabled: true,
      startImmediately: true,
      effortLevel: 'high',
      gitBranch: 'feature/test',
      gitMode: 'worktree',
      templateId: 'tmpl-1',
      parentSessionId: 'parent-1',
    };

    const config = prepareSessionConfig(body, null, systemDefaults);
    expect(config.prompt).toBe('test prompt');
    expect(config.name).toBe('My Session');
    expect(config.mode).toBe('yolo');
    expect(config.model).toBe('opus');
    expect(config.providerId).toBe('anthropic-default');
    expect(config.effortLevel).toBe('high');
    expect(config.thinkingEnabled).toBe(true);
    expect(config.startImmediately).toBe(true);
    expect(config.gitBranch).toBe('feature/test');
    expect(config.gitMode).toBe('worktree');
    expect(config.templateId).toBe('tmpl-1');
    expect(config.parentSessionId).toBe('parent-1');
    expect(config.files).toEqual([]);
  });

  it('normalizes effortLevel "auto" to null', () => {
    const config = prepareSessionConfig(
      { prompt: 'test', effortLevel: 'auto' },
      null,
      systemDefaults
    );
    expect(config.effortLevel).toBeNull();
  });

  it('uses project defaults when body fields not provided', () => {
    const projectDefs = {
      mode: 'plan',
      model: 'haiku',
      providerId: 'project-provider',
      thinkingEnabled: false,
      effortLevel: 'high',
      gitMode: 'worktree',
      gitBranch: 'feature/default',
      startImmediately: false,
    };
    const config = prepareSessionConfig({ prompt: 'test' }, projectDefs, systemDefaults);
    expect(config.mode).toBe('plan');
    expect(config.model).toBe('haiku');
    expect(config.providerId).toBe('project-provider');
    expect(config.thinkingEnabled).toBe(false);
    expect(config.effortLevel).toBe('high');
    expect(config.gitMode).toBe('worktree');
    expect(config.gitBranch).toBe('feature/default');
    expect(config.startImmediately).toBe(false);
  });

  it('uses explicit body overrides before project defaults', () => {
    const projectDefs = {
      mode: 'plan',
      model: 'haiku',
      providerId: 'project-provider',
      thinkingEnabled: false,
      effortLevel: 'high',
      gitMode: 'worktree',
      gitBranch: 'feature/default',
      startImmediately: false,
    };
    const config = prepareSessionConfig({
      prompt: 'test',
      mode: 'standard',
      model: 'opus',
      providerId: 'body-provider',
      thinkingEnabled: true,
      effortLevel: 'low',
      gitMode: 'branch',
      gitBranch: 'feature/body',
      startImmediately: true,
    }, projectDefs, systemDefaults);

    expect(config.mode).toBe('standard');
    expect(config.model).toBe('opus');
    expect(config.providerId).toBe('body-provider');
    expect(config.thinkingEnabled).toBe(true);
    expect(config.effortLevel).toBe('low');
    expect(config.gitMode).toBe('branch');
    expect(config.gitBranch).toBe('feature/body');
    expect(config.startImmediately).toBe(true);
  });

  it('normalizes empty providerId to null', () => {
    const config = prepareSessionConfig(
      { prompt: 'test', model: 'haiku', providerId: '' },
      { providerId: 'project-provider' },
      systemDefaults
    );
    expect(config.providerId).toBeNull();
  });

  it('rejects non-string providerId values', () => {
    expect(() => prepareSessionConfig(
      { prompt: 'test', providerId: 123 },
      null,
      systemDefaults
    )).toThrow('providerId must be a string or null');
  });

  it('keeps an explicit providerId when no model is requested', () => {
    const config = prepareSessionConfig(
      { prompt: 'test', providerId: 'body-provider' },
      null,
      systemDefaults
    );
    expect(config.model).toBe('sonnet');
    expect(config.providerId).toBe('body-provider');
  });

  it('keeps an explicit providerId over project default model cascade', () => {
    const config = prepareSessionConfig(
      { prompt: 'test', providerId: 'body-provider' },
      { model: 'haiku', providerId: 'project-provider' },
      systemDefaults
    );
    expect(config.model).toBe('haiku');
    expect(config.providerId).toBe('body-provider');
  });

  it('an explicit null providerId still clears the default cascade', () => {
    const config = prepareSessionConfig(
      { prompt: 'test', providerId: null },
      { model: 'haiku', providerId: 'project-provider' },
      systemDefaults
    );
    expect(config.model).toBe('haiku');
    expect(config.providerId).toBeNull();
  });

  it('handles null projectDefs', () => {
    const config = prepareSessionConfig({ prompt: 'test' }, null, systemDefaults);
    expect(config.mode).toBe('default');
    expect(config.model).toBe('sonnet');
  });

  it('includes scheduling config', () => {
    const config = prepareSessionConfig(
      { prompt: 'test', scheduledAt: '2026-06-12T14:00:00Z' },
      null,
      systemDefaults
    );
    expect(config.scheduledAt).toBe(Date.parse('2026-06-12T14:00:00Z'));
    expect(config.schedulingError).toBeNull();
  });

  // Phase 7 regression: agent-type derivation happens in the route
  // (projects.js) after prepareSessionConfig, not inside prepareSessionConfig
  // itself. Keeping prepareSessionConfig pure avoids DB lookups here.
  it('does NOT add agentType to the config (derivation happens in the route)', () => {
    const config = prepareSessionConfig(
      { prompt: 'test', model: 'some-model' },
      null,
      systemDefaults
    );
    expect(config).not.toHaveProperty('agentType');
  });

  it('resolves omitted gitMode to system default worktree', () => {
    const config = prepareSessionConfig(
      { prompt: 'test' },
      null,
      { ...systemDefaults, gitMode: 'worktree' }
    );
    expect(config.gitMode).toBe('worktree');
  });

  it('preserves explicit gitMode "current" over system default worktree', () => {
    const config = prepareSessionConfig(
      { prompt: 'test', gitMode: 'current' },
      null,
      { ...systemDefaults, gitMode: 'worktree' }
    );
    expect(config.gitMode).toBe('current');
  });

  it('preserves explicit gitMode "current" over project default worktree', () => {
    const config = prepareSessionConfig(
      { prompt: 'test', gitMode: 'current' },
      { gitMode: 'worktree' },
      { ...systemDefaults, gitMode: 'worktree' }
    );
    expect(config.gitMode).toBe('current');
  });
});

// ── applyTemplateOverrides ───────────────────────────────────────────────

describe('applyTemplateOverrides', () => {
  it('applies template overrides for thinkingEnabled', async () => {
    const { sessionTemplates } = await import('../database.js');
    sessionTemplates.getById.mockReturnValue({ thinkingEnabled: false });

    const config = { templateId: 'tmpl-1', thinkingEnabled: true, effortLevel: null };
    applyTemplateOverrides(config);
    expect(config.thinkingEnabled).toBe(false);
  });

  it('applies template overrides for gitBranch', async () => {
    const { sessionTemplates } = await import('../database.js');
    sessionTemplates.getById.mockReturnValue({ gitBranch: 'main' });

    const config = { templateId: 'tmpl-1', gitBranch: null, effortLevel: null };
    applyTemplateOverrides(config);
    expect(config.gitBranch).toBe('main');
  });

  it('applies template overrides for gitMode', async () => {
    const { sessionTemplates } = await import('../database.js');
    sessionTemplates.getById.mockReturnValue({ gitMode: 'branch' });

    const config = { templateId: 'tmpl-1', gitMode: null, effortLevel: null };
    applyTemplateOverrides(config);
    expect(config.gitMode).toBe('branch');
  });

  it('applies template overrides for model', async () => {
    const { sessionTemplates } = await import('../database.js');
    sessionTemplates.getById.mockReturnValue({ model: 'gpt-5.5' });

    const config = { templateId: 'tmpl-1', model: 'opus', effortLevel: null };
    applyTemplateOverrides(config);
    expect(config.model).toBe('gpt-5.5');
  });

  it('normalizes effortLevel "auto" to null', async () => {
    const { sessionTemplates } = await import('../database.js');
    sessionTemplates.getById.mockReturnValue({ effortLevel: 'auto' });

    const config = { templateId: 'tmpl-1', effortLevel: 'high' };
    applyTemplateOverrides(config);
    expect(config.effortLevel).toBeNull();
  });

  it('is no-op when no templateId', () => {
    const config = { thinkingEnabled: true, effortLevel: 'high' };
    applyTemplateOverrides(config);
    expect(config.thinkingEnabled).toBe(true);
    expect(config.effortLevel).toBe('high');
  });

  it('is no-op when templateId is invalid', async () => {
    const { sessionTemplates } = await import('../database.js');
    sessionTemplates.getById.mockReturnValue(null);

    const config = { templateId: 'nonexistent', thinkingEnabled: true, effortLevel: 'high' };
    applyTemplateOverrides(config);
    expect(config.thinkingEnabled).toBe(true);
  });
});

// ── resolveNextTemplateId ────────────────────────────────────────────────

describe('resolveNextTemplateId', () => {
  it('uses derived nextTemplateId when body is undefined', () => {
    const result = resolveNextTemplateId({}, 'derived-1');
    expect(result).toEqual({ nextTemplateId: 'derived-1', error: null });
  });

  it('returns null when body.nextTemplateId is null', () => {
    const result = resolveNextTemplateId({ nextTemplateId: null }, 'derived-1');
    expect(result).toEqual({ nextTemplateId: null, error: null });
  });

  it('returns valid nextTemplateId from body', async () => {
    const { sessionTemplates } = await import('../database.js');
    sessionTemplates.getById.mockReturnValue({ id: 'tmpl-2' });

    const result = resolveNextTemplateId({ nextTemplateId: 'tmpl-2' }, null);
    expect(result).toEqual({ nextTemplateId: 'tmpl-2', error: null });
  });

  it('returns error for non-existent template', async () => {
    const { sessionTemplates } = await import('../database.js');
    sessionTemplates.getById.mockReturnValue(null);

    const result = resolveNextTemplateId({ nextTemplateId: 'nonexistent' }, null);
    expect(result.error).toBe('nextTemplateId references a non-existent template');
    expect(result.nextTemplateId).toBeNull();
  });

  it('returns error for a non-string nextTemplateId without a database lookup', async () => {
    const { sessionTemplates } = await import('../database.js');
    sessionTemplates.getById.mockClear();

    expect(resolveNextTemplateId({ nextTemplateId: 123 }, null)).toEqual({
      nextTemplateId: null,
      error: 'nextTemplateId must be a string or null',
    });
    expect(sessionTemplates.getById).not.toHaveBeenCalled();
  });
});

// ── determineInitialStatus ───────────────────────────────────────────────

describe('determineInitialStatus', () => {
  it('returns "scheduled" for future scheduledAt', () => {
    const future = Date.now() + 100000;
    expect(determineInitialStatus({ scheduledAt: future, startImmediately: true })).toBe('scheduled');
  });

  it('returns "waiting" when startImmediately is false', () => {
    expect(determineInitialStatus({ startImmediately: false })).toBe('waiting');
  });

  it('returns undefined for immediate start', () => {
    expect(determineInitialStatus({ startImmediately: true })).toBeUndefined();
  });
});

// ── buildSchedulingUpdate ────────────────────────────────────────────────

describe('buildSchedulingUpdate', () => {
  it('includes all scheduling fields when defined', () => {
    const config = {
      scheduledAt: 1700000000000,
      autoRescheduleEnabled: true,
      rescheduleDelayMinutes: 15,
      rescheduleOnTokenLimit: true,
      rescheduleOnServiceError: true,
      maxRescheduleCount: 5,
      maxTotalTokens: 100000,
      rescheduleAtTokenCount: 80000,
      prompt: 'test',
      model: 'sonnet',
    };
    const result = buildSchedulingUpdate(config, undefined);
    expect(result.scheduledAt).toBe(1700000000000);
    expect(result.autoRescheduleEnabled).toBe(true);
    expect(result.maxRescheduleCount).toBe(5);
  });

  it('includes pendingPrompt and pendingModel for waiting status', () => {
    const config = { prompt: 'test prompt', model: 'opus', scheduledAt: undefined };
    const result = buildSchedulingUpdate(config, 'waiting');
    expect(result.pendingPrompt).toBe('test prompt');
    expect(result.pendingModel).toBe('opus');
  });

  it('includes pendingPrompt and pendingModel for scheduled status', () => {
    const config = { prompt: 'test prompt', model: 'opus', scheduledAt: Date.now() + 10000 };
    const result = buildSchedulingUpdate(config, 'scheduled');
    expect(result.pendingPrompt).toBe('test prompt');
    expect(result.pendingModel).toBe('opus');
  });

  it('does not include pending fields for immediate start', () => {
    const config = { prompt: 'test prompt', model: 'opus' };
    const result = buildSchedulingUpdate(config, undefined);
    expect(result.pendingPrompt).toBeUndefined();
    expect(result.pendingModel).toBeUndefined();
  });
});

// ── setupAndStartSession ─────────────────────────────────────────────────

describe('setupAndStartSession', () => {
  it('starts session immediately when config says so', async () => {
    const { sessions } = await import('../database.js');
    const { setupGitForSession } = await import('../services/gitSessionSetup.js');
    const { broadcastToProject } = await import('../websocket.js');
    const { resolvePromptSkillOrCommand } = await import('../services/slashCommandService.js');

    const mockSession = { id: 'sess-1' };
    sessions.getById.mockReturnValue(mockSession);
    sessions.update.mockReturnValue(mockSession);
    setupGitForSession.mockResolvedValue({ workingDirectory: '/tmp/work', gitWorktree: null });
    resolvePromptSkillOrCommand.mockResolvedValue(null);

    vi.doMock('../services/sessionManager.js', () => ({
      runSession: vi.fn().mockResolvedValue(undefined),
    }));

    const result = await setupAndStartSession({
      session: mockSession,
      config: { prompt: 'test', startImmediately: true, scheduledAt: null, parentSessionId: null, gitMode: null, gitBranch: null, model: 'sonnet' },
      project: { workingDirectory: '/tmp/project', systemPrompt: null },
      projectId: 'proj-1',
      files: [],
    });

    expect(result).toHaveProperty('updatedSession');
    expect(broadcastToProject).toHaveBeenCalled();
  });

  it('passes current/no-isolation sessions through without creating a worktree', async () => {
    const { sessions } = await import('../database.js');
    const { setupGitForSession } = await import('../services/gitSessionSetup.js');
    const { resolvePromptSkillOrCommand } = await import('../services/slashCommandService.js');

    const mockSession = { id: 'sess-current' };
    sessions.getById.mockReturnValue(mockSession);
    sessions.update.mockReturnValue(mockSession);
    setupGitForSession.mockResolvedValue({ workingDirectory: '/tmp/project', gitWorktree: null });
    resolvePromptSkillOrCommand.mockResolvedValue(null);

    vi.doMock('../services/sessionManager.js', () => ({
      runSession: vi.fn().mockResolvedValue(undefined),
    }));

    const result = await setupAndStartSession({
      session: mockSession,
      config: { prompt: 'test', startImmediately: true, scheduledAt: null, parentSessionId: null, gitMode: 'current', gitBranch: null, model: 'sonnet' },
      project: { workingDirectory: '/tmp/project', systemPrompt: null },
      projectId: 'proj-1',
      files: [],
    });

    // setupGitForSession should be called with null gitMode (current normalized to null)
    expect(setupGitForSession).toHaveBeenCalledWith(
      expect.objectContaining({
        gitMode: null,
        gitBranch: null,
      })
    );
    expect(result).toHaveProperty('updatedSession');
  });

  it('keeps child sessions on the project directory when the parent is not in a worktree', async () => {
    vi.clearAllMocks();

    const { sessions } = await import('../database.js');
    const { setupGitForSession } = await import('../services/gitSessionSetup.js');
    const { resolvePromptSkillOrCommand } = await import('../services/slashCommandService.js');

    const parentSession = {
      id: 'parent-current',
      gitBranch: null,
      gitWorktree: null,
    };
    const childSession = { id: 'child-current' };
    sessions.getById.mockImplementation((id) => (
      id === parentSession.id ? parentSession : childSession
    ));
    sessions.update.mockReturnValue(childSession);
    setupGitForSession.mockResolvedValue({
      workingDirectory: '/tmp/project/.worktrees/child-current',
      gitWorktree: '/tmp/project/.worktrees/child-current',
    });
    resolvePromptSkillOrCommand.mockResolvedValue(null);

    vi.doMock('../services/sessionManager.js', () => ({
      runSession: vi.fn().mockResolvedValue(undefined),
    }));

    await setupAndStartSession({
      session: childSession,
      config: {
        prompt: 'child prompt',
        startImmediately: true,
        scheduledAt: null,
        parentSessionId: parentSession.id,
        gitMode: 'worktree',
        gitBranch: 'circus-chief/generated-child-branch',
        model: 'sonnet',
      },
      project: { workingDirectory: '/tmp/project', systemPrompt: null },
      projectId: 'proj-1',
      files: [],
    });

    // No git setup of any kind should happen — the child returns early and
    // is pinned to the parent's plain project checkout.
    expect(setupGitForSession).not.toHaveBeenCalled();
    expect(sessions.update).not.toHaveBeenCalledWith(
      childSession.id,
      expect.objectContaining({
        gitWorktree: expect.anything(),
      })
    );
  });
});
