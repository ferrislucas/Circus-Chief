import { accessSync, constants, existsSync } from 'fs';
import { delimiter, isAbsolute, join } from 'path';

const WINDOWS_DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

/**
 * The shared "which executable would actually launch" resolution.
 *
 * Extracted from parityDiagnostics.findExecutableOnPath so first-install
 * detection resolves CLIs through exactly the same rule the diagnostics gate
 * uses — and so agent-launch resolution and detection cannot drift.
 *
 * `name` may be a bare binary name (resolved per PATH dir against `env`) or
 * an explicit path (honored verbatim, spaces included — callers must spawn
 * without a shell). An unresolvable bare name stays discoverable to callers
 * through {@link describeRuntimeResolution}, which distinguishes "no file"
 * (missing) from "a file exists but cannot be executed" (not_executable).
 *
 * @param {Object} params
 * @param {Object} params.env - The env whose PATH governs resolution.
 * @param {string} params.name - Binary name or explicit path.
 * @param {string} [params.platform] - Defaults to process.platform.
 * @param {string} [params.pathExt] - Windows PATHEXT override (defaults to
 *   env.PATHEXT, then the .COM/.EXE/.BAT/.CMD convention).
 * @returns {{ state: 'resolved'|'missing'|'not_executable', path: string|null }}
 */
/** POSIX separator for PATH lists; Windows uses ';'. */
function pathSeparatorFor(platform) {
  return platform === 'win32' ? ';' : delimiter;
}

/** Windows candidate extensions: injected PATHEXT, env, or the default set. */
function windowsExtensions(env, pathExt) {
  return String(pathExt || env?.PATHEXT || WINDOWS_DEFAULT_PATHEXT)
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean);
}

/** Walk PATH dirs; remember a seen-but-unexecutable candidate for the reason. */
function scanPathDirs({ env, name, platform, extensions }) {
  const separator = pathSeparatorFor(platform);
  let sawNonExecutable = false;
  for (const dir of String(env?.PATH || env?.Path || '').split(separator)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = join(dir, `${name}${ext}`);
      const state = candidateState(candidate, platform);
      if (state === 'resolved') return { state: 'resolved', path: candidate };
      if (state === 'not_executable') sawNonExecutable = true;
    }
  }
  return sawNonExecutable ? { state: 'not_executable', path: null } : { state: 'missing', path: null };
}

export function describeRuntimeResolution({ env, name, platform = process.platform, pathExt } = {}) {
  if (!name) return { state: 'missing', path: null };
  // Explicit paths are honored verbatim (never shell-interpolated).
  if (name.includes('/') || name.includes('\\') || isAbsoluteFor(name, platform)) {
    return explicitPathState(name, platform);
  }
  const extensions = platform === 'win32' ? windowsExtensions(env, pathExt) : [''];
  return scanPathDirs({ env, name, platform, extensions });
}

/**
 * Convenience wrapper: the absolute executable path, or null.
 * @see describeRuntimeResolution
 */
export function resolveRuntimeExecutable(params) {
  return describeRuntimeResolution(params).path;
}

/**
 * Parity-compatible resolution retained for existing diagnostics callers:
 * absolute path or null, never throws.
 * @param {Object} env
 * @param {string} name - Binary name or explicit path (honors MUSE_BIN-style).
 * @returns {string|null}
 */
export function findExecutableOnPath(env, name) {
  try {
    return describeRuntimeResolution({ env, name }).path;
  } catch {
    return null;
  }
}

/**
 * Resolve a launcher (bare name like `muse`, or an explicit path) to the
 * absolute executable path it would run as under `env`. Explicit paths are
 * returned unchanged; an unresolvable bare name is returned unchanged too,
 * so the caller's own stat/exec surfaces the familiar ENOENT.
 * @param {Object} env - The env whose PATH governs resolution.
 * @param {string} name - Launcher name or explicit path.
 * @returns {string|null}
 */
export function resolveLauncherAbsolutePath(env, name) {
  if (!name || name.includes('/')) return name;
  return findExecutableOnPath(env, name) || name;
}

function isAbsoluteFor(name, platform) {
  if (platform === 'win32') return /^[A-Za-z]:[\\/]/.test(name) || name.startsWith('\\\\');
  return isAbsolute(name);
}

function explicitPathState(path, platform) {
  const state = candidateState(path, platform);
  return { state, path: state === 'resolved' ? path : null };
}

/** POSIX executability is X_OK; Windows has no X_OK — existence decides. */
function candidateState(candidate, platform) {
  try {
    if (platform === 'win32') {
      return existsSync(candidate) ? 'resolved' : 'missing';
    }
    accessSync(candidate, constants.X_OK);
    return 'resolved';
  } catch (error) {
    if (error?.code === 'EACCES') return 'not_executable';
    return 'missing';
  }
}
