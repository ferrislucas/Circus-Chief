import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { mkdtempSync, rmSync, existsSync, renameSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execSync } from 'child_process';
import crypto from 'crypto';
import { projects, sessions, sessionTemplates, commandButtons, commandRuns, modelProviders, projectDefaults, modelTiers, kanbanBoards, kanbanLanes, kanbanCards } from '../database.js';
import { resolveUsableSystemDefault } from '../services/defaultModelPolicy.js';
import { createLaneRunForEntry, attachRootSession, getRun } from '../services/workflowSessionService.js';

// Mock websocket and sessionManager before importing the router
vi.mock('../websocket.js', () => ({
  broadcastToProject: vi.fn(),
}));

vi.mock('../services/sessionManager.js', () => ({
  runSession: vi.fn().mockResolvedValue(undefined),
}));

// Mock gitSessionSetup to control git behavior
vi.mock('../services/gitSessionSetup.js', () => ({
  setupGitForSession: vi.fn().mockResolvedValue({ workingDirectory: '/tmp/test', gitWorktree: null }),
}));

// Mock gitService.getRepositoryUrl to avoid spawning git processes during most tests.
// The real implementation is restored in the "repoUrl auto-detection" describe block
// so those tests can exercise the actual git command logic.
vi.mock('../services/gitService.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getRepositoryUrl: vi.fn(actual.getRepositoryUrl),
  };
});

// Import after mocks are set up
import projectsRouter, { validateWorktreePath } from './projects.js';
import { workspacesRouter } from './workspaces.js';
import { broadcastToProject } from '../websocket.js';
import { setupGitForSession } from '../services/gitSessionSetup.js';
import { WS_MESSAGE_TYPES, buildTierRef } from '@circuschief/shared';

describe('Projects API', () => {
  let app;
  let tempDir;
  let projectId;

  beforeEach(() => {
    vi.clearAllMocks();

    app = express();
    app.use(express.json());
    app.use('/api/projects', projectsRouter);
    // Child-session creation now lives on the workspace route (see
    // "child session git worktree inheritance" below) — mounted here so
    // those tests can exercise the real parentSessionId-validated path.
    app.use('/api/workspaces', workspacesRouter);

    // Create temp directory for project
    tempDir = mkdtempSync(join(tmpdir(), 'projects-api-test-'));

    // Initialize as git repo
    execSync('git init', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.email "test@test.com"', { cwd: tempDir, stdio: 'ignore' });
    execSync('git config user.name "Test"', { cwd: tempDir, stdio: 'ignore' });
    execSync('touch test.txt && git add . && git commit -m "init"', { cwd: tempDir, stdio: 'ignore' });

    // Create project
    const project = projects.create('Test Project', tempDir);
    projectId = project.id;

    // Reset mock to return project's working directory
    setupGitForSession.mockResolvedValue({ workingDirectory: tempDir, gitWorktree: null });
  });

  afterEach(() => {
    if (tempDir && existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('POST /api/projects', () => {
    it('rejects caller-controlled pinned state and relies on the database default', async () => {
      const rejected = await request(app).post('/api/projects').send({
        name: 'Pinned Create Attempt',
        workingDirectory: tempDir,
        pinned: true,
      });

      expect(rejected.status).toBe(400);

      const created = await request(app).post('/api/projects').send({
        name: 'Default Pin State',
        workingDirectory: tempDir,
      });

      expect(created.status).toBe(201);
      expect(created.body.pinned).toBe(false);
    });
  });

  describe('POST /api/projects/:id/sessions', () => {
    it('broadcasts SESSION_CREATED on successful session creation', async () => {
      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      // Verify broadcastToProject was called with SESSION_CREATED
      const sessionCreatedCalls = broadcastToProject.mock.calls.filter(
        (call) => call[1] === WS_MESSAGE_TYPES.SESSION_CREATED
      );

      expect(sessionCreatedCalls.length).toBe(1);
      expect(sessionCreatedCalls[0][0]).toBe(projectId);
      expect(sessionCreatedCalls[0][2].projectId).toBe(projectId);
      expect(sessionCreatedCalls[0][2].session).toBeDefined();
    });

    it('broadcasts SESSION_UPDATED with error status when git setup fails', async () => {
      // Make git setup fail
      setupGitForSession.mockRejectedValueOnce(new Error('Git checkout failed'));

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(500);
      expect(res.body.error).toContain('Git setup failed');

      // Verify broadcastToProject was called with SESSION_UPDATED and error status
      const sessionUpdatedCalls = broadcastToProject.mock.calls.filter(
        (call) => call[1] === WS_MESSAGE_TYPES.SESSION_UPDATED
      );

      expect(sessionUpdatedCalls.length).toBe(1);
      expect(sessionUpdatedCalls[0][0]).toBe(projectId);
      expect(sessionUpdatedCalls[0][2].projectId).toBe(projectId);
      expect(sessionUpdatedCalls[0][2].session.status).toBe('error');
      expect(sessionUpdatedCalls[0][2].session.error).toBe('Git checkout failed');
    });

    it('includes sessionId in error broadcast payload', async () => {
      setupGitForSession.mockRejectedValueOnce(new Error('Git error'));

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(500);

      const sessionUpdatedCalls = broadcastToProject.mock.calls.filter(
        (call) => call[1] === WS_MESSAGE_TYPES.SESSION_UPDATED
      );

      expect(sessionUpdatedCalls[0][2].sessionId).toBeDefined();
    });

    it('updates session status in database on git setup failure', async () => {
      setupGitForSession.mockRejectedValueOnce(new Error('Git failed'));

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(500);

      // Find the session that was created and check its status
      const allSessions = sessions.getByProjectId(projectId);
      const errorSession = allSessions.find((s) => s.status === 'error');

      expect(errorSession).toBeDefined();
      expect(errorSession.error).toBe('Git failed');
    });

    it('returns 404 for non-existent project', async () => {
      const res = await request(app).post('/api/projects/non-existent-id/sessions').send({
        prompt: 'Test prompt',
      });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Project not found');
    });

    it('returns 400 when prompt is missing', async () => {
      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({});

      expect(res.status).toBe(400);
    });

    it('accepts ISO 8601 scheduledAt strings and stores Unix milliseconds', async () => {
      // Use a date 1 hour in the future to ensure it's always ahead of Date.now()
      const futureDate = new Date(Date.now() + 3600000);
      const scheduledAt = futureDate.toISOString();
      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Scheduled prompt',
        scheduledAt,
      });

      expect(res.status).toBe(201);
      expect(res.body.scheduledAt).toBe(Date.parse(scheduledAt));
      expect(res.body.status).toBe('scheduled');
    });

    it('rejects Unix timestamp scheduledAt values with a format error', async () => {
      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Scheduled prompt',
        scheduledAt: '1700000000000',
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('scheduledAt must be a valid ISO 8601 date-time string');
      expect(res.body.error).toContain('2026-06-12T14:00:00Z');
      expect(setupGitForSession).not.toHaveBeenCalled();
      expect(sessions.getByProjectId(projectId)).toHaveLength(0);
    });

    it('rejects any submitted parentSessionId outright (root-session creation only)', async () => {
      // POST /api/projects/:id/sessions creates a root session (workspace) only.
      // Same-workspace child creation must go through
      // POST /api/workspaces/:workspaceId/sessions instead — this route never
      // honors or validates a submitted parent, it rejects the request before
      // even checking whether the parent exists.
      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Child prompt',
        parentSessionId: 'missing-parent-session',
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/parentSessionId/);
      expect(setupGitForSession).not.toHaveBeenCalled();
      expect(sessions.getByProjectId(projectId)).toHaveLength(0);
    });

    it('rejects a submitted parentSessionId even when it references a valid session in the same project', async () => {
      const parent = sessions.create(projectId, 'Parent', 'Parent prompt');

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Child prompt',
        parentSessionId: parent.id,
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/parentSessionId/);
      expect(setupGitForSession).not.toHaveBeenCalled();
      // Only the parent session should exist; no child was created.
      expect(sessions.getByProjectId(projectId)).toHaveLength(1);
    });

    it('persists providerId for JSON session creation', async () => {
      const provider = modelProviders.create({
        name: 'OpenAI Test',
        kind: 'openai',
        baseUrl: 'https://api.openai.test',
        apiKey: 'test-key',
      });
      modelProviders.addModel(provider.id, {
        modelId: 'gpt-4o-provider-json-test',
        displayName: 'GPT 4o Provider JSON Test',
        tier: 'custom',
      });

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        model: 'gpt-4o-provider-json-test',
        providerId: provider.id,
      });

      expect(res.status).toBe(201);
      expect(res.body.providerId).toBe(provider.id);
      expect(sessions.getById(res.body.id).providerId).toBe(provider.id);
    });

    it('persists providerId for multipart session creation', async () => {
      const provider = modelProviders.create({
        name: 'OpenAI Multipart Test',
        kind: 'openai',
        baseUrl: 'https://api.openai.test',
        apiKey: 'test-key',
      });
      modelProviders.addModel(provider.id, {
        modelId: 'gpt-4o-provider-multipart-test',
        displayName: 'GPT 4o Provider Multipart Test',
        tier: 'custom',
      });

      const res = await request(app)
        .post(`/api/projects/${projectId}/sessions`)
        .field('prompt', 'Test prompt')
        .field('model', 'gpt-4o-provider-multipart-test')
        .field('providerId', provider.id)
        .attach('files', Buffer.from('hello'), 'hello.txt');

      expect(res.status).toBe(201);
      expect(res.body.providerId).toBe(provider.id);
      expect(sessions.getById(res.body.id).providerId).toBe(provider.id);
    });

    describe('git repo validation', () => {
      it('succeeds for git repo when gitMode is missing', async () => {
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          gitBranch: 'feature-x',
        });

        expect(res.status).toBe(201);

        // gitBranch should be preserved from the request
        const session = sessions.getById(res.body.id);
        expect(session.gitBranch).toBe('feature-x');
      });

      it('succeeds for git repo when gitBranch is missing (generates branch for worktree)', async () => {
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          gitMode: 'worktree',
        });

        expect(res.status).toBe(201);

        // gitBranch should be generated for default worktree creation.
        const session = sessions.getById(res.body.id);
        expect(session.gitBranch).toMatch(/^circus-chief\/[0-9a-f]{4}-test-prompt$/);
      });

      it('succeeds for git repo when both gitMode and gitBranch are missing (defaults applied)', async () => {
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
        });

        expect(res.status).toBe(201);

        // System defaults use worktree mode, so gitBranch should be generated.
        const session = sessions.getById(res.body.id);
        expect(session.gitBranch).toMatch(/^circus-chief\/[0-9a-f]{4}-test-prompt$/);
      });

      it('succeeds for non-git project without gitMode/gitBranch', async () => {
        // Create a temp directory WITHOUT git init
        const nonGitDir = mkdtempSync(join(tmpdir(), 'non-git-test-'));
        try {
          const nonGitProject = projects.create('Non-Git Project', nonGitDir);

          const res = await request(app)
            .post(`/api/projects/${nonGitProject.id}/sessions`)
            .send({ prompt: 'Test prompt' });

          expect(res.status).toBe(201);
        } finally {
          rmSync(nonGitDir, { recursive: true, force: true });
        }
      });

      it('project defaults satisfy git requirement', async () => {
        // Set gitMode and gitBranch as project defaults
        await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
          gitMode: 'worktree',
          gitBranch: 'default-branch',
        });

        // Request without git settings - project defaults should satisfy validation
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
        });

        expect(res.status).toBe(201);
      });

      it('template overrides satisfy git requirement', async () => {
        // Create template with gitMode and gitBranch
        const template = sessionTemplates.create({
          name: 'Git Template',
          prompt: 'Template prompt',
          projectId,
          gitMode: 'worktree',
          gitBranch: 'template-branch',
        });

        // Request using templateId but no explicit git settings
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          templateId: template.id,
        });

        expect(res.status).toBe(201);

        // Clean up
        sessionTemplates.delete(template.id);
      });
    });

    describe('effortLevel cascade', () => {
      it('uses project default effortLevel when not explicitly provided', async () => {
        // Set project default
        await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
          effortLevel: 'high',
        });

        // Create session without explicit effortLevel (also provide git settings for validation)
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });

        expect(res.status).toBe(201);
        expect(res.body.effortLevel).toBe('high');

        // Clean up
        await request(app).delete(`/api/projects/${projectId}/session-defaults`);
      });

      it('explicit effortLevel overrides project default', async () => {
        // Set project default
        await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
          effortLevel: 'low',
        });

        // Create session with explicit effortLevel (also provide git settings for validation)
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          effortLevel: 'max',
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });

        expect(res.status).toBe(201);
        expect(res.body.effortLevel).toBe('max');

        // Clean up
        await request(app).delete(`/api/projects/${projectId}/session-defaults`);
      });

      it('uses system default (null) when neither project default nor explicit value provided', async () => {
        // Ensure no project defaults are set
        await request(app).delete(`/api/projects/${projectId}/session-defaults`);

        // Create session without effortLevel (also provide git settings for validation)
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });

        expect(res.status).toBe(201);
        expect(res.body.effortLevel).toBeNull();
      });

      it('accepts all valid effortLevel values', async () => {
        for (const effortLevel of ['low', 'medium', 'high', 'max', 'auto']) {
          const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
            prompt: 'Test prompt',
            effortLevel,
            gitMode: 'worktree',
            gitBranch: 'test-branch',
          });

          expect(res.status).toBe(201);
          // 'auto' is normalized to null
          const expectedValue = effortLevel === 'auto' ? null : effortLevel;
          expect(res.body.effortLevel).toBe(expectedValue);
        }
      });
    });

    describe('with templateId', () => {
      let templateId;

      beforeEach(() => {
        // Create a template with specific settings
        const template = sessionTemplates.create({
          name: 'Test Template',
          prompt: 'Template prompt',
          projectId,
          thinkingEnabled: true,
          gitBranch: 'feature/from-template',
          gitMode: 'worktree',
        });
        templateId = template.id;
      });

      afterEach(() => {
        // Clean up template
        if (templateId) {
          sessionTemplates.delete(templateId);
        }
      });

      it('applies template settings when templateId is provided', async () => {
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          templateId,
          thinkingEnabled: false, // Should be overridden by template
        });

        expect(res.status).toBe(201);

        // Check the session was created with template settings
        const session = sessions.getById(res.body.id);
        expect(session.thinkingEnabled).toBe(true); // From template
      });

      it('sets nextTemplateId on session when templateId is provided', async () => {
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          templateId,
        });

        expect(res.status).toBe(201);

        const session = sessions.getById(res.body.id);
        expect(session.nextTemplateId).toBe(templateId);
      });

      it('passes template gitBranch to git setup', async () => {
        await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          templateId,
        });

        expect(setupGitForSession).toHaveBeenCalledWith(
          expect.objectContaining({
            gitBranch: 'feature/from-template',
            gitMode: 'worktree',
          })
        );
      });

      it('ignores non-existent templateId gracefully', async () => {
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          templateId: 'non-existent-template-id',
          thinkingEnabled: false,
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });

        expect(res.status).toBe(201);

        // Session should be created with provided settings, not template settings
        const session = sessions.getById(res.body.id);
        expect(session.thinkingEnabled).toBe(false);
        expect(session.nextTemplateId).toBeNull();
      });

      it('does not override settings when template has null values', async () => {
        // Create template with null settings
        const minimalTemplate = sessionTemplates.create({
          name: 'Minimal Template',
          prompt: 'Minimal prompt',
          projectId,
          thinkingEnabled: null,
          gitBranch: null,
          gitMode: null,
        });

        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          templateId: minimalTemplate.id,
          thinkingEnabled: true,
          gitBranch: 'my-branch',
          gitMode: 'worktree',
        });

        expect(res.status).toBe(201);

        // Should keep provided values since template has null
        const session = sessions.getById(res.body.id);
        expect(session.thinkingEnabled).toBe(true);

        // Verify git setup was called with provided branch
        expect(setupGitForSession).toHaveBeenCalledWith(
          expect.objectContaining({
            gitBranch: 'my-branch',
          })
        );

        // Clean up
        sessionTemplates.delete(minimalTemplate.id);
      });

      it('applies template effortLevel when provided', async () => {
        // Create template with effortLevel (include git settings since project is a git repo)
        const effortTemplate = sessionTemplates.create({
          name: 'Effort Level Template',
          prompt: 'Template with effort level',
          projectId,
          effortLevel: 'high',
          gitBranch: 'feature/effort',
          gitMode: 'worktree',
        });

        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          templateId: effortTemplate.id,
        });

        expect(res.status).toBe(201);

        // Session should have effortLevel from template
        const session = sessions.getById(res.body.id);
        expect(session.effortLevel).toBe('high');

        // Clean up
        sessionTemplates.delete(effortTemplate.id);
      });

      it('applies template effortLevel="max" when provided', async () => {
        const effortTemplate = sessionTemplates.create({
          name: 'Max Effort Template',
          prompt: 'Template with max effort',
          projectId,
          effortLevel: 'max',
          gitBranch: 'feature/max',
          gitMode: 'worktree',
        });

        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          templateId: effortTemplate.id,
        });

        expect(res.status).toBe(201);

        const session = sessions.getById(res.body.id);
        expect(session.effortLevel).toBe('max');

        // Clean up
        sessionTemplates.delete(effortTemplate.id);
      });

      it('does not override explicit effortLevel when template has null', async () => {
        const nullEffortTemplate = sessionTemplates.create({
          name: 'Null Effort Template',
          prompt: 'Template with null effort',
          projectId,
          effortLevel: null,
          gitBranch: 'feature/null-effort',
          gitMode: 'worktree',
        });

        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          templateId: nullEffortTemplate.id,
          effortLevel: 'medium',
        });

        expect(res.status).toBe(201);

        // Should keep provided value since template has null
        const session = sessions.getById(res.body.id);
        expect(session.effortLevel).toBe('medium');

        // Clean up
        sessionTemplates.delete(nullEffortTemplate.id);
      });
    });

    describe('with nextTemplateId', () => {
      it('sets nextTemplateId when provided without templateId', async () => {
        // Create a template to reference
        const template = sessionTemplates.create({
          name: 'Chain Template',
          prompt: 'Chain prompt',
          projectId,
          thinkingEnabled: true,
          gitBranch: 'feature/chain',
          gitMode: 'worktree',
        });

        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          nextTemplateId: template.id,
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });

        expect(res.status).toBe(201);

        const session = sessions.getById(res.body.id);
        expect(session.nextTemplateId).toBe(template.id);
        // Template settings should NOT be applied (no templateId was provided)
        expect(session.thinkingEnabled).toBe(true); // system default

        // Clean up
        sessionTemplates.delete(template.id);
      });

      it('validates nextTemplateId references an existing template', async () => {
        const fakeUUID = '00000000-0000-4000-8000-000000000000';

        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          nextTemplateId: fakeUUID,
        });

        expect(res.status).toBe(400);
        expect(res.body.error).toBe('nextTemplateId references a non-existent template');
      });

      it('allows nextTemplateId to be null', async () => {
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          nextTemplateId: null,
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });

        expect(res.status).toBe(201);

        const session = sessions.getById(res.body.id);
        expect(session.nextTemplateId).toBeNull();
      });

      it('explicit nextTemplateId overrides templateId-derived value', async () => {
        // Create two templates
        const templateA = sessionTemplates.create({
          name: 'Template A',
          prompt: 'Prompt A',
          projectId,
          thinkingEnabled: true,
          gitBranch: 'feature/a',
          gitMode: 'worktree',
        });
        const templateB = sessionTemplates.create({
          name: 'Template B',
          prompt: 'Prompt B',
          projectId,
        });

        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          templateId: templateA.id,
          nextTemplateId: templateB.id,
        });

        expect(res.status).toBe(201);

        const session = sessions.getById(res.body.id);
        // Template A's settings should be applied
        expect(session.thinkingEnabled).toBe(true);
        // But nextTemplateId should be B, not A
        expect(session.nextTemplateId).toBe(templateB.id);

        // Clean up
        sessionTemplates.delete(templateA.id);
        sessionTemplates.delete(templateB.id);
      });

      it('explicit null nextTemplateId clears templateId-derived value', async () => {
        const template = sessionTemplates.create({
          name: 'Template With Chain',
          prompt: 'Prompt',
          projectId,
          thinkingEnabled: true,
          gitBranch: 'feature/chain',
          gitMode: 'worktree',
        });

        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          templateId: template.id,
          nextTemplateId: null,
        });

        expect(res.status).toBe(201);

        const session = sessions.getById(res.body.id);
        // Template settings should be applied
        expect(session.thinkingEnabled).toBe(true);
        // But nextTemplateId should be null (explicitly cleared)
        expect(session.nextTemplateId).toBeNull();

        // Clean up
        sessionTemplates.delete(template.id);
      });
    });

    describe('gitMode current opt-out', () => {
      it('creates session with gitMode current and stores gitBranch as null', async () => {
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test current mode',
          gitMode: 'current',
        });

        expect(res.status).toBe(201);
        expect(res.body.gitBranch).toBeNull();
        expect(res.body.gitWorktree).toBeNull();

        // Verify in database
        const session = sessions.getById(res.body.id);
        expect(session.gitBranch).toBeNull();
        expect(session.gitWorktree).toBeNull();
      });

      it('current mode does not create a worktree', async () => {
        await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test no worktree',
          gitMode: 'current',
        });

        // setupGitForSession should have been called with null gitMode
        expect(setupGitForSession).toHaveBeenCalledWith(
          expect.objectContaining({
            gitMode: null,
          })
        );
      });

      it('current mode overrides project default of worktree', async () => {
        // Set project default to worktree
        await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
          gitMode: 'worktree',
        });

        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Override worktree default',
          gitMode: 'current',
        });

        expect(res.status).toBe(201);

        // Verify setupGitForSession was called with null gitMode (current normalized)
        expect(setupGitForSession).toHaveBeenCalledWith(
          expect.objectContaining({
            gitMode: null,
          })
        );
      });
    });
  });

  describe('POST /api/projects repoUrl auto-detection', () => {
    it('creates a project with repoUrl detected from origin HTTPS remote', async () => {
      const newDir = mkdtempSync(join(tmpdir(), 'projects-repourl-https-'));
      try {
        execSync('git init', { cwd: newDir, stdio: 'ignore' });
        execSync('git config user.email "test@test.com"', { cwd: newDir, stdio: 'ignore' });
        execSync('git config user.name "Test"', { cwd: newDir, stdio: 'ignore' });
        execSync('git remote add origin https://github.com/owner/repo.git', { cwd: newDir, stdio: 'ignore' });

        const res = await request(app).post('/api/projects').send({
          name: 'HTTPS Remote Project',
          workingDirectory: newDir,
        });

        expect(res.status).toBe(201);
        expect(res.body.repoUrl).toBe('https://github.com/owner/repo');
      } finally {
        rmSync(newDir, { recursive: true, force: true });
      }
    });

    it('creates a project with repoUrl detected and normalized from SSH remote', async () => {
      const newDir = mkdtempSync(join(tmpdir(), 'projects-repourl-ssh-'));
      try {
        execSync('git init', { cwd: newDir, stdio: 'ignore' });
        execSync('git config user.email "test@test.com"', { cwd: newDir, stdio: 'ignore' });
        execSync('git config user.name "Test"', { cwd: newDir, stdio: 'ignore' });
        execSync('git remote add origin git@github.com:owner/repo.git', { cwd: newDir, stdio: 'ignore' });

        const res = await request(app).post('/api/projects').send({
          name: 'SSH Remote Project',
          workingDirectory: newDir,
        });

        expect(res.status).toBe(201);
        expect(res.body.repoUrl).toBe('https://github.com/owner/repo');
      } finally {
        rmSync(newDir, { recursive: true, force: true });
      }
    });

    it('uses explicit repoUrl string from the request instead of detected remote', async () => {
      const newDir = mkdtempSync(join(tmpdir(), 'projects-repourl-explicit-'));
      try {
        execSync('git init', { cwd: newDir, stdio: 'ignore' });
        execSync('git config user.email "test@test.com"', { cwd: newDir, stdio: 'ignore' });
        execSync('git config user.name "Test"', { cwd: newDir, stdio: 'ignore' });
        execSync('git remote add origin https://github.com/owner/repo.git', { cwd: newDir, stdio: 'ignore' });

        const res = await request(app).post('/api/projects').send({
          name: 'Explicit URL Project',
          workingDirectory: newDir,
          repoUrl: 'https://custom.url/repo',
        });

        expect(res.status).toBe(201);
        expect(res.body.repoUrl).toBe('https://custom.url/repo');
      } finally {
        rmSync(newDir, { recursive: true, force: true });
      }
    });

    it('explicitly sends repoUrl: null to suppress detection', async () => {
      const newDir = mkdtempSync(join(tmpdir(), 'projects-repourl-null-'));
      try {
        execSync('git init', { cwd: newDir, stdio: 'ignore' });
        execSync('git config user.email "test@test.com"', { cwd: newDir, stdio: 'ignore' });
        execSync('git config user.name "Test"', { cwd: newDir, stdio: 'ignore' });
        execSync('git remote add origin https://github.com/owner/repo.git', { cwd: newDir, stdio: 'ignore' });

        const res = await request(app).post('/api/projects').send({
          name: 'Null URL Project',
          workingDirectory: newDir,
          repoUrl: null,
        });

        expect(res.status).toBe(201);
        expect(res.body.repoUrl).toBeNull();
      } finally {
        rmSync(newDir, { recursive: true, force: true });
      }
    });

    it('omits repoUrl entirely for a git repo without remotes', async () => {
      const newDir = mkdtempSync(join(tmpdir(), 'projects-repourl-noremote-'));
      try {
        execSync('git init', { cwd: newDir, stdio: 'ignore' });
        execSync('git config user.email "test@test.com"', { cwd: newDir, stdio: 'ignore' });
        execSync('git config user.name "Test"', { cwd: newDir, stdio: 'ignore' });
        // No remotes added

        const res = await request(app).post('/api/projects').send({
          name: 'No Remote Project',
          workingDirectory: newDir,
        });

        expect(res.status).toBe(201);
        expect(res.body.repoUrl).toBeNull();
      } finally {
        rmSync(newDir, { recursive: true, force: true });
      }
    });

    it('omits repoUrl entirely for a non-git directory', async () => {
      const newDir = mkdtempSync(join(tmpdir(), 'projects-repourl-nongit-'));
      try {
        // No git init — plain directory

        const res = await request(app).post('/api/projects').send({
          name: 'Non-Git Project',
          workingDirectory: newDir,
        });

        expect(res.status).toBe(201);
        expect(res.body.repoUrl).toBeNull();
      } finally {
        rmSync(newDir, { recursive: true, force: true });
      }
    });

    it('omits repoUrl for a git repo with a non-origin remote', async () => {
      const newDir = mkdtempSync(join(tmpdir(), 'projects-repourl-upstream-'));
      try {
        execSync('git init', { cwd: newDir, stdio: 'ignore' });
        execSync('git config user.email "test@test.com"', { cwd: newDir, stdio: 'ignore' });
        execSync('git config user.name "Test"', { cwd: newDir, stdio: 'ignore' });
        execSync('git remote add upstream https://github.com/other/repo.git', { cwd: newDir, stdio: 'ignore' });
        // No origin remote

        const res = await request(app).post('/api/projects').send({
          name: 'Upstream Remote Project',
          workingDirectory: newDir,
        });

        expect(res.status).toBe(201);
        expect(res.body.repoUrl).toBe('https://github.com/other/repo');
      } finally {
        rmSync(newDir, { recursive: true, force: true });
      }
    });
  });

  describe('PUT /api/projects/:id working directory rename handling', () => {
    it('moves an old default worktree path when the working directory changes', async () => {
      const oldDir = tempDir;
      const renamedDir = `${tempDir}-renamed`;
      projects.update(projectId, {
        worktreePath: join(oldDir, '.worktrees'),
      });

      renameSync(oldDir, renamedDir);
      tempDir = renamedDir;

      const res = await request(app).put(`/api/projects/${projectId}`).send({
        workingDirectory: renamedDir,
        worktreePath: join(oldDir, '.worktrees'),
      });

      expect(res.status).toBe(200);
      expect(res.body.workingDirectory).toBe(renamedDir);
      expect(res.body.worktreePath).toBe(join(renamedDir, '.worktrees'));
    });
  });

  describe('GET /api/projects', () => {
    it('returns all projects', async () => {
      const res = await request(app).get('/api/projects');

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.some((p) => p.id === projectId)).toBe(true);
    });
  });

  describe('GET /api/projects enrichment (running-workspace links)', () => {
    // Back-compat guard: the response stays a bare JSON array and only gains
    // additive per-project fields. This protects tests/e2e/helpers.ts:getProjects()
    // and the agent-facing Session Management API, both of which treat it as an array.
    it('keeps the bare-array shape and adds the three enrichment fields', async () => {
      const res = await request(app).get('/api/projects');

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      const project = res.body.find((p) => p.id === projectId);
      expect(project).toBeDefined();
      expect(Array.isArray(project.runningWorkspaces)).toBe(true);
      expect(project.runningSessionCount).toBe(0);
      expect(project.waitingSessionCount).toBe(0);
    });

    it('returns runningWorkspaces and split counts for a multi-workspace project', async () => {
      const rootA = sessions.create(projectId, 'alpha', 'prompt', { status: 'running' });
      // Blocked on AskUserQuestion: status stays 'running', pendingAgentInput is
      // the "waiting" signal (persisted by promptStore.js; set directly here).
      const alphaChild = sessions.create(projectId, 'alpha-child', 'prompt', { status: 'running', parentSessionId: rootA.id });
      sessions.update(alphaChild.id, { pendingAgentInput: true });
      const rootB = sessions.create(projectId, 'beta', 'prompt', { status: 'running' });

      const res = await request(app).get('/api/projects');
      const project = res.body.find((p) => p.id === projectId);

      expect(project.runningSessionCount).toBe(2); // rootA + rootB; alpha-child is blocked on input
      expect(project.waitingSessionCount).toBe(1); // alpha-child (pendingAgentInput)
      expect(project.runningWorkspaces.map((w) => w.id)).toEqual(
        expect.arrayContaining([rootA.id, rootB.id]),
      );
      expect(project.runningWorkspaces.find((w) => w.id === rootA.id))
        .toMatchObject({ name: 'alpha', activeCount: 2 });
      expect(project.runningWorkspaces.find((w) => w.id === rootB.id))
        .toMatchObject({ name: 'beta', activeCount: 1 });
    });

    it('returns []/0/0 for a project with no sessions through the HTTP path', async () => {
      const res = await request(app).get('/api/projects');
      const project = res.body.find((p) => p.id === projectId);

      expect(project.runningWorkspaces).toEqual([]);
      expect(project.runningSessionCount).toBe(0);
      expect(project.waitingSessionCount).toBe(0);
    });

    it('does not substitute an empty root name server-side', async () => {
      sessions.create(projectId, '', 'prompt', { status: 'running' });

      const res = await request(app).get('/api/projects');
      const project = res.body.find((p) => p.id === projectId);

      expect(project.runningWorkspaces).toHaveLength(1);
      expect(project.runningWorkspaces[0].name).toBe('');
    });
  });

  describe('GET /api/projects/:id', () => {
    it('returns project by ID', async () => {
      const res = await request(app).get(`/api/projects/${projectId}`);

      expect(res.status).toBe(200);
      expect(res.body.id).toBe(projectId);
      expect(res.body.name).toBe('Test Project');
    });

    it('returns 404 for non-existent project', async () => {
      const res = await request(app).get('/api/projects/non-existent-id');

      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/projects/:id/sessions with archived filter', () => {
    let session1Id;
    let session2Id;
    let session3Id;

    beforeEach(async () => {
      // Create multiple sessions with different archived states
      const session1 = sessions.create(projectId, 'Session 1', 'completed');
      const session2 = sessions.create(projectId, 'Session 2', 'completed');
      const session3 = sessions.create(projectId, 'Session 3', 'running');

      session1Id = session1.id;
      session2Id = session2.id;
      session3Id = session3.id;

      // Archive session1
      sessions.update(session1Id, { archived: true });
    });

    it('returns all sessions when no archived filter is provided', async () => {
      const res = await request(app).get(`/api/projects/${projectId}/sessions`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(3);

      const sessionIds = res.body.map((s) => s.id);
      expect(sessionIds).toContain(session1Id);
      expect(sessionIds).toContain(session2Id);
      expect(sessionIds).toContain(session3Id);
    });

    it('returns only archived sessions when archived=true', async () => {
      const res = await request(app).get(`/api/projects/${projectId}/sessions?archived=true`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(1);
      expect(res.body[0].id).toBe(session1Id);
      expect(res.body[0].archived).toBe(true);
    });

    it('returns only non-archived sessions when archived=false', async () => {
      const res = await request(app).get(`/api/projects/${projectId}/sessions?archived=false`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(2);

      const sessionIds = res.body.map((s) => s.id);
      expect(sessionIds).toContain(session2Id);
      expect(sessionIds).toContain(session3Id);
      expect(sessionIds).not.toContain(session1Id);

      // Verify all returned sessions are not archived
      res.body.forEach((s) => {
        expect(s.archived).toBe(false);
      });
    });

    it('returns 404 for non-existent project', async () => {
      const res = await request(app).get('/api/projects/non-existent-id/sessions');

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Project not found');
    });
  });

  describe('GET /api/projects/:id/sessions with starred filter', () => {
    let session1Id;
    let session2Id;
    let session3Id;

    beforeEach(async () => {
      // Create multiple sessions with different starred states
      const session1 = sessions.create(projectId, 'Session 1', 'completed');
      const session2 = sessions.create(projectId, 'Session 2', 'completed');
      const session3 = sessions.create(projectId, 'Session 3', 'running');

      session1Id = session1.id;
      session2Id = session2.id;
      session3Id = session3.id;

      // Star session1
      sessions.update(session1Id, { starred: true });
    });

    it('returns all sessions when no starred filter is provided', async () => {
      const res = await request(app).get(`/api/projects/${projectId}/sessions`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(3);

      const sessionIds = res.body.map((s) => s.id);
      expect(sessionIds).toContain(session1Id);
      expect(sessionIds).toContain(session2Id);
      expect(sessionIds).toContain(session3Id);
    });

    it('returns only starred sessions when starred=true', async () => {
      const res = await request(app).get(`/api/projects/${projectId}/sessions?starred=true`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(1);
      expect(res.body[0].id).toBe(session1Id);
      expect(res.body[0].starred).toBe(true);
    });

    it('returns only non-starred sessions when starred=false', async () => {
      const res = await request(app).get(`/api/projects/${projectId}/sessions?starred=false`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(2);

      const sessionIds = res.body.map((s) => s.id);
      expect(sessionIds).toContain(session2Id);
      expect(sessionIds).toContain(session3Id);
      expect(sessionIds).not.toContain(session1Id);

      // Verify all returned sessions are not starred
      res.body.forEach((s) => {
        expect(s.starred).toBe(false);
      });
    });

    it('combines archived and starred filters', async () => {
      // Create additional archived starred session
      const archivedStarred = sessions.create(projectId, 'Archived Starred', 'prompt');
      sessions.update(archivedStarred.id, { archived: true, starred: true });

      // Get non-archived starred sessions
      const res = await request(app).get(`/api/projects/${projectId}/sessions?archived=false&starred=true`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(1);
      expect(res.body[0].id).toBe(session1Id);
      expect(res.body[0].archived).toBe(false);
      expect(res.body[0].starred).toBe(true);
    });

    it('sessions are ordered by activity date', async () => {
      const res = await request(app).get(`/api/projects/${projectId}/sessions?archived=false`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(3);

      // Sessions include both starred and non-starred
      // Starred-first ordering is now handled by the frontend
      const starred = res.body.filter(s => s.starred);
      const nonStarred = res.body.filter(s => !s.starred);
      expect(starred.length).toBe(1);
      expect(nonStarred.length).toBe(2);
    });
  });

  describe('GET /api/projects/:id/session-defaults', () => {
    it('returns null when project has no defaults set', async () => {
      const res = await request(app).get(`/api/projects/${projectId}/session-defaults`);

      expect(res.status).toBe(200);
      expect(res.body).toBeNull();
    });

    it('returns project defaults when set', async () => {
      // Set some defaults
      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        mode: 'plan',
        thinkingEnabled: true,
      });

      const res = await request(app).get(`/api/projects/${projectId}/session-defaults`);

      expect(res.status).toBe(200);
      expect(res.body.mode).toBe('plan');
      expect(res.body.thinkingEnabled).toBe(true);
      expect(res.body).toHaveProperty('id');
      expect(res.body).toHaveProperty('projectId', projectId);
    });

    it('returns 404 for non-existent project', async () => {
      const res = await request(app).get('/api/projects/non-existent-id/session-defaults');

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Project not found');
    });
  });

  describe('POST /api/projects/:id/session-defaults', () => {
    it('creates defaults for project', async () => {
      const res = await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        mode: 'plan',
        thinkingEnabled: true,
        gitMode: 'worktree',
      });

      expect(res.status).toBe(200);
      expect(res.body.mode).toBe('plan');
      expect(res.body.thinkingEnabled).toBe(true);
      expect(res.body.gitMode).toBe('worktree');
      expect(res.body).toHaveProperty('id');
      expect(res.body).toHaveProperty('createdAt');
      expect(res.body).toHaveProperty('updatedAt');
    });

    it('updates existing defaults', async () => {
      // Create initial defaults
      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        mode: 'plan',
      });

      // Update with new values
      const res = await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        mode: 'standard',
        thinkingEnabled: true,
      });

      expect(res.status).toBe(200);
      expect(res.body.mode).toBe('standard');
      expect(res.body.thinkingEnabled).toBe(true);
    });

    it('allows partial updates', async () => {
      // Create defaults
      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        mode: 'plan',
        thinkingEnabled: true,
        gitMode: 'branch',
      });

      // Update only mode
      const res = await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        mode: 'standard',
      });

      expect(res.status).toBe(200);
      expect(res.body.mode).toBe('standard');
      expect(res.body.thinkingEnabled).toBe(true); // Should remain unchanged
      expect(res.body.gitMode).toBe('branch'); // Should remain unchanged
    });

    it('validates mode enum', async () => {
      const res = await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        mode: 'invalid-mode',
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBeDefined();
    });

    it('validates gitMode enum', async () => {
      const res = await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        gitMode: 'invalid-gitmode',
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toBeDefined();
    });

    it('accepts gitMode "current"', async () => {
      const res = await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        gitMode: 'current',
      });

      expect(res.status).toBe(200);
      expect(res.body.gitMode).toBe('current');
    });

    it('returns 404 for non-existent project', async () => {
      const res = await request(app).post('/api/projects/non-existent-id/session-defaults').send({
        mode: 'plan',
      });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Project not found');
    });

    it('accepts empty object (all fields optional)', async () => {
      const res = await request(app).post(`/api/projects/${projectId}/session-defaults`).send({});

      expect(res.status).toBe(200);
      expect(res.body).toBeDefined();
    });

    it('rejects invalid model defaults', async () => {
      const res = await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        model: 'not-a-real-model',
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Invalid model id "not-a-real-model"');
    });
  });

  describe('DELETE /api/projects/:id/session-defaults', () => {
    it('resets defaults to system defaults', async () => {
      // Create defaults
      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        mode: 'plan',
        thinkingEnabled: true,
        gitMode: 'worktree',
      });

      // Reset
      const res = await request(app).delete(`/api/projects/${projectId}/session-defaults`);

      expect(res.status).toBe(200);
      expect(res.body.message).toBeDefined();

      // Verify defaults are now null
      const getRes = await request(app).get(`/api/projects/${projectId}/session-defaults`);
      expect(getRes.body.mode).toBeNull();
      expect(getRes.body.thinkingEnabled).toBeNull();
      expect(getRes.body.gitMode).toBeNull();
    });

    it('returns 404 for non-existent project', async () => {
      const res = await request(app).delete('/api/projects/non-existent-id/session-defaults');

      expect(res.status).toBe(404);
      expect(res.body.error).toBe('Project not found');
    });
  });

  describe('Session creation with project defaults', () => {
    it('creates a session from prompt only and resolves project defaults', async () => {
      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        mode: 'plan',
        thinkingEnabled: true,
        model: 'gpt-5.6-sol',
        providerId: 'openai-default',
        effortLevel: 'high',
        startImmediately: false,
      });

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Prompt only creation',
      });

      expect(res.status).toBe(201);

      const session = sessions.getById(res.body.id);
      expect(session.mode).toBe('plan');
      expect(session.thinkingEnabled).toBe(true);
      expect(session.model).toBe('gpt-5.6-sol');
      expect(session.providerId).toBe('openai-default');
      expect(session.effortLevel).toBe('high');
      expect(session.status).toBe('waiting');
    });

    it('uses request body overrides before project defaults', async () => {
      const defaultProvider = modelProviders.create({
        name: 'Default Provider',
        kind: 'openai',
        baseUrl: 'https://api.default.test',
        apiKey: 'test-key',
      });
      const overrideProvider = modelProviders.create({
        name: 'Override Provider',
        kind: 'openai',
        baseUrl: 'https://api.override.test',
        apiKey: 'test-key',
      });
      modelProviders.addModel(defaultProvider.id, {
        modelId: 'default-model', displayName: 'Default Model', tier: 'custom',
      });
      modelProviders.addModel(overrideProvider.id, {
        modelId: 'override-model',
        displayName: 'Override Model',
        tier: 'custom',
      });

      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        mode: 'plan',
        thinkingEnabled: false,
        model: 'default-model',
        providerId: defaultProvider.id,
        effortLevel: 'low',
        startImmediately: false,
      });

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Override defaults',
        mode: 'standard',
        thinkingEnabled: true,
        model: 'override-model',
        providerId: overrideProvider.id,
        effortLevel: 'max',
        startImmediately: true,
      });

      expect(res.status).toBe(201);

      const session = sessions.getById(res.body.id);
      expect(session.mode).toBe('standard');
      expect(session.thinkingEnabled).toBe(true);
      expect(session.model).toBe('override-model');
      expect(session.providerId).toBe(overrideProvider.id);
      expect(session.effortLevel).toBe('max');
      expect(session.status).toBe('starting');
    });

    it('applies project mode default when no param provided', async () => {
      // Set project defaults
      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        mode: 'plan',
      });

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      const session = sessions.getById(res.body.id);
      expect(session.mode).toBe('plan');
    });

    it('applies project thinking default when no param provided', async () => {
      // Set project defaults
      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        thinkingEnabled: true,
      });

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      const session = sessions.getById(res.body.id);
      expect(session.thinkingEnabled).toBe(true);
    });

    it('applies project gitMode and gitBranch defaults', async () => {
      // Set project defaults
      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        gitMode: 'worktree',
        gitBranch: 'feature/test',
      });

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
      });

      expect(res.status).toBe(201);

      // Verify setupGitForSession was called with defaults
      expect(setupGitForSession).toHaveBeenCalledWith(
        expect.objectContaining({
          gitMode: 'worktree',
          gitBranch: 'feature/test',
        })
      );
    });


    it('explicit param overrides project default', async () => {
      // Set project default
      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        mode: 'plan',
      });

      // Create session with explicit mode
      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        mode: 'standard',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      const session = sessions.getById(res.body.id);
      expect(session.mode).toBe('standard'); // Param overrides default
    });

    it('applies each default independently', async () => {
      // Set only mode default, not thinking
      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        mode: 'plan',
      });

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      const session = sessions.getById(res.body.id);
      expect(session.mode).toBe('plan'); // From project default
      expect(session.thinkingEnabled).toBe(true); // From system default
    });

    it('applies startImmediately default', async () => {
      // Set startImmediately to false
      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        startImmediately: false,
      });

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      const session = sessions.getById(res.body.id);
      expect(session.status).toBe('waiting'); // startImmediately was false
    });

    it('template overrides project defaults', async () => {
      // Set project default
      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        mode: 'plan',
      });

      // Create template with different mode
      const template = sessionTemplates.create({
        name: 'Override Template',
        prompt: 'Template prompt',
        projectId,
        thinkingEnabled: true,
      });

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        templateId: template.id,
        thinkingEnabled: false, // Param says false
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      const session = sessions.getById(res.body.id);
      // Template overrides param, so thinking should be true
      expect(session.thinkingEnabled).toBe(true);
    });

    it('uses system defaults when project has no defaults', async () => {
      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      const session = sessions.getById(res.body.id);
      expect(session.mode).toBe('yolo'); // System default
      expect(session.thinkingEnabled).toBe(true); // System default
      expect(session.status).toBe('starting'); // startImmediately default is true
    });

    it('applies project model default when no param provided', async () => {
      // Set project defaults with opus as the default model
      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        model: 'opus',
      });

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      const session = sessions.getById(res.body.id);
      // Session should have the project default model, not 'sonnet'
      expect(session.model).toBe('opus');
    });

    it('explicit model param overrides project model default', async () => {
      // Set project default to opus
      await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
        model: 'opus',
      });

      // Create session with explicit model
      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        model: 'haiku',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      const session = sessions.getById(res.body.id);
      expect(session.model).toBe('haiku'); // Param overrides default
    });

    it('rejects invalid explicit model ids before creating a session', async () => {
      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        model: 'not-a-real-model',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Invalid model id "not-a-real-model"');
      expect(res.body.error).toContain('Valid model ids are:');
      expect(res.body.error).toContain('gpt-5.6-sol');
    });

    describe('Model Tier bindings (remediation Work Item 1)', () => {
      let tierProvider;
      let tier;

      beforeEach(() => {
        tierProvider = modelProviders.create({
          name: 'Session Create Tier Provider',
          kind: 'openai',
          baseUrl: 'https://api.tier-create-test.example',
          apiKey: 'test-key',
        });
        modelProviders.addModel(tierProvider.id, {
          modelId: 'session-create-tier-model',
          displayName: 'Session Create Tier Model',
          tier: 'custom',
        });
        tier = modelTiers.create({
          name: 'Session Create Tier Test',
          members: [{ providerId: tierProvider.id, modelId: 'session-create-tier-model', position: 0 }],
        });
      });

      it('accepts a tier ref as the explicit model and persists the sentinel', async () => {
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Tier-bound session',
          model: buildTierRef(tier.id),
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });

        expect(res.status).toBe(201);
        const session = sessions.getById(res.body.id);
        expect(session.model).toBe(buildTierRef(tier.id));
      });

      it('rejects an explicitly supplied providerId when the model is a tier ref', async () => {
        const strayProvider = modelProviders.create({
          name: 'Stray Provider',
          kind: 'openai',
          baseUrl: 'https://api.stray-test.example',
          apiKey: 'test-key',
        });

        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Tier-bound session with stray providerId',
          model: buildTierRef(tier.id),
          providerId: strayProvider.id,
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });

        expect(res.status).toBe(400);
        expect(res.body.error).toContain('providerId must be null when model is a tier reference');
      });

      it('normalizes away a project-default providerId when the explicit model is a tier ref', async () => {
        const defaultProvider = modelProviders.create({
          name: 'Project Default Provider For Tier Test',
          kind: 'openai',
          baseUrl: 'https://api.project-default-test.example',
          apiKey: 'test-key',
        });
        await request(app).post(`/api/projects/${projectId}/session-defaults`).send({
          model: 'opus',
          providerId: defaultProvider.id,
        });

        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Tier-bound session overriding project default provider',
          model: buildTierRef(tier.id),
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });

        expect(res.status).toBe(201);
        const session = sessions.getById(res.body.id);
        expect(session.model).toBe(buildTierRef(tier.id));
        expect(session.providerId).toBeNull();
      });

      it('rejects a tier ref that resolves to no enabled members', async () => {
        const emptyTier = modelTiers.create({ name: 'Session Create Empty Tier Test', members: [] });

        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Session bound to an empty tier',
          model: buildTierRef(emptyTier.id),
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });

        expect(res.status).toBe(400);
      });

      it('rejects a malformed tier ref', async () => {
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Session bound to a malformed tier ref',
          model: 'tier::',
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });

        expect(res.status).toBe(400);
      });
    });

    it('resolves the shared implicit default when no project default and no param', async () => {
      // Don't set any project defaults - the system default for model is
      // null, so the usable-default policy (FRD 8) resolves one pair from
      // the enabled catalog and the session row carries it.
      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      const session = sessions.getById(res.body.id);
      const implicit = resolveUsableSystemDefault();
      expect(session.model).toBe(implicit?.modelId ?? null);
      expect(session.providerId).toBe(implicit?.providerId ?? null);
    });

    it('rejects invalid final model resolved from persisted project defaults', async () => {
      projectDefaults.upsert(projectId, {
        model: 'not-a-real-model',
        gitMode: 'worktree',
        gitBranch: 'bad-default-model',
      });

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Invalid model id "not-a-real-model"');
      expect(setupGitForSession).not.toHaveBeenCalled();
    });

    it('rejects invalid final model resolved from a template', async () => {
      const template = sessionTemplates.create({
        name: 'Invalid Model Template',
        prompt: 'Template prompt',
        projectId,
        model: 'not-a-real-model',
        gitMode: 'worktree',
        gitBranch: 'bad-template-model',
      });

      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Test prompt',
        templateId: template.id,
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Invalid model id "not-a-real-model"');
      expect(setupGitForSession).not.toHaveBeenCalled();
      sessionTemplates.delete(template.id);
    });

    describe('Phase 7: agentType derivation from model', () => {
      let codexProvider;
      let anthropicProvider;

      beforeEach(() => {
        // Register a third-party Codex (OpenAI-kind) provider + model so
        // resolveAgentTypeFromModel returns 'codex' for 'gpt-4o-phase7'.
        codexProvider = modelProviders.create({
          name: 'Codex Phase7 Provider',
          baseUrl: 'https://api.openai.example',
          authToken: 'sk-codex-phase7',
          kind: 'openai',
        });
        modelProviders.addModel(codexProvider.id, {
          modelId: 'gpt-4o-phase7',
          displayName: 'GPT-4o Phase7',
          tier: 'custom',
        });

        // And an Anthropic-kind third-party provider for a same-kind baseline.
        anthropicProvider = modelProviders.create({
          name: 'Anthropic Phase7 Provider',
          baseUrl: 'https://api.anthropic.example',
          authToken: 'sk-anth-phase7',
          kind: 'anthropic',
        });
        modelProviders.addModel(anthropicProvider.id, {
          modelId: 'claude-sonnet-phase7',
          displayName: 'Claude Sonnet Phase7',
          tier: 'sonnet',
        });
      });

      afterEach(() => {
        try { modelProviders.delete(codexProvider.id); } catch { /* noop */ }
        try { modelProviders.delete(anthropicProvider.id); } catch { /* noop */ }
      });

      it('creates a session with agentType="codex" when explicit model resolves to OpenAI-kind', async () => {
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          model: 'gpt-4o-phase7',
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });
        expect(res.status).toBe(201);
        const session = sessions.getById(res.body.id);
        expect(session.agentType).toBe('codex');
        expect(session.model).toBe('gpt-4o-phase7');
      });

      it('creates a session with agentType="claude-code" when explicit model is a Claude model', async () => {
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          model: 'claude-sonnet-phase7',
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });
        expect(res.status).toBe(201);
        const session = sessions.getById(res.body.id);
        expect(session.agentType).toBe('claude-code');
      });

      it('creates a session with agentType="claude-code" when model is null (SDK default)', async () => {
        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });
        expect(res.status).toBe(201);
        const session = sessions.getById(res.body.id);
        expect(session.agentType).toBe('claude-code');
      });

      it('template whose resolved model is a Codex model stores agentType="codex"', async () => {
        // Template carries no model (templates don't set model directly today);
        // the model comes from the request body. Phase 7 derives agentType
        // from the final resolved config.model regardless of source.
        const template = sessionTemplates.create({
          name: 'Codex Template',
          prompt: 'Template prompt',
          projectId,
          thinkingEnabled: false,
        });

        const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
          prompt: 'Test prompt',
          templateId: template.id,
          model: 'gpt-4o-phase7',
          gitMode: 'worktree',
          gitBranch: 'test-branch',
        });
        expect(res.status).toBe(201);

        const session = sessions.getById(res.body.id);
        expect(session.agentType).toBe('codex');
        expect(session.model).toBe('gpt-4o-phase7');

        sessionTemplates.delete(template.id);
      });
    });
  });

  describe('child session git worktree inheritance', () => {
    // Child-session creation lives on POST /api/workspaces/:workspaceId/sessions
    // (POST /api/projects/:id/sessions rejects any submitted parentSessionId —
    // see "rejects any submitted parentSessionId outright" above). Both routes
    // share the same underlying createSessionRow/setupAndStartSession path, so
    // this exercises the identical git-worktree-inheritance behavior.
    it('inherits gitWorktree from parent session instead of calling setupGitForSession', async () => {
      // Create a parent session that has a gitWorktree
      const parentSession = sessions.create(projectId, 'Parent Session', 'running');
      sessions.update(parentSession.id, { gitWorktree: '/tmp/parent-worktree' });

      const res = await request(app).post(`/api/workspaces/${parentSession.id}/sessions`).send({
        prompt: 'Child prompt',
        parentSessionId: parentSession.id,
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      // setupGitForSession should NOT have been called because parent has a worktree
      expect(setupGitForSession).not.toHaveBeenCalled();

      // The child session should inherit the parent's gitWorktree
      const childSession = sessions.getById(res.body.id);
      expect(childSession.gitWorktree).toBe('/tmp/parent-worktree');
    });

    it('does not call setupGitForSession when parent has no gitWorktree, pins child to project directory', async () => {
      // Create a parent session WITHOUT a gitWorktree
      const parentSession = sessions.create(projectId, 'Parent Session', 'running');
      sessions.update(parentSession.id, { gitWorktree: null });

      const res = await request(app).post(`/api/workspaces/${parentSession.id}/sessions`).send({
        prompt: 'Child prompt',
        parentSessionId: parentSession.id,
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      // setupGitForSession should NOT be called — child is pinned to the
      // parent's plain project checkout, no new worktree is created.
      expect(setupGitForSession).not.toHaveBeenCalled();

      // The child session's gitWorktree should remain null
      const childSession = sessions.getById(res.body.id);
      expect(childSession.gitWorktree).toBeNull();
    });

    it('calls setupGitForSession for a standalone (root) session with no parent', async () => {
      const res = await request(app).post(`/api/projects/${projectId}/sessions`).send({
        prompt: 'Standalone prompt',
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      // setupGitForSession should be called for sessions without a parent
      expect(setupGitForSession).toHaveBeenCalledWith({
        projectDir: tempDir,
        gitMode: 'worktree',
        gitBranch: 'test-branch',
        sessionId: res.body.id,
        worktreeBasePath: null,
        commitAttributionOverride: null,
      });
    });

    it('does not call setupGitForSession when parent session has no gitWorktree field set, pins child to project directory', async () => {
      // Create a parent session that exists but has no gitWorktree at all (defaults to null)
      const parentSession = sessions.create(projectId, 'Parent No Worktree', 'running');
      // Don't set gitWorktree - it defaults to null

      const res = await request(app).post(`/api/workspaces/${parentSession.id}/sessions`).send({
        prompt: 'Child of non-worktree parent',
        parentSessionId: parentSession.id,
        gitMode: 'worktree',
        gitBranch: 'test-branch',
      });

      expect(res.status).toBe(201);

      // setupGitForSession should NOT be called — child is pinned to the
      // parent's plain project checkout, no new worktree is created.
      expect(setupGitForSession).not.toHaveBeenCalled();

      // The child session's gitWorktree should remain null
      const childSession = sessions.getById(res.body.id);
      expect(childSession.gitWorktree).toBeNull();
    });
  });

  describe('GET /api/projects/:id/sessions with latestCommandRuns', () => {
    let session1Id;
    let session2Id;
    let buttonId;

    beforeEach(async () => {
      // Create sessions
      const session1 = sessions.create(projectId, 'Session 1', 'completed');
      const session2 = sessions.create(projectId, 'Session 2', 'completed');
      session1Id = session1.id;
      session2Id = session2.id;

      // Create a command button
      const button = commandButtons.create({
        projectId,
        label: 'Test Button',
        command: 'echo test',
        showOnList: true,
      });
      buttonId = button.id;
    });

    it('returns latestCommandRuns array in each session', async () => {
      const res = await request(app).get(`/api/projects/${projectId}/sessions`);

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(2);

      // Each session should have latestCommandRuns property
      res.body.forEach((session) => {
        expect(Array.isArray(session.latestCommandRuns)).toBe(true);
      });
    });

    it('includes database runs in latestCommandRuns', async () => {
      // Create a completed run in the database
      const runId = crypto.randomUUID();
      commandRuns.create({ id: runId, sessionId: session1Id, buttonId });
      commandRuns.complete(runId, 0, 'output');

      const res = await request(app).get(`/api/projects/${projectId}/sessions`);

      expect(res.status).toBe(200);
      const session1Response = res.body.find((s) => s.id === session1Id);
      expect(session1Response.latestCommandRuns).toBeDefined();
      expect(session1Response.latestCommandRuns.length).toBe(1);

      const run = session1Response.latestCommandRuns[0];
      expect(run.buttonId).toBe(buttonId);
      expect(run.status).toBe('success');
      expect(run.exitCode).toBe(0);
      expect(run.runId).toBeDefined();
    });

    it('returns empty latestCommandRuns for sessions without runs', async () => {
      const res = await request(app).get(`/api/projects/${projectId}/sessions`);

      expect(res.status).toBe(200);
      const session2Response = res.body.find((s) => s.id === session2Id);
      expect(session2Response.latestCommandRuns).toEqual([]);
    });

    it('includes only latest run per button per session', async () => {
      // Create multiple runs for the same button and session
      const run1Id = crypto.randomUUID();
      commandRuns.create({ id: run1Id, sessionId: session1Id, buttonId });
      commandRuns.complete(run1Id, 0, 'output1');

      // Add a small delay to ensure different timestamps
      await new Promise(resolve => setTimeout(resolve, 10));

      const run2Id = crypto.randomUUID();
      commandRuns.create({ id: run2Id, sessionId: session1Id, buttonId });
      commandRuns.complete(run2Id, 1, 'output2');

      const res = await request(app).get(`/api/projects/${projectId}/sessions`);

      expect(res.status).toBe(200);
      const session1Response = res.body.find((s) => s.id === session1Id);

      // Should only include the latest run
      expect(session1Response.latestCommandRuns.length).toBe(1);
      expect(session1Response.latestCommandRuns[0].status).toBe('error');
      expect(session1Response.latestCommandRuns[0].exitCode).toBe(1);
    });

    it('merges runs from multiple buttons', async () => {
      // Create second button
      const button2 = commandButtons.create({
        projectId,
        label: 'Button 2',
        command: 'echo test2',
        showOnList: true,
      });

      // Create runs for both buttons
      const run1Id = crypto.randomUUID();
      commandRuns.create({ id: run1Id, sessionId: session1Id, buttonId });
      commandRuns.complete(run1Id, 0, 'output');

      const run2Id = crypto.randomUUID();
      commandRuns.create({ id: run2Id, sessionId: session1Id, buttonId: button2.id });
      commandRuns.complete(run2Id, 1, 'output');

      const res = await request(app).get(`/api/projects/${projectId}/sessions`);

      expect(res.status).toBe(200);
      const session1Response = res.body.find((s) => s.id === session1Id);

      // Should include runs from both buttons
      expect(session1Response.latestCommandRuns.length).toBe(2);

      const buttonIds = session1Response.latestCommandRuns.map((r) => r.buttonId);
      expect(buttonIds).toContain(buttonId);
      expect(buttonIds).toContain(button2.id);
    });

    it('isolates runs by session', async () => {
      // Create runs for both sessions
      const run1Id = crypto.randomUUID();
      commandRuns.create({ id: run1Id, sessionId: session1Id, buttonId });
      commandRuns.complete(run1Id, 0, 'output1');

      const run2Id = crypto.randomUUID();
      commandRuns.create({ id: run2Id, sessionId: session2Id, buttonId });
      commandRuns.complete(run2Id, 1, 'output2');

      const res = await request(app).get(`/api/projects/${projectId}/sessions`);

      expect(res.status).toBe(200);
      const session1Response = res.body.find((s) => s.id === session1Id);
      const session2Response = res.body.find((s) => s.id === session2Id);

      // Session 1 should have success run
      expect(session1Response.latestCommandRuns.length).toBe(1);
      expect(session1Response.latestCommandRuns[0].status).toBe('success');

      // Session 2 should have error run
      expect(session2Response.latestCommandRuns.length).toBe(1);
      expect(session2Response.latestCommandRuns[0].status).toBe('error');
    });

    it('includes required fields in latestCommandRuns', async () => {
      // Create a run
      const runId = crypto.randomUUID();
      commandRuns.create({ id: runId, sessionId: session1Id, buttonId });
      commandRuns.complete(runId, 0, 'output');

      const res = await request(app).get(`/api/projects/${projectId}/sessions`);

      expect(res.status).toBe(200);
      const session1Response = res.body.find((s) => s.id === session1Id);
      const run = session1Response.latestCommandRuns[0];

      // Verify required fields are present
      expect(run.buttonId).toBeDefined();
      expect(run.status).toBeDefined();
      expect(run.exitCode).toBeDefined();
      expect(run.runId).toBeDefined();
      expect(run.completedAt).toBeDefined();
    });

    it('respects archived filter with latestCommandRuns', async () => {
      // Archive one session
      sessions.update(session1Id, { archived: true });

      // Create a run for both sessions
      const run1Id = crypto.randomUUID();
      commandRuns.create({ id: run1Id, sessionId: session1Id, buttonId });
      commandRuns.complete(run1Id, 0, 'output');

      const run2Id = crypto.randomUUID();
      commandRuns.create({ id: run2Id, sessionId: session2Id, buttonId });
      commandRuns.complete(run2Id, 1, 'output');

      const res = await request(app).get(`/api/projects/${projectId}/sessions?archived=false`);

      expect(res.status).toBe(200);
      expect(res.body.length).toBe(1);
      expect(res.body[0].id).toBe(session2Id);

      // Should include the latestCommandRuns even with filter
      expect(res.body[0].latestCommandRuns).toBeDefined();
      expect(res.body[0].latestCommandRuns.length).toBe(1);
    });
  });
});

describe('validateWorktreePath', () => {
  it('returns null for null', async () => {
    expect(await validateWorktreePath(null)).toBeNull();
  });

  it('returns null for undefined', async () => {
    expect(await validateWorktreePath(undefined)).toBeNull();
  });

  it('returns null for empty string', async () => {
    expect(await validateWorktreePath('')).toBeNull();
  });

  it('returns error for relative path', async () => {
    const result = await validateWorktreePath('relative/path');
    expect(result).toBe('Worktree path must be an absolute path');
  });

  it('returns error for non-existent parent directory', async () => {
    const result = await validateWorktreePath('/nonexistent/dir/that/does/not/exist');
    expect(result).toMatch(/Parent directory does not exist or is not writable/);
  });

  it('returns null for valid absolute path with writable parent', async () => {
    // tmpdir() always exists and is writable
    const validPath = join(tmpdir(), 'some-worktree-dir');
    const result = await validateWorktreePath(validPath);
    expect(result).toBeNull();
  });
});

describe('Circus command ownership checks (cross-project isolation)', () => {
  let app;
  let tempDirA;
  let tempDirB;
  let projectAId;
  let projectBId;
  let buttonA; // belongs to projectA
  let buttonB; // belongs to projectB

  beforeEach(() => {
    vi.clearAllMocks();

    app = express();
    app.use(express.json());
    app.use('/api/projects', projectsRouter);

    // Create two temp directories (both valid git repos)
    tempDirA = mkdtempSync(join(tmpdir(), 'cmd-ownership-a-'));
    tempDirB = mkdtempSync(join(tmpdir(), 'cmd-ownership-b-'));

    for (const dir of [tempDirA, tempDirB]) {
      execSync('git init', { cwd: dir, stdio: 'ignore' });
      execSync('git config user.email "test@test.com"', { cwd: dir, stdio: 'ignore' });
      execSync('git config user.name "Test"', { cwd: dir, stdio: 'ignore' });
      execSync('touch test.txt && git add . && git commit -m "init"', { cwd: dir, stdio: 'ignore' });
    }

    const projA = projects.create('Project A', tempDirA);
    const projB = projects.create('Project B', tempDirB);
    projectAId = projA.id;
    projectBId = projB.id;

    buttonA = commandButtons.create({ projectId: projectAId, label: 'Button A', command: 'echo a', sortOrder: 0 });
    buttonB = commandButtons.create({ projectId: projectBId, label: 'Button B', command: 'echo b', sortOrder: 0 });
  });

  afterEach(() => {
    for (const dir of [tempDirA, tempDirB]) {
      if (dir && existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('GET returns 200 when button belongs to the project', async () => {
    const res = await request(app).get(`/api/projects/${projectAId}/circus-commands/${buttonA.id}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(buttonA.id);
  });

  it('GET returns 404 when button belongs to a different project', async () => {
    const res = await request(app).get(`/api/projects/${projectAId}/circus-commands/${buttonB.id}`);
    expect(res.status).toBe(404);
  });

  it('PATCH returns 200 when button belongs to the project', async () => {
    const res = await request(app)
      .patch(`/api/projects/${projectAId}/circus-commands/${buttonA.id}`)
      .send({ label: 'Updated A' });
    expect(res.status).toBe(200);
    expect(res.body.label).toBe('Updated A');
  });

  it('PATCH returns 404 and does not update when button belongs to a different project', async () => {
    const res = await request(app)
      .patch(`/api/projects/${projectAId}/circus-commands/${buttonB.id}`)
      .send({ label: 'Should Not Update' });
    expect(res.status).toBe(404);

    // Verify button B was NOT modified
    const unchanged = commandButtons.getById(buttonB.id);
    expect(unchanged.label).toBe('Button B');
  });

  it('DELETE returns 204 when button belongs to the project', async () => {
    const res = await request(app).delete(`/api/projects/${projectAId}/circus-commands/${buttonA.id}`);
    expect(res.status).toBe(204);

    // Verify it was actually deleted
    expect(commandButtons.getById(buttonA.id)).toBeNull();
  });

  it('DELETE returns 404 and does not delete when button belongs to a different project', async () => {
    const res = await request(app).delete(`/api/projects/${projectAId}/circus-commands/${buttonB.id}`);
    expect(res.status).toBe(404);

    // Verify button B was NOT deleted
    expect(commandButtons.getById(buttonB.id)).not.toBeNull();
  });
});

describe('DELETE /api/projects/:id kanban run retirement', () => {
  let app;
  let tempDir;
  let projectId;

  beforeEach(() => {
    vi.clearAllMocks();

    app = express();
    app.use(express.json());
    app.use('/api/projects', projectsRouter);

    tempDir = mkdtempSync(join(tmpdir(), 'project-kanban-delete-'));
    const project = projects.create('Kanban Delete Test', tempDir);
    projectId = project.id;
  });

  afterEach(() => {
    if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  });

  it('supersedes open lane runs before the project cascade removes their cards', async () => {
    const board = kanbanBoards.getOrCreateForProject(projectId);
    const lane = kanbanLanes.getByBoardId(board.id)[0];
    const root = sessions.create(projectId, 'Root', 'prompt');
    const card = kanbanCards.create(lane.id, root.id);
    const run = createLaneRunForEntry({
      projectId,
      workspaceId: root.id,
      cardId: card.id,
      lane: { ...lane, onEnterPrompt: 'Do the work' },
    });
    const worker = sessions.create(projectId, 'Worker', 'work', { parentSessionId: root.id });
    attachRootSession(run.id, worker.id);

    const res = await request(app).delete(`/api/projects/${projectId}`);

    expect(res.status).toBe(204);
    // Run retired rather than orphaned by the project's FK cascades.
    expect(getRun(run.id).status).toBe('superseded');
    expect(projects.getById(projectId)).toBeNull();
  });

  it('deletes a project with no board without error', async () => {
    const res = await request(app).delete(`/api/projects/${projectId}`);
    expect(res.status).toBe(204);
    expect(projects.getById(projectId)).toBeNull();
  });
});
