import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { deleteWorktreeFile, renameWorktreeFile } from './worktreeFiles.js';

function git(cwd, command) {
  return execSync(`git ${command}`, { cwd, encoding: 'utf8' });
}

describe('worktreeFiles', () => {
  let root;
  let outside;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cc-wt-'));
    outside = mkdtempSync(join(tmpdir(), 'cc-out-'));
    git(root, 'init');
    git(root, 'config user.email e2e@test.local');
    git(root, 'config user.name e2e');
    writeFileSync(join(root, 'tracked.js'), 'tracked\n');
    writeFileSync(join(root, 'remove.js'), 'remove\n');
    git(root, 'add .');
    git(root, '-c user.email=e2e@test.local -c user.name=e2e commit -m init');
    writeFileSync(join(root, 'extra.js'), 'extra\n');
    writeFileSync(join(outside, 'secret.txt'), 'secret\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('stages a tracked rename and keeps an untracked rename unstaged', async () => {
    await renameWorktreeFile(root, 'tracked.js', 'src/lib/new.js');
    await renameWorktreeFile(root, 'extra.js', 'src/notes/extra.js');

    const status = git(root, 'status --short --untracked-files=all');
    expect(status).toContain('src/lib/new.js');
    expect(status).toMatch(/R\s+tracked\.js -> src\/lib\/new\.js/);
    expect(status).toContain('?? src/notes/extra.js');
    expect(existsSync(join(root, 'tracked.js'))).toBe(false);
    expect(readFileSync(join(root, 'src/lib/new.js'), 'utf8')).toBe('tracked\n');
    expect(git(root, 'log -1 --oneline')).toContain('init');
  });

  it('stages a tracked delete and unlinks an untracked file', async () => {
    await deleteWorktreeFile(root, 'remove.js');
    await deleteWorktreeFile(root, 'extra.js');

    const status = git(root, 'status --short');
    expect(status).toMatch(/D\s+remove\.js/);
    expect(status).not.toContain('extra.js');
    expect(existsSync(join(root, 'remove.js'))).toBe(false);
    expect(existsSync(join(root, 'extra.js'))).toBe(false);
  });

  it('rejects an existing destination and leaves the source in place', async () => {
    await expect(renameWorktreeFile(root, 'tracked.js', 'remove.js')).rejects.toMatchObject({ status: 409 });
    expect(existsSync(join(root, 'tracked.js'))).toBe(true);
  });

  it('rejects paths that escape the worktree, including symlinks', async () => {
    symlinkSync(join(outside, 'secret.txt'), join(root, 'linked.txt'));
    mkdirSync(join(root, 'nested'), { recursive: true });
    symlinkSync(outside, join(root, 'nested', 'out'));

    await expect(renameWorktreeFile(root, 'tracked.js', '../escape.js')).rejects.toMatchObject({ status: 403 });
    await expect(deleteWorktreeFile(root, '/etc/passwd')).rejects.toMatchObject({ status: 403 });
    await expect(deleteWorktreeFile(root, 'linked.txt')).rejects.toMatchObject({ status: 403 });
    await expect(deleteWorktreeFile(root, 'nested/out/secret.txt')).rejects.toMatchObject({ status: 403 });

    expect(existsSync(join(root, 'tracked.js'))).toBe(true);
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('secret\n');
  });
});
