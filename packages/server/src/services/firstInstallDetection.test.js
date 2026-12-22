import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { detectFirstInstallProviders } from './firstInstallDetection.js';

// Hermeticity: every probe runs against a temp dir that is ONLY on the
// injected env.PATH — the host's installed CLIs must never be observable.

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A node script masquerading as a CLI: runs under process.execPath. */
function writeFakeCli(dir, name, body, { mode = 0o755 } = {}) {
  const file = join(dir, name);
  writeFileSync(file, `#!${process.execPath}\n${body}\n`, { mode });
  return file;
}

const ALL_PRESENT = ['codex', 'muse', 'grok'];
const OK = 'process.exit(0);';

function probeEnv(dir) {
  return { PATH: dir, MUSE_BIN: '', HOME: '/nonexistent-home' };
}

function sdkFixture(dir, { script = OK, mode = 0o755 } = {}) {
  const cli = writeFakeCli(dir, 'cli.js', script, { mode });
  return async () => cli;
}

describe('first install runtime detection', () => {
  it('detects all four runtimes when every executable is resolvable and executable (AC1)', async () => {
    const dir = makeTempDir('detect-all-');
    for (const name of ALL_PRESENT) writeFakeCli(dir, name, OK);
    const report = await detectFirstInstallProviders({
      env: probeEnv(dir),
      resolveSdkCliPath: sdkFixture(dir),
    });
    for (const id of ['anthropic-default', 'openai-default', 'meta-default', 'xai-default']) {
      expect(report[id], `${id} should be detected`).toEqual({ outcome: 'detected' });
    }
  });

  it('enables only what exists: codex+muse detected, anthropic indeterminate and grok missing (AC2)', async () => {
    const dir = makeTempDir('detect-mixed-');
    writeFakeCli(dir, 'codex', OK);
    writeFakeCli(dir, 'muse', OK);
    const report = await detectFirstInstallProviders({
      env: probeEnv(dir),
      // An unresolvable SDK executable is indeterminate, never "missing" —
      // it says nothing about the user's CLI. Both outcomes disable the
      // provider at commit time.
      resolveSdkCliPath: async () => null,
    });
    expect(report['openai-default']).toEqual({ outcome: 'detected' });
    expect(report['meta-default']).toEqual({ outcome: 'detected' });
    expect(report['anthropic-default']).toEqual({ outcome: 'indeterminate', reason: 'failed' });
    expect(report['xai-default']).toEqual({ outcome: 'not_detected', reason: 'missing' });
  });

  it('reports every runtime not detected when none is present (AC3)', async () => {
    const dir = makeTempDir('detect-none-');
    const report = await detectFirstInstallProviders({
      env: probeEnv(dir),
      resolveSdkCliPath: async () => null,
    });
    expect(report['openai-default']).toEqual({ outcome: 'not_detected', reason: 'missing' });
    expect(report['meta-default']).toEqual({ outcome: 'not_detected', reason: 'missing' });
    expect(report['xai-default']).toEqual({ outcome: 'not_detected', reason: 'missing' });
    expect(report['anthropic-default'].outcome).toBe('indeterminate');
  });

  it('classifies a non-executable file as not_executable (AC4)', async () => {
    const dir = makeTempDir('detect-noexec-');
    writeFakeCli(dir, 'codex', OK, { mode: 0o644 });
    const report = await detectFirstInstallProviders({
      env: probeEnv(dir),
      resolveSdkCliPath: async () => null,
    });
    expect(report['openai-default']).toEqual({ outcome: 'not_detected', reason: 'not_executable' });
  });

  it('classifies a failing CLI (exit 1) as indeterminate/failed (AC4)', async () => {
    const dir = makeTempDir('detect-fail-');
    writeFakeCli(dir, 'codex', 'process.exit(1);');
    const report = await detectFirstInstallProviders({
      env: probeEnv(dir),
      resolveSdkCliPath: async () => null,
    });
    expect(report['openai-default']).toEqual({ outcome: 'indeterminate', reason: 'failed' });
  });

  it('bounds a hanging CLI as indeterminate/timeout without blocking the other probes (AC4)', async () => {
    const dir = makeTempDir('detect-hang-');
    writeFakeCli(dir, 'codex', 'setInterval(() => {}, 1000);');
    writeFakeCli(dir, 'muse', OK);
    const report = await detectFirstInstallProviders({
      env: probeEnv(dir),
      resolveSdkCliPath: async () => null,
      timeoutMs: 1500,
    });
    expect(report['openai-default']).toEqual({ outcome: 'indeterminate', reason: 'timeout' });
    // The hanging probe must not block the others.
    expect(report['meta-default']).toEqual({ outcome: 'detected' });
  });

  it('does not see executables that are outside the injected agent-launch PATH (AC5)', async () => {
    const dir = makeTempDir('detect-isolated-');
    for (const name of ALL_PRESENT) writeFakeCli(dir, name, OK);
    const report = await detectFirstInstallProviders({
      // A PATH without the fixture dir: no host PATH leakage, no alias.
      env: { PATH: '/nonexistent-dir', MUSE_BIN: '' },
      resolveSdkCliPath: async () => null,
    });
    for (const id of ['openai-default', 'meta-default', 'xai-default']) {
      expect(report[id]).toEqual({ outcome: 'not_detected', reason: 'missing' });
    }
  });

  it('honors an explicit MUSE_BIN containing spaces', async () => {
    const base = makeTempDir('detect-spaces-');
    const dir = join(base, 'dir with spaces');
    mkdirSync(dir);
    const muse = writeFakeCli(dir, 'muse', OK);
    const report = await detectFirstInstallProviders({
      env: { PATH: '/nonexistent-dir', MUSE_BIN: muse },
      resolveSdkCliPath: async () => null,
    });
    expect(report['meta-default']).toEqual({ outcome: 'detected' });
  });

  describe('claude sdk executable', () => {
    it('detects the SDK-provided executable run by the current node (AC5)', async () => {
      const dir = makeTempDir('detect-sdk-');
      const report = await detectFirstInstallProviders({
        env: probeEnv(dir),
        resolveSdkCliPath: sdkFixture(dir),
      });
      expect(report['anthropic-default']).toEqual({ outcome: 'detected' });
    });

    it('reports an unresolvable SDK executable as indeterminate/failed, never missing', async () => {
      const dir = makeTempDir('detect-sdk-missing-');
      const report = await detectFirstInstallProviders({
        env: probeEnv(dir),
        resolveSdkCliPath: async () => null,
      });
      expect(report['anthropic-default']).toEqual({ outcome: 'indeterminate', reason: 'failed' });
    });

    it('classifies a non-executable SDK executable as not_executable', async () => {
      const dir = makeTempDir('detect-sdk-noexec-');
      const report = await detectFirstInstallProviders({
        env: probeEnv(dir),
        resolveSdkCliPath: sdkFixture(dir, { mode: 0o644 }),
      });
      expect(report['anthropic-default']).toEqual({ outcome: 'not_detected', reason: 'not_executable' });
    });
  });

  describe('windows executable forms', () => {
    it('resolves codex.CMD via injected PATHEXT on win32 (AC5)', async () => {
      const dir = makeTempDir('detect-win-');
      writeFakeCli(dir, 'codex.CMD', OK);
      const report = await detectFirstInstallProviders({
        env: { ...probeEnv(dir), PATHEXT: '.COM;.EXE;.BAT;.CMD' },
        platform: 'win32',
        resolveSdkCliPath: async () => null,
      });
      expect(report['openai-default']).toEqual({ outcome: 'detected' });
    });

    it('reports missing when no PATHEXT form matches on win32', async () => {
      const dir = makeTempDir('detect-win-none-');
      writeFakeCli(dir, 'codex', OK); // extension-less file is not a Windows executable form
      const report = await detectFirstInstallProviders({
        env: { ...probeEnv(dir), PATHEXT: '.COM;.EXE;.BAT;.CMD' },
        platform: 'win32',
        resolveSdkCliPath: async () => null,
      });
      expect(report['openai-default']).toEqual({ outcome: 'not_detected', reason: 'missing' });
    });
  });

  it('never exposes environment values, secrets, or command output in the report (AC10)', async () => {
    const dir = makeTempDir('detect-secrets-');
    writeFakeCli(dir, 'codex', "process.stdout.write('SECRET_TOKEN=abc-123 leaked\\n'); process.exit(0);");
    writeFakeCli(dir, 'muse', OK);
    const secretValue = 'super-secret-env-value';
    const report = await detectFirstInstallProviders({
      env: { PATH: dir, MUSE_BIN: '', SECRET_TOKEN: secretValue },
      resolveSdkCliPath: async () => null,
    });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('SECRET_TOKEN');
    expect(serialized).not.toContain('abc-123');
    expect(serialized).not.toContain(secretValue);
    expect(report['openai-default']).toEqual({ outcome: 'detected' });
  });

  it('still returns a full four-entry report when a probe implementation throws', async () => {
    const dir = makeTempDir('detect-throw-');
    writeFakeCli(dir, 'muse', OK);
    const report = await detectFirstInstallProviders({
      env: probeEnv(dir),
      resolveSdkCliPath: async () => { throw new Error('resolver exploded'); },
    });
    expect(report['anthropic-default']).toEqual({ outcome: 'indeterminate', reason: 'failed' });
    expect(report['meta-default']).toEqual({ outcome: 'detected' });
    expect(Object.keys(report).sort()).toEqual(['anthropic-default', 'meta-default', 'openai-default', 'xai-default']);
  });

  it('kills timed-out probe children', async () => {
    const dir = makeTempDir('detect-kill-');
    writeFakeCli(dir, 'codex', 'setInterval(() => {}, 1000);');
    const kill = vi.fn();
    const spawnImpl = vi.fn(() => ({
      // A hanging child: no exit event ever fires within the bound.
      killed: false,
      kill,
      on: vi.fn(),
      stdout: { on: vi.fn() },
      stderr: { on: vi.fn() },
    }));
    const report = await detectFirstInstallProviders({
      env: probeEnv(dir),
      resolveSdkCliPath: async () => null,
      spawnImpl,
      timeoutMs: 100,
    });
    expect(report['openai-default']).toEqual({ outcome: 'indeterminate', reason: 'timeout' });
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });
});
