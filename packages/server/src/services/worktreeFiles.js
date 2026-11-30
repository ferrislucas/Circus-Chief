import { lstat, mkdir, realpath, rename, rm } from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';

const execFileAsync = promisify(execFile);

export class WorktreePathError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

const ACCESS_DENIED = 'Access denied: path outside working directory';

export function assertRelativePath(input) {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) {
    throw new WorktreePathError(ACCESS_DENIED, 403);
  }
  let normalized = path.posix.normalize(input.trim().replace(/\\/g, '/'));
  if (normalized.startsWith('./')) normalized = normalized.slice(2);
  if (!normalized || normalized === '.' || path.posix.isAbsolute(normalized) || normalized.split('/').includes('..')) {
    throw new WorktreePathError(ACCESS_DENIED, 403);
  }
  return normalized;
}

async function stepInside(rootReal, current, part) {
  const next = path.join(current, part);
  try {
    const stat = await lstat(next);
    if (stat.isSymbolicLink()) {
      const real = await realpath(next);
      if (!isInside(rootReal, real)) {
        throw new WorktreePathError(ACCESS_DENIED, 403);
      }
    }
    return { current: next, exists: true };
  } catch (error) {
    if (error instanceof WorktreePathError) throw error;
    if (error.code !== 'ENOENT') throw error;
    if (!isInside(rootReal, next)) {
      throw new WorktreePathError(ACCESS_DENIED, 403);
    }
    return { current: next, exists: false };
  }
}

export async function resolveInsideWorktree(root, relativePath) {
  const rel = assertRelativePath(relativePath);
  const rootReal = await realpath(root);
  const parts = rel.split('/');
  let current = rootReal;
  for (let index = 0; index < parts.length; index += 1) {
    const stepped = await stepInside(rootReal, current, parts[index]);
    if (!stepped.exists) {
      const rest = [stepped.current, ...parts.slice(index + 1)];
      const absolute = path.join(...rest);
      if (!isInside(rootReal, absolute)) {
        throw new WorktreePathError(ACCESS_DENIED, 403);
      }
      return { rootReal, absolute, exists: false, relative: rel };
    }
    current = stepped.current;
  }
  return { rootReal, absolute: current, exists: true, relative: rel };
}

function gitFailure(error) {
  const stderr = error.stderr ? error.stderr.toString().trim() : '';
  throw new WorktreePathError(stderr || error.message || 'Git command failed', 409);
}

async function gitIn(directory, args) {
  try {
    await execFileAsync('git', args, {
      cwd: directory,
      timeout: 30000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  } catch (error) {
    gitFailure(error);
  }
}

async function isTracked(directory, relativePath) {
  try {
    await execFileAsync('git', ['ls-files', '--error-unmatch', '--', relativePath], {
      cwd: directory,
      timeout: 30000,
    });
    return true;
  } catch (error) {
    if (error.code === 1) return false;
    gitFailure(error);
  }
}

async function assertFile(resolved) {
  if (!resolved.exists) throw new WorktreePathError('File not found', 404);
  const stat = await lstat(resolved.absolute);
  if (stat.isDirectory()) throw new WorktreePathError('Only files can be changed', 400);
  if (stat.isSymbolicLink()) {
    const real = await realpath(resolved.absolute);
    if (!isInside(resolved.rootReal, real)) {
      throw new WorktreePathError(ACCESS_DENIED, 403);
    }
  }
}

export async function renameWorktreeFile(directory, from, to) {
  const sourceRel = assertRelativePath(from);
  const destRel = assertRelativePath(to);
  if (sourceRel === destRel) throw new WorktreePathError('New path is the same as the current path', 400);
  const source = await resolveInsideWorktree(directory, sourceRel);
  await assertFile(source);
  const destination = await resolveInsideWorktree(directory, destRel);
  if (destination.exists) throw new WorktreePathError('Destination already exists', 409);
  await mkdir(path.dirname(destination.absolute), { recursive: true });
  if (await isTracked(directory, sourceRel)) {
    await gitIn(directory, ['mv', '--', sourceRel, destRel]);
    return;
  }
  await rename(source.absolute, destination.absolute);
}

export async function deleteWorktreeFile(directory, filePath) {
  const relativePath = assertRelativePath(filePath);
  const source = await resolveInsideWorktree(directory, relativePath);
  await assertFile(source);
  if (await isTracked(directory, relativePath)) {
    await gitIn(directory, ['rm', '-f', '--', relativePath]);
    return;
  }
  await rm(source.absolute);
}
