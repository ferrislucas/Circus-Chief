import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../database.js', () => ({
  sessions: {
    getById: vi.fn(),
    // getRootSessionId is used by buildSessionApiInstructions to inject the workspace ID.
    // Default: returns the sessionId itself (session is its own root).
    getRootSessionId: vi.fn((id) => id),
  },
  attachments: {
    getBySessionId: vi.fn(),
  },
  projects: {
    getById: vi.fn(),
  },
  kanbanBoards: {
    getByProjectId: vi.fn(),
  },
  kanbanLanes: {
    getByBoardId: vi.fn(),
  },
}));

import { sessions, attachments, projects, kanbanBoards, kanbanLanes } from '../database.js';
import {
  buildPromptWithAttachments,
  getSessionAttachmentsContext,
  getGeminiApprovalModeForSession,
  getMuseApprovalModeForSession,
  getPermissionModeForSession,
  PLAN_MODE_PROMPT,
  buildSystemPromptConfig,
} from './sessionPrompts.js';
import { getApiBaseUrl } from './apiBaseUrl.js';
import { DEFAULT_SERVER_PORT, DEFAULT_SYSTEM_PROMPT } from '@circuschief/shared';
import {
  CreateKanbanLaneRequest,
  ReorderKanbanLanesRequest,
  UpdateKanbanLaneRequest,
} from '@circuschief/shared/contracts/kanban';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { buildKanbanApiInstructions } from './sessionApiPrompts.js';
import { shellQuote } from './tlsTrust.js';

let hasOpensslPrompts = true;
try {
  execFileSync('openssl', ['version'], { stdio: 'ignore' });
} catch {
  hasOpensslPrompts = false;
}

/** Every generated `curl` command line in a prompt block. */
function extractCurlCommands(prompt) {
  return prompt.split('\n').filter((line) => /^\s*curl(?:\s|$)/.test(line));
}

const EXAMPLE_IDS = {
  lane: '11111111-1111-4111-8111-111111111111',
  target: '22222222-2222-4222-8222-222222222222',
  first: '33333333-3333-4333-8333-333333333333',
  second: '44444444-4444-4444-8444-444444444444',
};

function extractKanbanExample(prompt, heading) {
  const match = prompt.match(new RegExp(`### ${heading}\\n[\\s\\S]*?` + '```bash\\n([\\s\\S]*?)\\n```'));
  expect(match, `missing ${heading} example`).not.toBeNull();
  const command = match[1];
  const body = command.match(/-d '([^']+)'/);
  expect(body, `${heading} needs a JSON request body`).not.toBeNull();
  return { command, body: body[1] };
}

function parseExampleBody(body) {
  return JSON.parse(body
    .replaceAll('<lane_id>', EXAMPLE_IDS.lane)
    .replaceAll('<target_lane_id>', EXAMPLE_IDS.target)
    .replaceAll('<lane_id_1>', EXAMPLE_IDS.first)
    .replaceAll('<lane_id_2>', EXAMPLE_IDS.second));
}

/**
 * Parse a documented request body and assert the contract accepts it WITHOUT
 * silently discarding any submitted key. Zod objects strip unknown keys by
 * default, so `safeParse(...).success` alone proves nothing about whether the
 * documented fields are actually accepted.
 */
function expectDocumentedBodyAccepted(body, schema, label) {
  const input = parseExampleBody(body);
  const parsed = schema.safeParse(input);
  expect(
    parsed.success,
    `${label} example must satisfy the request contract: ${JSON.stringify(parsed.error?.issues ?? [])}`
  ).toBe(true);
  const stripped = Object.keys(input).filter((key) => !(key in (parsed.data ?? {})));
  expect(
    stripped,
    `${label} example submits fields the contract does not accept (silently stripped): ${stripped.join(', ')}`
  ).toEqual([]);
  return parsed.data;
}

describe('sessionPrompts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default mock: sessions.getById returns null (no worktree)
    sessions.getById.mockReturnValue(null);
    // Default mock: no attachments
    attachments.getBySessionId.mockReturnValue([]);
    // Default mock: existing project with no board yet.
    projects.getById.mockReturnValue(null);
    kanbanBoards.getByProjectId.mockReturnValue(null);
    kanbanLanes.getByBoardId.mockReturnValue([]);
  });

  afterEach(() => {
    // Restore env vars we may have set
    delete process.env.CIRCUSCHIEF_API_URL;
    delete process.env.PORT;
    delete process.env.CIRCUSCHIEF_HOST;
    delete process.env.CIRCUSCHIEF_SECURE;
  });

  // ── getApiBaseUrl ─────────────────────────────────────────────────────

  describe('getApiBaseUrl', () => {
    it('returns CIRCUSCHIEF_API_URL when set', () => {
      process.env.CIRCUSCHIEF_API_URL = 'https://custom.example.com';
      expect(getApiBaseUrl()).toBe('https://custom.example.com');
    });

    it('uses PORT env var when CIRCUSCHIEF_API_URL is not set', () => {
      delete process.env.CIRCUSCHIEF_API_URL;
      process.env.PORT = '3456';
      expect(getApiBaseUrl()).toBe('http://localhost:3456');
    });

    it('falls back to DEFAULT_SERVER_PORT when neither env var is set', () => {
      delete process.env.CIRCUSCHIEF_API_URL;
      delete process.env.PORT;
      expect(getApiBaseUrl()).toBe(`http://localhost:${DEFAULT_SERVER_PORT}`);
    });

    it('CIRCUSCHIEF_API_URL takes precedence over PORT', () => {
      process.env.CIRCUSCHIEF_API_URL = 'https://override.example.com';
      process.env.PORT = '9999';
      expect(getApiBaseUrl()).toBe('https://override.example.com');
    });

    it.each(['0.0.0.0', '::', '0', '127.0.0.1', 'localhost'])(
      'dials localhost when bound to %s',
      (host) => {
        delete process.env.CIRCUSCHIEF_API_URL;
        process.env.CIRCUSCHIEF_HOST = host;
        process.env.PORT = '3456';
        expect(getApiBaseUrl()).toBe('http://localhost:3456');
      }
    );

    it('dials [::1] explicitly when bound to IPv6 loopback', () => {
      delete process.env.CIRCUSCHIEF_API_URL;
      process.env.CIRCUSCHIEF_HOST = '::1';
      process.env.PORT = '3456';
      expect(getApiBaseUrl()).toBe('http://[::1]:3456');
    });

    it('dials the literal address when bound to a specific interface', () => {
      delete process.env.CIRCUSCHIEF_API_URL;
      process.env.CIRCUSCHIEF_HOST = '192.168.1.50';
      process.env.PORT = '3456';
      expect(getApiBaseUrl()).toBe('http://192.168.1.50:3456');
    });

    it('brackets IPv6 interface addresses', () => {
      delete process.env.CIRCUSCHIEF_API_URL;
      process.env.CIRCUSCHIEF_HOST = 'fd00::1';
      process.env.PORT = '3456';
      expect(getApiBaseUrl()).toBe('http://[fd00::1]:3456');
    });

    it('CIRCUSCHIEF_API_URL takes precedence over the bind host', () => {
      process.env.CIRCUSCHIEF_API_URL = 'https://override.example.com';
      process.env.CIRCUSCHIEF_HOST = '192.168.1.50';
      expect(getApiBaseUrl()).toBe('https://override.example.com');
    });

    it('uses https scheme when CIRCUSCHIEF_SECURE=1', () => {
      delete process.env.CIRCUSCHIEF_API_URL;
      process.env.CIRCUSCHIEF_HOST = '127.0.0.1';
      process.env.PORT = '3456';
      process.env.CIRCUSCHIEF_SECURE = '1';
      expect(getApiBaseUrl()).toBe('https://localhost:3456');
    });

    it('uses http scheme when CIRCUSCHIEF_SECURE is unset', () => {
      delete process.env.CIRCUSCHIEF_API_URL;
      delete process.env.CIRCUSCHIEF_SECURE;
      process.env.CIRCUSCHIEF_HOST = '127.0.0.1';
      process.env.PORT = '3456';
      expect(getApiBaseUrl()).toBe('http://localhost:3456');
    });

    it('CIRCUSCHIEF_API_URL takes precedence over CIRCUSCHIEF_SECURE', () => {
      process.env.CIRCUSCHIEF_API_URL = 'http://override.example.com';
      process.env.CIRCUSCHIEF_SECURE = '1';
      expect(getApiBaseUrl()).toBe('http://override.example.com');
    });
  });

  // ── buildPromptWithAttachments ────────────────────────────────────────

  describe('buildPromptWithAttachments', () => {
    it('returns original prompt when no attachments', () => {
      expect(buildPromptWithAttachments('hello', [])).toBe('hello');
      expect(buildPromptWithAttachments('hello', null)).toBe('hello');
      expect(buildPromptWithAttachments('hello', undefined)).toBe('hello');
    });

    it('handles text file with valid base64 content', () => {
      const att = {
        filename: 'readme.md',
        mimeType: 'text/markdown',
        content: Buffer.from('# Hello').toString('base64'),
        size: 7,
      };
      const result = buildPromptWithAttachments('Look at this', [att]);
      expect(result).toContain('## Attached Files');
      expect(result).toContain('--- File: readme.md (text/markdown) ---');
      expect(result).toContain('# Hello');
      expect(result).toContain('--- End of readme.md ---');
    });

    it('describes image files', () => {
      const att = { filename: 'pic.png', mimeType: 'image/png', content: 'abc', size: 1024 };
      const result = buildPromptWithAttachments('check', [att]);
      expect(result).toContain('[Attached image: pic.png (image/png, 1024 bytes)]');
    });

    it('describes PDF files', () => {
      const att = { filename: 'doc.pdf', mimeType: 'application/pdf', content: 'abc', size: 2048 };
      const result = buildPromptWithAttachments('read', [att]);
      expect(result).toContain('[Attached PDF: doc.pdf (2048 bytes)]');
    });

    it('describes unknown binary files', () => {
      const att = { filename: 'data.bin', mimeType: 'application/octet-stream', content: 'abc', size: 512 };
      const result = buildPromptWithAttachments('analyze', [att]);
      expect(result).toContain('[Attached file: data.bin (application/octet-stream, 512 bytes)]');
    });

    it('falls through to generic description when text file has no content', () => {
      const att = { filename: 'empty.txt', mimeType: 'text/plain', content: null, size: 0 };
      const result = buildPromptWithAttachments('check', [att]);
      expect(result).toContain('[Attached file: empty.txt');
    });

    it('handles multiple attachments', () => {
      const atts = [
        { filename: 'a.txt', mimeType: 'text/plain', content: Buffer.from('aaa').toString('base64'), size: 3 },
        { filename: 'b.png', mimeType: 'image/png', content: 'img', size: 100 },
      ];
      const result = buildPromptWithAttachments('multi', atts);
      expect(result).toContain('--- File: a.txt');
      expect(result).toContain('[Attached image: b.png');
    });
  });

  // ── getSessionAttachmentsContext ──────────────────────────────────────

  describe('getSessionAttachmentsContext', () => {
    it('returns empty string when no attachments', () => {
      attachments.getBySessionId.mockReturnValue([]);
      expect(getSessionAttachmentsContext('sess-1')).toBe('');
    });

    it('returns empty string when attachments have no filePath', () => {
      attachments.getBySessionId.mockReturnValue([
        { filename: 'test.txt', mimeType: 'text/plain', size: 5, filePath: null },
      ]);
      expect(getSessionAttachmentsContext('sess-1')).toBe('');
    });

    it('includes attachments with filePath', () => {
      attachments.getBySessionId.mockReturnValue([
        { filename: 'data.json', mimeType: 'application/json', size: 256, filePath: '/tmp/data.json' },
      ]);
      const result = getSessionAttachmentsContext('sess-1');
      expect(result).toContain('Session Attached Files');
      expect(result).toContain('/tmp/data.json');
      expect(result).toContain('data.json');
      expect(result).toContain('application/json');
      expect(result).toContain('256 B');
      expect(result).toContain('Read tool');
    });

    it('formats KB sizes', () => {
      attachments.getBySessionId.mockReturnValue([
        { filename: 'med.txt', mimeType: 'text/plain', size: 2048, filePath: '/tmp/med.txt' },
      ]);
      const result = getSessionAttachmentsContext('sess-1');
      expect(result).toContain('2.0 KB');
    });

    it('formats MB sizes', () => {
      attachments.getBySessionId.mockReturnValue([
        { filename: 'big.bin', mimeType: 'application/octet-stream', size: 2 * 1024 * 1024, filePath: '/tmp/big.bin' },
      ]);
      const result = getSessionAttachmentsContext('sess-1');
      expect(result).toContain('2.0 MB');
    });

    it('includes multiple attachments', () => {
      attachments.getBySessionId.mockReturnValue([
        { filename: 'a.txt', mimeType: 'text/plain', size: 10, filePath: '/tmp/a.txt' },
        { filename: 'b.json', mimeType: 'application/json', size: 20, filePath: '/tmp/b.json' },
      ]);
      const result = getSessionAttachmentsContext('sess-1');
      expect(result).toContain('a.txt');
      expect(result).toContain('b.json');
    });
  });

  // ── getPermissionModeForSession ───────────────────────────────────────

  describe('getPermissionModeForSession', () => {
    it('returns bypassPermissions for yolo', () => {
      expect(getPermissionModeForSession('yolo')).toBe('bypassPermissions');
    });

    it('returns default for plan', () => {
      expect(getPermissionModeForSession('plan')).toBe('default');
    });

    it('returns default for standard', () => {
      expect(getPermissionModeForSession('standard')).toBe('default');
    });

    it('returns default for undefined', () => {
      expect(getPermissionModeForSession(undefined)).toBe('default');
    });

    it('returns default for null', () => {
      expect(getPermissionModeForSession(null)).toBe('default');
    });

    it('returns default for unknown string', () => {
      expect(getPermissionModeForSession('anything-else')).toBe('default');
    });
  });

  // ── getGeminiApprovalModeForSession ──────────────────────────────────

  describe('getGeminiApprovalModeForSession', () => {
    it('maps plan to plan', () => {
      expect(getGeminiApprovalModeForSession('plan')).toBe('plan');
    });

    it('maps standard to auto_edit', () => {
      expect(getGeminiApprovalModeForSession('standard')).toBe('auto_edit');
    });

    it('maps yolo to yolo', () => {
      expect(getGeminiApprovalModeForSession('yolo')).toBe('yolo');
    });

    it('maps undefined, null, and unknown values to auto_edit', () => {
      expect(getGeminiApprovalModeForSession(undefined)).toBe('auto_edit');
      expect(getGeminiApprovalModeForSession(null)).toBe('auto_edit');
      expect(getGeminiApprovalModeForSession('anything-else')).toBe('auto_edit');
    });
  });

  // ── getMuseApprovalModeForSession ─────────────────────────────────────

  describe('getMuseApprovalModeForSession', () => {
    it('maps yolo to allowAll', () => {
      expect(getMuseApprovalModeForSession('yolo')).toBe('allowAll');
    });

    it('maps plan to promptUnmatched', () => {
      expect(getMuseApprovalModeForSession('plan')).toBe('promptUnmatched');
    });

    it('maps standard to onRequest', () => {
      expect(getMuseApprovalModeForSession('standard')).toBe('onRequest');
    });

    it('maps undefined, null, and unknown values to onRequest', () => {
      expect(getMuseApprovalModeForSession(undefined)).toBe('onRequest');
      expect(getMuseApprovalModeForSession(null)).toBe('onRequest');
      expect(getMuseApprovalModeForSession('anything-else')).toBe('onRequest');
    });
  });

  // ── PLAN_MODE_PROMPT ──────────────────────────────────────────────────

  describe('PLAN_MODE_PROMPT', () => {
    it('is a non-empty string', () => {
      expect(typeof PLAN_MODE_PROMPT).toBe('string');
      expect(PLAN_MODE_PROMPT.length).toBeGreaterThan(0);
    });

    it('contains key plan-mode instructions', () => {
      expect(PLAN_MODE_PROMPT).toContain('Plan Mode Active');
      expect(PLAN_MODE_PROMPT).toContain('Analyze the Request');
      expect(PLAN_MODE_PROMPT).toContain('Create a Plan');
      expect(PLAN_MODE_PROMPT).toContain('Get Approval');
      expect(PLAN_MODE_PROMPT).toContain('Do NOT start coding');
    });
  });

  // ── buildSystemPromptConfig ───────────────────────────────────────────

  describe('buildSystemPromptConfig', () => {
    const sessionId = 'sess-abc';
    const projectId = 'proj-xyz';

    it('explains how to discover and bind named model tiers', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      for (const phrase of [
        '/api/tiers', 'tier::<tierId>', 'Set `providerId` to `null`',
        'Copying a member `modelId`', 'not a named model tier', 'case-insensitive',
        'leading "the"', 'trailing "tier"', 'does not select a tier named Medium',
        'do not pick one', '"model":"tier::<tierId>","providerId":null',
        'currently available model choices', 'not an exhaustive validation contract',
        'SDK tier aliases', 'historical model IDs', '`fable`, `opus`, `sonnet`, and `haiku`',
      ]) expect(result).toContain(phrase);
    });

    it('documents named tiers in the schedule model field', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      const line = result.split('\n').find((entry) => entry.includes('sets pendingModel'));
      expect(line).toContain('tier::<tierId>');
      expect(line).toContain('validated and guarded against cross-kind switches');
    });

    it('includes plan mode prompt when mode is plan', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'plan');
      expect(result).toContain('Plan Mode Active');
    });

    it('excludes plan mode prompt for standard mode', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      expect(result).not.toContain('Plan Mode Active');
    });

    it('excludes plan mode prompt for yolo mode', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'yolo');
      expect(result).not.toContain('Plan Mode Active');
    });

    it('uses DEFAULT_SYSTEM_PROMPT when no custom prompt given', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      expect(result).toContain(DEFAULT_SYSTEM_PROMPT);
    });

    it('uses custom system prompt when provided', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, 'My custom prompt', 'standard');
      expect(result).toContain('My custom prompt');
      expect(result).not.toContain(DEFAULT_SYSTEM_PROMPT);
    });

    it('includes canvas write instructions for root session (no parent)', () => {
      sessions.getById.mockReturnValue({
        id: 'root-123',
        parentSessionId: null,
        gitWorktree: null,
        gitBranch: null,
      });
      sessions.getRootSessionId.mockReturnValue('root-123');

      const result = buildSystemPromptConfig('root-123', projectId, null, 'standard');
      // Canvas is workspace-addressed; root session IS its own workspace
      expect(result).toContain('/api/workspaces/root-123/canvas');
      expect(result).toContain('POST');
    });

    it('child session resolves to its workspace (root) ID for canvas URL', () => {
      sessions.getById.mockReturnValue({
        id: 'child-456',
        parentSessionId: 'parent-789',
        gitWorktree: null,
        gitBranch: null,
      });
      sessions.getRootSessionId.mockReturnValue('root-123');

      const result = buildSystemPromptConfig('child-456', projectId, null, 'standard');
      // Canvas is addressed via workspace (root) ID, not the child's own ID
      expect(result).toContain('/api/workspaces/root-123/canvas');
      expect(result).not.toContain('/api/workspaces/child-456/canvas');
      // Session-scoped canvas URLs must not appear at all
      expect(result).not.toContain('/api/sessions/child-456/canvas');
      expect(result).not.toContain('/api/sessions/root-123/canvas');
    });

    it('documents the canvas content endpoint for a child session', () => {
      sessions.getById.mockReturnValue({ id: 'child-456', parentSessionId: 'parent-789', gitWorktree: null, gitBranch: null });
      sessions.getRootSessionId.mockReturnValue('root-123');
      const result = buildSystemPromptConfig('child-456', projectId, null, 'standard');
      const start = result.indexOf('### Canvas file content');
      const end = result.indexOf('### Accessing Historical Versions');
      const section = start < 0 || end < 0 ? '' : result.slice(start, end);
      for (const expected of [
        '/api/workspaces/root-123/canvas/file/{url-encoded-filename}/content',
        '`{ content, data, type, mimeType, filename }`', 'newest active version',
        'Text, markdown, and code are in `content`', 'Valid JSON is returned as a parsed JSON value in `data`',
        'Unparseable JSON content is retained as a string in `data`',
        'Images and PDFs are base64 in `data`', '404 { error: "File not found" }',
        'Omit `version`', 'quarterly%20report%20%231.md', 'filePath', 'Read tool',
      ]) expect(section).toContain(expected);
      expect(section).not.toContain('JSON text is in `data`');
      for (const forbidden of ['/api/sessions/', '/api/workspaces/child-456/canvas', '/stream', '/tmp/canvas-']) {
        expect(section).not.toContain(forbidden);
      }
      expect(start).toBeGreaterThan(result.indexOf('## Reading from Canvas'));
      expect(start).toBeGreaterThan(result.indexOf('Then use the Read tool on the returned filePath'));
      expect(end).toBeGreaterThan(start);
    });

    it('documents the canvas content endpoint in the agent system-prompt reference', () => {
      const reference = readFileSync(new URL('../../../../docs/agent-system-prompt.md', import.meta.url), 'utf8');
      const row = reference.split('\n').find((line) => line.includes('`/api/workspaces/{workspaceId}/canvas/file/{filename}/content`')) ?? '';
      for (const expected of [
        '`{ content, data, type, mimeType, filename }`', 'Text, markdown, and code are in `content`',
        'Valid JSON is returned as a parsed JSON value in `data`',
        'Unparseable JSON content is retained as a string in `data`', 'Images and PDFs are base64 in `data`', 'Omit `version`',
        'newest active version', '`404 { error: "File not found" }`', 'Percent-encode reserved filename characters',
      ]) expect(row).toContain(expected);
      expect(row).not.toContain('JSON text is in `data`');
      expect(row).not.toContain('File not found on canvas');
      expect(row).not.toContain('/stream');
      expect(reference).toContain('`/api/workspaces/{workspaceId}/canvas/file/{filename}`');
    });

    it('includes canvas read instructions', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      expect(result).toContain('Reading from Canvas');
      expect(result).toContain('curl');
    });

    it('handles null session gracefully in canvas prompts', () => {
      sessions.getById.mockReturnValue(null);

      const result = buildSystemPromptConfig('unknown-session', projectId, null, 'standard');
      // When session lookup returns null, workspace ID falls back to 'unknown-workspace'
      expect(result).toContain('/api/workspaces/unknown-workspace/canvas');
      expect(result).not.toContain('/api/workspaces/null/canvas');
    });

    it('uses workspace (root) ID for all canvas endpoints including history', () => {
      sessions.getById.mockReturnValue({
        id: 'child-456',
        parentSessionId: 'parent-789',
        gitWorktree: null,
        gitBranch: null,
      });
      sessions.getRootSessionId.mockReturnValue('root-123');

      const result = buildSystemPromptConfig('child-456', projectId, null, 'standard');
      // All canvas URLs should use the workspace (root) ID
      expect(result).toContain('/api/workspaces/root-123/canvas/file/');
      expect(result).toContain('/history/');
      expect(result).toContain('curl -X DELETE');
      expect(result).toContain('all active versions');
      expect(result).toContain('quarterly%20report%20%231.md');
      expect(result).not.toContain('/api/workspaces/child-456/canvas/file/');
    });

    it('canvas URL falls back to session ID when getRootSessionId returns null', () => {
      sessions.getById.mockReturnValue({
        id: 'orphan-123',
        parentSessionId: 'nonexistent-parent',
        gitWorktree: null,
        gitBranch: null,
      });
      // When getRootSessionId returns null, workspace ID falls back to sessionId
      sessions.getRootSessionId.mockReturnValue(null);

      const result = buildSystemPromptConfig('orphan-123', projectId, null, 'standard');
      expect(result).toContain('/api/workspaces/orphan-123/canvas');
      expect(result).toBeDefined();
      expect(result).not.toContain('/api/workspaces/null/canvas');
      // Workspace ID should fall back to the sessionId when root is null
      expect(result).toContain('**Current Workspace ID:** orphan-123');
    });

    it('maintains correct prompt ordering without exposing child session context', () => {
      sessions.getById.mockReturnValue({
        id: 'child-456',
        parentSessionId: 'parent-789',
        gitWorktree: null,
        gitBranch: null,
      });
      sessions.getRootSessionId = vi.fn().mockReturnValue('root-123');

      const result = buildSystemPromptConfig('child-456', projectId, null, 'standard');
      const childCtxIdx = result.indexOf('## Child Session');
      const canvasWriteIdx = result.indexOf('When you generate artifacts');
      const canvasReadIdx = result.indexOf('## Reading from Canvas');

      expect(childCtxIdx).toBe(-1);
      expect(canvasWriteIdx).toBeGreaterThanOrEqual(0);
      expect(canvasReadIdx).toBeGreaterThan(canvasWriteIdx);
    });

    it('includes session API instructions with sessionId, projectId and workspaceId', () => {
      sessions.getRootSessionId.mockReturnValue('workspace-root-id');
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      expect(result).toContain('Session Management API');
      expect(result).toContain(sessionId);
      expect(result).toContain(projectId);
      expect(result).toContain('**Current Workspace ID:** workspace-root-id');
    });

    it('describes provider models as discoverable choices, not the complete validation contract', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

      expect(result).toContain('currently available model choices');
      expect(result).toContain('not an exhaustive validation contract');
      expect(result).toContain('SDK tier aliases');
      expect(result).toContain('historical model IDs');
    });

    it('documents workspace creation and add-session verbs (not bare parentSessionId)', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

      // New workspace verb
      expect(result).toContain('Create a New Workspace');
      expect(result).toContain('/api/projects/');
      expect(result).toContain('/workspaces');
      // Add session verb
      expect(result).toContain('Add a Session to this Workspace');
      expect(result).toContain('/api/workspaces/');
      expect(result).toContain('/sessions');
      // Prompt is the only required field for workspace creation
      expect(result).toContain('-d \'{"prompt": "Your task description here"}\'');
      expect(result).toContain('Only `prompt` is required');
      // parentSessionId IS exposed and required for adding a session to a workspace
      expect(result).toContain('`parentSessionId`');
      // Model and other optional fields still documented
      expect(result).toContain('`model`');
      expect(result).toContain('`startImmediately`');
    });

    it('instructs agent to pass a required parentSessionId to chain sessions', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      expect(result).toContain('parentSessionId');
      expect(result).not.toContain('afterSessionId');
      expect(result).toContain(sessionId); // current session ID as the example value
    });

    it('omits workflow completion instructions when the session is not a lane-run participant', () => {
      sessions.getById.mockReturnValue({ id: sessionId, laneRunId: null });
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      expect(result).not.toContain('Workflow Completion');
      expect(result).not.toContain('/workflow/complete');
    });

    it('does not document an agent-invoked completion endpoint for lane runs', () => {
      sessions.getById.mockReturnValue({ id: sessionId, laneRunId: 'lane-run-1' });
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      expect(result).not.toContain('Workflow Completion');
      expect(result).not.toContain('/workflow/complete');
      expect(result).not.toContain('workflowTurnToken');
    });

    it('keeps the agent system-prompt reference aligned with the shipped API', () => {
      const reference = readFileSync(new URL('../../../../docs/agent-system-prompt.md', import.meta.url), 'utf8');

      expect(reference).not.toContain('/workflow/complete');
      expect(reference).not.toContain('workflowTurnToken');
      expect(reference).not.toContain('buildWorkflowCompletionInstructions');
      expect(reference).toContain('A plain successful turn end means the worker\'s own work is complete');
      for (const phrase of ['/api/tiers', 'tier::<tierId>', 'Set `providerId` to `null`', 'not a named model tier']) {
        expect(reference).toContain(phrase);
      }
    });

    it('uses a future-safe placeholder in the session schedule example', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      const scheduleSection = result.slice(result.indexOf('### Schedule Current Session to Continue Later'));

      expect(scheduleSection).toContain('/schedule');
      expect(scheduleSection).toContain('<future ISO 8601 timestamp>');
      expect(scheduleSection).not.toContain('2026-06-27T14:30:00Z');
    });

    it('disambiguates workspace grouping from Codex workspace-write sandbox', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      expect(result).toContain('workspace-write');
      // The disambiguation note should be present
      expect(result).toContain('distinct');
    });

    it('uses current session ID for workflow summary examples', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

      expect(result).toContain(`/api/sessions/${sessionId}/summary?generate=true`);
      expect(result).not.toContain('/api/sessions/<session_id>/summary');
    });

    it('includes worktree context when session has gitWorktree', () => {
      sessions.getById.mockReturnValue({
        gitWorktree: '/home/user/worktree',
        gitBranch: 'feature/test',
      });
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      expect(result).toContain('Git Worktree Session');
      expect(result).toContain('/home/user/worktree');
      expect(result).toContain('feature/test');
    });

    it('excludes worktree context when session has no gitWorktree', () => {
      sessions.getById.mockReturnValue({ gitWorktree: null, gitBranch: null });
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      expect(result).not.toContain('Git Worktree Session');
    });

    it('includes attachment context when attachments exist', () => {
      attachments.getBySessionId.mockReturnValue([
        { filename: 'file.txt', mimeType: 'text/plain', size: 10, filePath: '/tmp/file.txt' },
      ]);
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      expect(result).toContain('Session Attached Files');
      expect(result).toContain('file.txt');
    });

    it('plan mode prompt appears before canvas instructions', () => {
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'plan');
      const planIdx = result.indexOf('Plan Mode Active');
      const canvasIdx = result.indexOf('canvas');
      expect(planIdx).toBeLessThan(canvasIdx);
    });

    describe('child session context', () => {
      it('does not include child session context when session has parentSessionId', () => {
        sessions.getById.mockReturnValue({
          id: 'child-789',
          gitWorktree: null,
          gitBranch: null,
          parentSessionId: 'parent-123',
        });
        sessions.getRootSessionId.mockReturnValue('root-456');

        const result = buildSystemPromptConfig('child-789', 'proj-xyz', null, 'standard');

        expect(result).not.toContain('## Child Session');
        expect(result).not.toContain('Parent Session ID');
        expect(result).not.toContain('Root Session ID');
        // getRootSessionId IS called now (for workspace ID injection in session API instructions)
        expect(sessions.getRootSessionId).toHaveBeenCalledWith('child-789');
      });

      it('excludes child session context when session has no parentSessionId', () => {
        sessions.getById.mockReturnValue({
          gitWorktree: null,
          gitBranch: null,
          parentSessionId: null,
        });

        const result = buildSystemPromptConfig('session-123', 'proj-xyz', null, 'standard');

        expect(result).not.toContain('## Child Session');
        expect(result).not.toContain('Parent Session ID:');
      });

      it('excludes child session context when session is null', () => {
        sessions.getById.mockReturnValue(null);

        const result = buildSystemPromptConfig('session-123', 'proj-xyz', null, 'standard');

        expect(result).not.toContain('## Child Session');
      });

      it('places worktree context after base prompt without child context', () => {
        sessions.getById.mockReturnValue({
          id: 'child-789',
          gitWorktree: '/path/to/worktree',
          gitBranch: 'feature',
          parentSessionId: 'parent-123',
        });
        sessions.getRootSessionId.mockReturnValue('root-456');

        const result = buildSystemPromptConfig('child-789', 'proj-xyz', null, 'standard');

        const basePromptIdx = result.indexOf('You are an AI coding assistant');
        const childCtxIdx = result.indexOf('## Child Session');
        const worktreeIdx = result.indexOf('## Git Worktree Session');

        expect(basePromptIdx).toBeGreaterThanOrEqual(0);
        expect(childCtxIdx).toBe(-1);
        expect(worktreeIdx).toBeGreaterThanOrEqual(0);
        expect(basePromptIdx).toBeLessThan(worktreeIdx);
      });
    });

    it('includes kanban API instructions when the project exists', () => {
      projects.getById.mockReturnValue({});
      kanbanBoards.getByProjectId.mockReturnValue({ id: 'board-1' });
      kanbanLanes.getByBoardId.mockReturnValue([
        { id: 'lane-1', name: 'To Do' },
        { id: 'lane-2', name: 'In Progress' },
      ]);

      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

      expect(result).toContain('Kanban Board API');
      expect(result).toContain('/api/projects/');
      expect(result).toContain('/kanban');
    });

    it('excludes kanban API instructions when project is not found', () => {
      projects.getById.mockReturnValue(null);

      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

      expect(result).not.toContain('Kanban Board API');
    });

    it('includes lane names in kanban instructions when board exists', () => {
      projects.getById.mockReturnValue({});
      kanbanBoards.getByProjectId.mockReturnValue({ id: 'board-1' });
      kanbanLanes.getByBoardId.mockReturnValue([
        { id: 'lane-1', name: 'To Do' },
        { id: 'lane-2', name: 'Done' },
      ]);

      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

      expect(result).toContain('Available Lanes');
      expect(result).toContain('"To Do"');
      expect(result).toContain('"Done"');
      expect(result).toContain('lane-1');
      expect(result).toContain('lane-2');
    });

    it('includes kanban instructions without lane context when no board exists yet', () => {
      projects.getById.mockReturnValue({});
      kanbanBoards.getByProjectId.mockReturnValue(null);

      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

      expect(result).toContain('Kanban Board API');
      expect(result).not.toContain('Available Lanes');
    });

    it('includes kanban API endpoints in instructions', () => {
      projects.getById.mockReturnValue({});
      kanbanBoards.getByProjectId.mockReturnValue({ id: 'board-1' });
      kanbanLanes.getByBoardId.mockReturnValue([]);

      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

      expect(result).toContain('Get Board with All Lanes and Cards');
      expect(result).toContain('Add Current Workspace to the Board');
      expect(result).toContain("Move this Workspace's Card");
      expect(result).toContain('Remove a Card from the Board');
      expect(result).toContain('Create a New Lane');
      expect(result).toContain('Update a Lane');
      expect(result).toContain('Delete a Lane');
    });

    it('documents every contract lane field for create and update', () => {
      projects.getById.mockReturnValue({});
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      const laneFields = result.slice(
        result.indexOf('### Lane Request Fields'),
        result.indexOf('### Add Current Workspace to the Board')
      );

      const updateFields = Object.keys(UpdateKanbanLaneRequest.shape);

      // Unwrap optional/nullable wrappers to reach the inner schema (e.g. ZodEnum).
      const unwrapAll = (schema) => {
        let current = schema;
        while (typeof current?.unwrap === 'function') current = current.unwrap();
        return current;
      };

      const laneContracts = [
        ['create', CreateKanbanLaneRequest],
        ['update', UpdateKanbanLaneRequest],
      ];

      for (const [contractName, contract] of laneContracts) {
        for (const [field, fieldSchema] of Object.entries(contract.shape)) {
          expect(laneFields, `missing ${contractName} field ${field}`).toContain(`\`${field}\``);
          // Documented enum values are derived from the contract, not hand-maintained.
          const enumValues = unwrapAll(fieldSchema)?.options;
          if (!Array.isArray(enumValues)) continue;
          for (const value of enumValues) {
            expect(
              laneFields,
              `missing ${contractName} enum value \`${value}\` for ${field}`
            ).toContain(`\`${value}\``);
          }
        }
      }

      for (const field of Object.keys(CreateKanbanLaneRequest.shape)) {
        expect(updateFields, `update contract dropped create field ${field}`).toContain(field);
      }
      expect(updateFields).toContain('completionTargetLaneId');
      expect(laneFields).toContain('`completionTargetLaneId`');
      // completionTargetLaneId is accepted on lane creation too; "update-only" is stale.
      expect(laneFields).toContain('accepted on both create and update');
      expect(laneFields).not.toContain('update-only');
      expect(laneFields).toContain('omitted fields preserve their current values');
      expect(laneFields).toContain('explicit `null` clears nullable settings');
      expect(laneFields).toContain('mutually exclusive');
      expect(laneFields).toContain('different lane on the same board');
      expect(laneFields).toContain('`null` clears the destination');
      // Prose requirements the schemas cannot express: the runtime automation
      // prerequisite for completion routing and its failure code.
      expect(laneFields).toContain('requires on-entry automation');
      expect(laneFields).toContain('KANBAN_LANE_AUTOMATION_REQUIRED');
    });

    it('does not advertise the removed completionMode field or obsolete completion modes', () => {
      projects.getById.mockReturnValue({});
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      const kanbanSection = result.slice(result.indexOf('## Kanban Board API'));

      expect(kanbanSection).not.toContain('completionMode');
      expect(kanbanSection).not.toContain('legacy');
      expect(kanbanSection).not.toContain('shadow');
      expect(kanbanSection).not.toContain('structured');
    });

    it('documents board discovery before ID-dependent lane changes and executable request examples', () => {
      projects.getById.mockReturnValue({});
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
      const boardRead = result.indexOf(`curl http://localhost:${DEFAULT_SERVER_PORT}/api/projects/${projectId}/kanban`);
      const completionUpdate = result.indexOf('### Set Completion Routing');
      const reorder = result.indexOf('### Reorder Lanes');

      expect(boardRead).toBeGreaterThanOrEqual(0);
      expect(result).toContain('authoritative source for current settings and lane IDs');
      expect(result).toContain('use those returned IDs rather than guessing');
      expect(boardRead).toBeLessThan(completionUpdate);
      expect(boardRead).toBeLessThan(reorder);

      const minimalCreate = extractKanbanExample(result, 'Create a New Lane');
      const automatedCreate = extractKanbanExample(result, 'Create a Lane with Prompt Automation');
      const rename = extractKanbanExample(result, 'Update a Lane');
      const completion = extractKanbanExample(result, 'Set Completion Routing');
      const clear = extractKanbanExample(result, 'Clear Lane Automation and Completion Routing');
      const reorderExample = extractKanbanExample(result, 'Reorder Lanes');

      expect(minimalCreate.command).toContain(`-X POST http://localhost:${DEFAULT_SERVER_PORT}/api/projects/${projectId}/kanban/lanes`);
      expect(automatedCreate.command).toContain(`-X POST http://localhost:${DEFAULT_SERVER_PORT}/api/projects/${projectId}/kanban/lanes`);
      expect(rename.command).toContain(`/api/projects/${projectId}/kanban/lanes/<lane_id>`);
      expect(completion.command).toContain(`/api/projects/${projectId}/kanban/lanes/<lane_id>`);
      expect(clear.command).toContain(`/api/projects/${projectId}/kanban/lanes/<lane_id>`);
      expect(reorderExample.command).toContain(`-X PUT http://localhost:${DEFAULT_SERVER_PORT}/api/projects/${projectId}/kanban/lanes/reorder`);

      expectDocumentedBodyAccepted(minimalCreate.body, CreateKanbanLaneRequest, 'minimal create');
      expectDocumentedBodyAccepted(automatedCreate.body, CreateKanbanLaneRequest, 'automated create');
      expectDocumentedBodyAccepted(rename.body, UpdateKanbanLaneRequest, 'rename');
      expectDocumentedBodyAccepted(completion.body, UpdateKanbanLaneRequest, 'completion routing');
      expectDocumentedBodyAccepted(clear.body, UpdateKanbanLaneRequest, 'clear');
      expectDocumentedBodyAccepted(reorderExample.body, ReorderKanbanLanesRequest, 'reorder');

      // The routing example must be executable on its own: a completion target
      // requires on-entry automation, so the example must configure it in the
      // same request instead of assuming the lane already has it.
      const completionBody = parseExampleBody(completion.body);
      expect(completionBody.completionTargetLaneId).toBe(EXAMPLE_IDS.target);
      expect(
        completionBody.onEnterPrompt?.trim(),
        'routing example must configure on-entry automation itself'
      ).toBeTruthy();

      const routingSection = result.slice(completionUpdate, result.indexOf('### Clear Lane Automation and Completion Routing'));
      expect(routingSection).toContain('on-entry automation');
    });

    it('explains how to replace or disable lane-entry automation', () => {
      projects.getById.mockReturnValue({});
      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

      expect(result).toContain('set `onEnterPrompt` and `onEnterTemplateId: null`');
      expect(result).toContain('set `onEnterTemplateId` and `onEnterPrompt: null`');
      expect(result).toContain('"onEnterTemplateId":null,"onEnterPrompt":null');
    });

    it('uses workspaceId (not sessionId) and by-workspace routes in kanban instructions', () => {
      projects.getById.mockReturnValue({});
      kanbanBoards.getByProjectId.mockReturnValue({ id: 'board-1' });
      kanbanLanes.getByBoardId.mockReturnValue([]);

      // getRootSessionId returns the session itself (it is a root)
      sessions.getRootSessionId.mockReturnValue(sessionId);

      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

      // Kanban add-to-board uses workspaceId
      expect(result).toContain(`"workspaceId": "${sessionId}"`);
      // Route and delete use by-workspace routes.
      expect(result).toContain(`/kanban/cards/by-workspace/${sessionId}/lane`);
      expect(result).toContain(`/kanban/cards/by-workspace/${sessionId}`);
      expect(result).not.toContain(['X-Circus-Session', 'Capability'].join('-'));
      // No sessionId field in kanban examples
      expect(result).not.toContain(`"sessionId": "${sessionId}"`);
      // No <card_id> placeholder in kanban examples
      expect(result).not.toContain('kanban/cards/<card_id>');
    });

    it('falls back to sessionId as workspaceId when getRootSessionId returns null', () => {
      projects.getById.mockReturnValue({});
      kanbanBoards.getByProjectId.mockReturnValue(null);
      kanbanLanes.getByBoardId.mockReturnValue([]);

      sessions.getRootSessionId.mockReturnValue(null);

      const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

      expect(result).toContain(`"workspaceId": "${sessionId}"`);
      expect(result).toContain(`/kanban/cards/by-workspace/${sessionId}/lane`);
    });

    describe('command API instructions', () => {
      it('always includes Circus Commands section', () => {
        const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

        expect(result).toContain('## Circus Commands');
        expect(result).toContain('/circus-commands');
        expect(result).toContain('/runs');
        expect(result).toContain('/run');
        expect(result).toContain('/kill');
      });

      it('includes section even when no commands are configured', () => {
        const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

        expect(result).toContain('## Circus Commands');
      });

      it('section appears between Session Management and Kanban', () => {
        projects.getById.mockReturnValue({});
        kanbanBoards.getByProjectId.mockReturnValue({ id: 'board-1' });
        kanbanLanes.getByBoardId.mockReturnValue([]);

        const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

        const sessionApiIdx = result.indexOf('## Session Management API');
        const commandIdx = result.indexOf('## Circus Commands');
        const kanbanIdx = result.indexOf('## Kanban Board API');

        expect(sessionApiIdx).toBeGreaterThanOrEqual(0);
        expect(commandIdx).toBeGreaterThanOrEqual(0);
        expect(kanbanIdx).toBeGreaterThanOrEqual(0);
        expect(commandIdx).toBeGreaterThan(sessionApiIdx);
        expect(commandIdx).toBeLessThan(kanbanIdx);
      });

      it('kill endpoint is documented', () => {
        const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

        expect(result).toContain(`/api/sessions/${sessionId}/circus-commands/runs/<run_id>/kill`);
      });

      it('uses session-scoped command routes without tree traversal terms', () => {
        const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

        expect(result).toContain(`curl http://localhost:5000/api/sessions/${sessionId}/circus-commands`);
        expect(result).not.toContain(`/api/projects/${projectId}/circus-commands`);
        expect(result).not.toContain('Root Session ID');
        expect(result).not.toContain('Parent Session ID');
      });

      it('run response shape is documented', () => {
        const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

        expect(result).toContain('runId');
        expect(result).toContain('buttonId');
        expect(result).toContain('status');
        expect(result).toContain('exitCode');
        expect(result).toContain('output');
        expect(result).toContain('startedAt');
        expect(result).toContain('completedAt');
      });

      it('includes discoverability note', () => {
        const result = buildSystemPromptConfig(sessionId, projectId, null, 'standard');

        expect(result).toContain('When the user asks to');
      });
    });
  });
});

describe('self-signed agent API trust (Finding 1)', () => {
  const sessionId = 'sess-trust';
  const projectId = 'proj-trust';

  beforeEach(() => {
    vi.clearAllMocks();
    sessions.getById.mockReturnValue(null);
    attachments.getBySessionId.mockReturnValue([]);
    projects.getById.mockReturnValue(null);
    kanbanBoards.getByProjectId.mockReturnValue(null);
    kanbanLanes.getByBoardId.mockReturnValue([]);
  });

  function selfSignedEnv(certPath) {
    delete process.env.CIRCUSCHIEF_API_URL;
    delete process.env.CIRCUSCHIEF_HOST;
    process.env.CIRCUSCHIEF_SECURE = '1';
    process.env.CIRCUSCHIEF_CA_CERT = certPath;
  }

  afterEach(() => {
    delete process.env.CIRCUSCHIEF_CA_CERT;
  });

  it('every generated API curl command pins --cacert in self-signed mode', () => {
    selfSignedEnv('/srv/tls/cert.pem');
    process.env.PORT = '5000';
    const prompt = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
    const commands = extractCurlCommands(prompt);
    // Canvas + session/workspace/provider/scheduling + commands + Kanban.
    expect(commands.length).toBeGreaterThan(20);
    for (const command of commands) {
      expect(command).toContain("--cacert '/srv/tls/cert.pem'");
      expect(command).not.toContain('--insecure');
    }
  });

  it('shell-quotes hostile certificate paths in every command', () => {
    const hostile = "/tmp/a b'o$d`e/cert.pem";
    selfSignedEnv(hostile);
    process.env.PORT = '5000';
    const prompt = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
    const commands = extractCurlCommands(prompt);
    expect(commands.length).toBeGreaterThan(20);
    for (const command of commands) {
      expect(command).toContain(`--cacert ${shellQuote(hostile)}`);
    }
  });

  it('uses plain curl over HTTP', () => {
    delete process.env.CIRCUSCHIEF_API_URL;
    delete process.env.CIRCUSCHIEF_SECURE;
    delete process.env.CIRCUSCHIEF_CA_CERT;
    process.env.PORT = '5000';
    const prompt = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
    const commands = extractCurlCommands(prompt);
    expect(commands.length).toBeGreaterThan(20);
    for (const command of commands) {
      expect(command).not.toContain('--cacert');
    }
  });

  it('uses plain curl for ordinarily trusted custom TLS', () => {
    delete process.env.CIRCUSCHIEF_API_URL;
    process.env.CIRCUSCHIEF_SECURE = '1';
    delete process.env.CIRCUSCHIEF_CA_CERT;
    process.env.PORT = '5000';
    const prompt = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
    const commands = extractCurlCommands(prompt);
    expect(commands.length).toBeGreaterThan(20);
    for (const command of commands) {
      expect(command).not.toContain('--cacert');
    }
  });

  it('never attaches the local cert to an override endpoint', () => {
    selfSignedEnv('/srv/tls/cert.pem');
    process.env.CIRCUSCHIEF_API_URL = 'https://unrelated.example.com:5443';
    const prompt = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
    const commands = extractCurlCommands(prompt);
    expect(commands.length).toBeGreaterThan(20);
    for (const command of commands) {
      expect(command).not.toContain('--cacert');
      expect(command).toContain('https://unrelated.example.com:5443');
    }
  });

  it('documents TLS trust for other clients only in self-signed mode', () => {
    selfSignedEnv('/srv/tls/cert.pem');
    process.env.PORT = '5000';
    const trusted = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
    expect(trusted).toContain('## TLS Trust');
    expect(trusted).toContain('/srv/tls/cert.pem');
    expect(trusted).toContain('NODE_EXTRA_CA_CERTS');

    delete process.env.CIRCUSCHIEF_SECURE;
    delete process.env.CIRCUSCHIEF_CA_CERT;
    const plain = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
    expect(plain).not.toContain('## TLS Trust');
  });

  it('documents named tiers in lane model fields', () => {
    projects.getById.mockReturnValue({ id: projectId });
    const instructions = buildKanbanApiInstructions(sessionId, projectId);
    const modelLine = instructions.split('\n').find((line) => line.startsWith('- `onEnterModel`'));
    const providerLine = instructions.split('\n').find((line) => line.startsWith('- `onEnterProviderId`'));
    expect(modelLine).toContain('tier::<tierId>');
    expect(providerLine).toContain('null for a tier reference');
    expect(instructions).toContain('"onEnterModel":"gpt-5.6"');
  });

  it('dynamic Kanban instructions pin --cacert in self-signed mode', () => {
    selfSignedEnv('/srv/tls/cert.pem');
    process.env.PORT = '5000';
    projects.getById.mockReturnValue({ id: projectId });
    kanbanBoards.getByProjectId.mockReturnValue({ id: 'board-1' });
    kanbanLanes.getByBoardId.mockReturnValue([
      { id: '11111111-1111-4111-8111-111111111111', name: 'Doing' },
    ]);
    const instructions = buildKanbanApiInstructions(sessionId, projectId);
    expect(instructions).toContain('"Doing"');
    const commands = extractCurlCommands(instructions);
    expect(commands.length).toBeGreaterThan(5);
    for (const command of commands) {
      expect(command).toContain("--cacert '/srv/tls/cert.pem'");
    }
  });

  it.skipIf(!hasOpensslPrompts)(
    'a generated curl command reaches a self-signed HTTPS API with verification enabled',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'prompt-trust-'));
      const keyPath = join(dir, 'key.pem');
      const certPath = join(dir, 'cert.pem');
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
          '-keyout', keyPath, '-out', certPath, '-subj', '/CN=localhost',
          '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1'],
        { stdio: 'ignore' }
      );
      // Stub HTTPS endpoint via openssl s_server: it answers with a status
      // page for any path, which is enough to prove the generated command
      // completes a verified TLS handshake and gets an HTTP response.
      // (A Node https stub is unusable here: this machine stalls curl→Node
      // loopback traffic, while curl→s_server and Node→Node both work.)
      const port = 48997;
      const stub = spawn('openssl', [
        's_server', '-accept', `127.0.0.1:${port}`, '-cert', certPath, '-key', keyPath,
        '-WWW', '-naccept', '5',
      ], { stdio: 'ignore' });
      try {
        // Wait until the stub accepts TLS (exit 60 = reached, untrusted).
        const deadline = Date.now() + 15000;
        for (;;) {
          const probe = spawnSync('curl', ['-sS', '-m', '2', `https://localhost:${port}/`], { encoding: 'utf-8' });
          if (probe.status === 60) break;
          if (Date.now() > deadline) throw new Error(`s_server stub never came up (last status=${probe.status})`);
          await new Promise((r) => setTimeout(r, 200));
        }
        process.env.PORT = String(port);
        selfSignedEnv(certPath);
        const prompt = buildSystemPromptConfig(sessionId, projectId, null, 'standard');
        const listCommand = extractCurlCommands(prompt).find((line) => /\/canvas$/.test(line.trim()));
        expect(listCommand, 'expected a generated canvas-list curl command').toBeDefined();
        // Verification stays enabled: no bypass flags in the generated command.
        expect(listCommand).not.toContain('--insecure');
        expect(listCommand).not.toMatch(/(^|\s)-k(\s|$)/);
        // Control: without trust, curl rejects the self-signed certificate.
        expect(() => execFileSync(`curl -sS -m 8 https://localhost:${port}/api/workspaces/x/canvas`, { shell: '/bin/bash' })).toThrow();
        // The generated command completes a verified handshake and reads a response.
        const output = execFileSync(listCommand, { shell: '/bin/bash', encoding: 'utf-8' });
        expect(output.length).toBeGreaterThan(0);
      } finally {
        stub.kill('SIGKILL');
      }
    },
    60000
  );
});

it.each([
  ['photo.png', 'image/png'],
  ['document.pdf', 'application/pdf'],
])('includes the saved path for a current %s attachment', (filename, mimeType) => {
  const filePath = `/work/.attachments/id-${filename}`;
  const prompt = buildPromptWithAttachments('inspect', [{ filename, mimeType, size: 5, filePath }]);
  expect(prompt).toContain(filePath);
});
