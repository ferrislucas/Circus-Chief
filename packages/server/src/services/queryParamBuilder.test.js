import { describe, it, expect, vi, beforeEach } from 'vitest';

// Keep PLAN_MODE_PROMPT real (the resume seam is defined against it); replace
// only the full-preamble builder so tests can assert the two prompt modes
// independently of the generated boilerplate.
vi.mock('./sessionPrompts.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    buildSystemPromptConfig: vi.fn(() => 'FULL PREAMBLE'),
  };
});

vi.mock('./claudeMcpConfigResolver.js', () => ({
  resolveClaudeMcpServers: vi.fn(() => ({ mcpServers: {} })),
  resolveCodexMcpServers: vi.fn(() => ({ mcpServers: {} })),
}));

vi.mock('./nodeSpawnHelper.js', () => ({
  createClaudeCodeSpawner: vi.fn(() => () => ({})),
}));

import { buildQueryParams } from './queryParamBuilder.js';
import { DEFAULT_SYSTEM_PROMPT } from '@circuschief/shared';

describe('buildCodexQueryParams resume prompts (FR-24, FR-27)', () => {
  const RESUME_ID = '123e4567-e89b-42d3-a456-426614174000';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('codex resume params carry compact resumeInstructions next to the full systemPrompt', () => {
    const { prompt, options } = buildQueryParams({
      agentType: 'codex',
      prompt: 'next turn',
      workingDirectory: '/tmp/project',
      controller: new AbortController(),
      session: { mode: 'plan', projectId: 'p1' },
      sessionId: 's1',
      systemPrompt: 'PROJECT PROMPT',
      model: 'gpt-5.6',
      sessionEnv: {},
      resumeSessionId: RESUME_ID,
    });

    expect(options.resume).toBe(RESUME_ID);
    // The full preamble is still built (a fresh thread / the replay retry
    // must receive it), but the resumed turn must not repeat it.
    expect(options.systemPrompt).toBe('FULL PREAMBLE');
    expect(options.resumeInstructions).toContain('PROJECT PROMPT');
    expect(options.resumeInstructions).toContain('Plan Mode Active');
    expect(options.resumeInstructions).not.toContain('FULL PREAMBLE');
    expect(prompt).toBe('next turn');
  });

  it('codex resume params fall back to DEFAULT_SYSTEM_PROMPT when the project has no custom prompt', () => {
    const { options } = buildQueryParams({
      agentType: 'codex',
      prompt: 'next turn',
      workingDirectory: '/tmp/project',
      controller: new AbortController(),
      session: { mode: 'standard', projectId: 'p1' },
      sessionId: 's1',
      systemPrompt: null,
      model: 'gpt-5.6',
      sessionEnv: {},
      resumeSessionId: RESUME_ID,
    });

    expect(options.resumeInstructions).toContain('You are an AI coding assistant');
    expect(options.resumeInstructions).toBe(DEFAULT_SYSTEM_PROMPT);
  });

  it('codex standard-mode resume params omit the plan-mode prompt', () => {
    const { options } = buildQueryParams({
      agentType: 'codex',
      prompt: 'next turn',
      workingDirectory: '/tmp/project',
      controller: new AbortController(),
      session: { mode: 'standard', projectId: 'p1' },
      sessionId: 's1',
      systemPrompt: 'PROJECT PROMPT',
      model: 'gpt-5.6',
      sessionEnv: {},
      resumeSessionId: RESUME_ID,
    });

    expect(options.resumeInstructions).toBe('PROJECT PROMPT');
    expect(options.resumeInstructions).not.toContain('Plan Mode Active');
  });

  it('codex fresh-thread params have no resumeInstructions and keep the full systemPrompt', () => {
    const { options } = buildQueryParams({
      agentType: 'codex',
      prompt: 'first turn',
      workingDirectory: '/tmp/project',
      controller: new AbortController(),
      session: { mode: 'plan', projectId: 'p1' },
      sessionId: 's1',
      systemPrompt: 'PROJECT PROMPT',
      model: 'gpt-5.6',
      sessionEnv: {},
    });

    expect(options.resume).toBeUndefined();
    expect(options.resumeInstructions).toBeUndefined();
    expect(options.systemPrompt).toBe('FULL PREAMBLE');
  });
});
