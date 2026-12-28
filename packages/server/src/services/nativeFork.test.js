import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// The real-SDK tests need CLAUDE_CONFIG_DIR set before the SDK module is first
// evaluated (the SDK snapshots the projects root at import time), so the module
// under test is imported dynamically inside beforeAll.
let prepareNativeFork;
let sdkGetSessionMessages;
let configRoot;
let previousConfigDir;

beforeAll(async () => {
  configRoot = mkdtempSync(join(tmpdir(), 'native-fork-config-'));
  previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configRoot;
  ({ prepareNativeFork } = await import('./nativeFork.js'));
  ({ getSessionMessages: sdkGetSessionMessages } = await import('@anthropic-ai/claude-agent-sdk'));
});

afterAll(() => {
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
  rmSync(configRoot, { recursive: true, force: true });
});

const stubSource = [
  { type: 'user', uuid: 'u1', message: { content: 'hello' } },
  { type: 'assistant', uuid: 'a1', message: { content: 'answer' } },
];
const stubChild = stubSource.map((entry, i) => ({ ...entry, uuid: `new${i}` }));

describe('prepareNativeFork (stubbed SDK)', () => {
  it('forks inclusively and maps assistant IDs after validating both transcripts', async () => {
    const getSessionMessages = vi.fn().mockResolvedValueOnce(stubSource).mockResolvedValueOnce(stubChild);
    const forkSession = vi.fn().mockResolvedValue({ sessionId: 'child' });
    const result = await prepareNativeFork({ handle: 'source', messageId: 'a1', directory: '/work', getSessionMessages, forkSession });
    expect(forkSession).toHaveBeenCalledWith('source', { dir: '/work', upToMessageId: 'a1' });
    expect(result).toEqual({ handle: 'child', mapping: { a1: 'new1' } });
  });

  it('does not fork when the message is absent from the current transcript', async () => {
    const forkSession = vi.fn();
    const result = await prepareNativeFork({ handle: 'source', messageId: 'old', directory: '/work', getSessionMessages: vi.fn().mockResolvedValue(stubSource), forkSession });
    expect(forkSession).not.toHaveBeenCalled();
    expect(result.reason).toMatch(/current transcript/i);
  });

  it('rejects incomplete or mismatched copied transcripts', async () => {
    const getSessionMessages = vi.fn().mockResolvedValueOnce(stubSource).mockResolvedValueOnce(stubChild.slice(0, 1));
    const result = await prepareNativeFork({ handle: 'source', messageId: 'a1', getSessionMessages, forkSession: vi.fn().mockResolvedValue({ sessionId: 'child' }) });
    expect(result.reason).toMatch(/mapping/i);
    expect(result.handle).toBeUndefined();
  });
});

describe('prepareNativeFork fallback logging', () => {
  it('logs a warning with the SDK error when forkSession throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await prepareNativeFork({
        handle: 'source-handle',
        messageId: 'a1',
        directory: '/work',
        getSessionMessages: vi.fn().mockResolvedValue(stubSource),
        forkSession: vi.fn().mockRejectedValue(new Error('sdk exploded')),
      });
      expect(result.reason).toMatch(/failed/i);
      expect(result.handle).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Falling back'),
        expect.objectContaining({
          handle: 'source-handle',
          messageId: 'a1',
          error: expect.stringContaining('sdk exploded'),
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('logs a warning when the message is missing from the transcript', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await prepareNativeFork({
        handle: 'source-handle',
        messageId: 'gone',
        directory: '/work',
        getSessionMessages: vi.fn().mockResolvedValue(stubSource),
        forkSession: vi.fn(),
      });
      expect(result.reason).toMatch(/current transcript/i);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Falling back'),
        expect.objectContaining({
          handle: 'source-handle',
          messageId: 'gone',
          reason: expect.stringMatching(/current transcript/i),
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('logs a warning when mapping is incomplete', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const getSessionMessages = vi.fn().mockResolvedValueOnce(stubSource).mockResolvedValueOnce(stubChild.slice(0, 1));
      const result = await prepareNativeFork({
        handle: 'source-handle',
        messageId: 'a1',
        directory: '/work',
        getSessionMessages,
        forkSession: vi.fn().mockResolvedValue({ sessionId: 'child' }),
      });
      expect(result.reason).toMatch(/mapping/i);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Falling back'),
        expect.objectContaining({ reason: expect.stringMatching(/mapping/i) }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('logs a warning when native forking times out', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await prepareNativeFork({
        handle: 'source-handle',
        messageId: 'a1',
        directory: '/work',
        getSessionMessages: vi.fn().mockImplementation(() => new Promise(() => {})),
        forkSession: vi.fn(),
        timeoutMs: 5,
      });
      expect(result.reason).toMatch(/timed out/i);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Falling back'),
        expect.objectContaining({ reason: expect.stringMatching(/timed out/i) }),
      );
    } finally {
      warn.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Real-SDK fixture tests (FR-8a/8b/8d, AC-10, AC-14): prove prepareNativeFork
// works end-to-end against the real @anthropic-ai/claude-agent-sdk
// forkSession/getSessionMessages, including tool chains and fork-of-a-fork.
// ---------------------------------------------------------------------------

/**
 * Writes a realistic Claude Code JSONL transcript under
 * `<configRoot>/projects/<sanitized-realpath>/<sessionId>.jsonl` and returns
 * the ids it used. Turn 1 contains tool_use + tool_result followed by a
 * turn-final assistant message; turn 2 happens after the branch point. A
 * progress entry and sidechain entries exercise SDK filtering.
 */
function writeRealTranscript({ configDir, workingDirectory }) {
  const projectDir = join(configDir, 'projects', workingDirectory.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(projectDir, { recursive: true });

  const ids = {
    sessionId: randomUUID(),
    user1: randomUUID(),
    assistantToolUse: randomUUID(),
    toolResult: randomUUID(),
    assistantFinal: randomUUID(),
    user2: randomUUID(),
    assistant2: randomUUID(),
  };
  const entry = (over) => ({
    type: 'user',
    uuid: randomUUID(),
    session_id: ids.sessionId,
    parentUuid: null,
    isSidechain: false,
    cwd: workingDirectory,
    timestamp: '2026-12-12T10:00:00.000Z',
    message: { role: 'user', content: 'hi' },
    ...over,
  });
  const entries = [
    entry({ uuid: ids.user1, parentUuid: null, message: { role: 'user', content: 'Please read the file.' } }),
    entry({
      type: 'assistant',
      uuid: ids.assistantToolUse,
      parentUuid: ids.user1,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/tmp/x' } }] },
    }),
    entry({ type: 'progress', parentUuid: ids.assistantToolUse, message: { type: 'progress' } }),
    entry({
      uuid: ids.toolResult,
      parentUuid: ids.assistantToolUse,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'file contents' }] },
    }),
    entry({
      type: 'assistant',
      uuid: ids.assistantFinal,
      parentUuid: ids.toolResult,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 final answer.' }] },
    }),
    // Turn 2 must be excluded from the fork.
    entry({ uuid: ids.user2, parentUuid: ids.assistantFinal, message: { role: 'user', content: 'Second question.' } }),
    entry({
      type: 'assistant',
      uuid: ids.assistant2,
      parentUuid: ids.user2,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 2 answer.' }] },
    }),
    // Sidechain noise must not enter the forked chain either.
    entry({ parentUuid: ids.assistantFinal, isSidechain: true, message: { role: 'user', content: 'sidechain question' } }),
  ];
  writeFileSync(join(projectDir, `${ids.sessionId}.jsonl`), `${entries.map(item => JSON.stringify(item)).join('\n')}\n`);
  return ids;
}

describe('prepareNativeFork against the real SDK', () => {
  it('forks a real transcript inclusively through the branch point and maps assistant ids (AC-10)', async () => {
    const workingDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'native-fork-work-')));
    try {
      const ids = writeRealTranscript({ configDir: configRoot, workingDirectory });

      const result = await prepareNativeFork({ handle: ids.sessionId, messageId: ids.assistantFinal, directory: workingDirectory });

      expect(result.reason).toBeUndefined();
      expect(result.handle).toBeTruthy();
      expect(result.handle).not.toBe(ids.sessionId);
      expect(result.mapping).toEqual({
        [ids.assistantToolUse]: expect.any(String),
        [ids.assistantFinal]: expect.any(String),
      });

      // AC-10: reading the fork back preserves the tool chain and stops at the branch point.
      const replayed = await sdkGetSessionMessages(result.handle, { dir: workingDirectory });
      expect(replayed.map(item => item.uuid)).toEqual([
        expect.any(String),
        result.mapping[ids.assistantToolUse],
        expect.any(String),
        result.mapping[ids.assistantFinal],
      ]);
      expect(JSON.stringify(replayed[1].message)).toContain('tool_use');
      expect(JSON.stringify(replayed[2].message)).toContain('tool_result');
      expect(replayed.some(item => item.uuid === ids.assistant2 || item.uuid === ids.user2)).toBe(false);
    } finally {
      rmSync(workingDirectory, { recursive: true, force: true });
    }
  });

  it('natively forks an existing native fork with freshly remapped ids (AC-14)', async () => {
    const workingDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'native-fork-work-')));
    try {
      const ids = writeRealTranscript({ configDir: configRoot, workingDirectory });

      const first = await prepareNativeFork({ handle: ids.sessionId, messageId: ids.assistantFinal, directory: workingDirectory });
      expect(first.reason).toBeUndefined();

      const second = await prepareNativeFork({
        handle: first.handle,
        messageId: first.mapping[ids.assistantFinal],
        directory: workingDirectory,
      });

      expect(second.reason).toBeUndefined();
      expect(second.handle).toBeTruthy();
      expect(second.handle).not.toBe(ids.sessionId);
      expect(second.handle).not.toBe(first.handle);
      expect(Object.values(second.mapping)).not.toContain(first.mapping[ids.assistantFinal]);
      expect(Object.keys(second.mapping)).toContain(first.mapping[ids.assistantFinal]);

      const replayed = await sdkGetSessionMessages(second.handle, { dir: workingDirectory });
      expect(replayed).toHaveLength(4);
      expect(replayed[3].uuid).toBe(second.mapping[first.mapping[ids.assistantFinal]]);
    } finally {
      rmSync(workingDirectory, { recursive: true, force: true });
    }
  });
});
