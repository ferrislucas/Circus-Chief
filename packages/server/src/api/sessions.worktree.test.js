import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import { createHttpTestServer } from '../../test/httpTestServer.js';
import { projects, sessions } from '../database.js';

vi.mock('../websocket.js', () => ({
  broadcastToSession: vi.fn(),
  broadcastToProject: vi.fn(),
}));

vi.mock('../services/sessionManager.js', () => ({
  runSession: vi.fn(),
  continueSession: vi.fn(),
  stopSession: vi.fn(),
  restartSession: vi.fn(),
}));

vi.mock('../services/worktreeFiles.js', () => ({
  renameWorktreeFile: vi.fn(),
  deleteWorktreeFile: vi.fn(),
  resolveInsideWorktree: vi.fn(),
}));

import sessionsRouter from './sessions.js';
import { renameWorktreeFile, deleteWorktreeFile } from '../services/worktreeFiles.js';

describe('Sessions API - worktree file mutations', () => {
  let client;
  let closeServer;
  let session;

  beforeEach(async () => {
    vi.clearAllMocks();
    const app = express();
    app.use(express.json());
    app.use('/api/sessions', sessionsRouter);
    ({ client, close: closeServer } = await createHttpTestServer(app));
    const project = projects.create('Test Project', '/tmp/test');
    session = sessions.create(project.id, 'Test Session', 'Initial prompt');
  });

  afterEach(async () => {
    await closeServer?.();
  });

  it('renames inside the session worktree', async () => {
    const res = await client
      .post(`/api/sessions/${session.id}/worktree/rename`)
      .send({ from: 'src/old.js', to: 'src/lib/new.js' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(renameWorktreeFile).toHaveBeenCalledWith('/tmp/test', 'src/old.js', 'src/lib/new.js');
  });

  it('uses the session git worktree when one is set', async () => {
    sessions.update(session.id, { gitWorktree: '/custom/worktree' });
    const res = await client
      .post(`/api/sessions/${session.id}/worktree/delete`)
      .send({ path: 'src/remove.js' });

    expect(res.status).toBe(200);
    expect(deleteWorktreeFile).toHaveBeenCalledWith('/custom/worktree', 'src/remove.js');
  });

  it('maps service failures to their status code', async () => {
    const error = new Error('Destination already exists');
    error.status = 409;
    renameWorktreeFile.mockRejectedValue(error);

    const res = await client
      .post(`/api/sessions/${session.id}/worktree/rename`)
      .send({ from: 'a.js', to: 'b.js' });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Destination already exists');
  });

  it('returns 404 when the session does not exist', async () => {
    const res = await client
      .post('/api/sessions/missing/worktree/delete')
      .send({ path: 'a.js' });

    expect(res.status).toBe(404);
    expect(deleteWorktreeFile).not.toHaveBeenCalled();
  });
});
