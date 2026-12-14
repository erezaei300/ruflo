/**
 * proxy/lifecycle.ts — process-control paths not covered by
 * proxy-lifecycle.test.ts: stopProxy's SIGTERM -> SIGKILL sequence,
 * startBackground's guards and PID/lock bookkeeping, the install-manifest
 * version read, and watchProxyLog streaming.
 *
 * State is isolated via RUFLO_STATE_DIR. Nothing here starts the real
 * meta-proxy binary: startBackground runs against a mocked child_process.spawn,
 * and stopProxy is exercised against throwaway `node` children this file
 * starts itself and always reaps.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ChildProcess } from 'node:child_process';

const spawnMock = vi.fn();
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (...args: unknown[]) => spawnMock(...args) };
});

let stateDir: string;
let savedEnv: NodeJS.ProcessEnv;
const children: ChildProcess[] = [];

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-lifecycle-proc-'));
  savedEnv = { ...process.env };
  process.env.RUFLO_STATE_DIR = stateDir;
  spawnMock.mockReset();
  vi.resetModules();
});

afterEach(() => {
  for (const c of children.splice(0)) {
    try { c.kill('SIGKILL'); } catch { /* already gone */ }
  }
  process.env = savedEnv;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

async function paths() {
  return import('../src/proxy/paths.js');
}

async function installFakeBinary() {
  const p = await paths();
  fs.mkdirSync(path.dirname(p.proxyBinaryPath()), { recursive: true });
  fs.mkdirSync(path.dirname(p.proxyInstallManifestPath()), { recursive: true });
  fs.writeFileSync(p.proxyBinaryPath(), 'marker');
}

/** Start a real, harmless node child and resolve once its script has set up. */
async function startChild(script: string): Promise<ChildProcess> {
  // The module-level mock replaces spawn; use the real one for our own children.
  const { spawn: realSpawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return new Promise((resolve, reject) => {
    const child = realSpawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    children.push(child);
    child.once('error', reject);
    child.stdout!.once('data', () => resolve(child));
  });
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe('getProxyStatus version', () => {
  it('reads the installed version from the install manifest', async () => {
    await installFakeBinary();
    const p = await paths();
    fs.writeFileSync(p.proxyInstallManifestPath(), JSON.stringify({ version: '0.7.3' }));
    const { getProxyStatus } = await import('../src/proxy/lifecycle.js');
    expect(getProxyStatus().version).toBe('0.7.3');
  });

  it.each([
    ['malformed JSON', '{not json'],
    ['a non-string version', JSON.stringify({ version: 7 })],
    ['an empty version', JSON.stringify({ version: '' })],
    ['no version key', JSON.stringify({})],
  ])('reports version null (never throws) for %s', async (_label, body) => {
    await installFakeBinary();
    const p = await paths();
    fs.writeFileSync(p.proxyInstallManifestPath(), body);
    const { getProxyStatus } = await import('../src/proxy/lifecycle.js');
    expect(getProxyStatus().version).toBeNull();
  });

  it('ignores a leftover manifest when the binary is gone', async () => {
    const p = await paths();
    fs.mkdirSync(path.dirname(p.proxyInstallManifestPath()), { recursive: true });
    fs.writeFileSync(p.proxyInstallManifestPath(), JSON.stringify({ version: '0.7.3' }));
    const { getProxyStatus } = await import('../src/proxy/lifecycle.js');
    const s = getProxyStatus();
    expect(s.installed).toBe(false);
    expect(s.version).toBeNull();
  });
});

describe('startBackground', () => {
  it('refuses to start when the binary is not installed, without spawning', async () => {
    const { startBackground, ProxyNotInstalledError } = await import('../src/proxy/lifecycle.js');
    await expect(startBackground()).rejects.toBeInstanceOf(ProxyNotInstalledError);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('refuses to start when a live process already holds the PID file', async () => {
    await installFakeBinary();
    const p = await paths();
    fs.writeFileSync(p.proxyPidFilePath(), String(process.pid));
    const { startBackground, ProxyAlreadyRunningError } = await import('../src/proxy/lifecycle.js');
    const err = await startBackground().catch((e) => e);
    expect(err).toBeInstanceOf(ProxyAlreadyRunningError);
    expect((err as InstanceType<typeof ProxyAlreadyRunningError>).pid).toBe(process.pid);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('spawns a detached supervisor, records its PID, and releases the start lock', async () => {
    await installFakeBinary();
    const p = await paths();
    const unref = vi.fn();
    spawnMock.mockReturnValue({ pid: 424242, unref });
    const { startBackground } = await import('../src/proxy/lifecycle.js');

    const result = await startBackground();

    expect(result).toEqual({ pid: 424242 });
    expect(fs.readFileSync(p.proxyPidFilePath(), 'utf-8')).toBe('424242');
    expect(fs.existsSync(p.proxyLockFilePath())).toBe(false);
    expect(unref).toHaveBeenCalledOnce();
    const [cmd, args, opts] = spawnMock.mock.calls[0];
    expect(cmd).toBe(process.execPath);
    expect(args.slice(-2)).toEqual(['proxy', 'supervise']);
    expect(opts.detached).toBe(true);
    expect(opts.stdio[0]).toBe('ignore');
    expect(typeof opts.stdio[1]).toBe('number'); // real fd, not 'pipe'
    expect(fs.existsSync(p.proxyLogFilePath())).toBe(true);
  });

  it('replaces a stale PID file rather than treating it as running', async () => {
    await installFakeBinary();
    const p = await paths();
    fs.writeFileSync(p.proxyPidFilePath(), '999999999');
    spawnMock.mockReturnValue({ pid: 777, unref: vi.fn() });
    const { startBackground } = await import('../src/proxy/lifecycle.js');
    await startBackground();
    expect(fs.readFileSync(p.proxyPidFilePath(), 'utf-8')).toBe('777');
  });

  it('releases the start lock and leaves no PID file when spawn yields no PID', async () => {
    await installFakeBinary();
    const p = await paths();
    spawnMock.mockReturnValue({ pid: undefined, unref: vi.fn() });
    const { startBackground } = await import('../src/proxy/lifecycle.js');
    await expect(startBackground()).rejects.toThrow(/no PID returned/);
    expect(fs.existsSync(p.proxyLockFilePath())).toBe(false);
    expect(fs.existsSync(p.proxyPidFilePath())).toBe(false);
  });

  it('releases the start lock when spawn throws', async () => {
    await installFakeBinary();
    const p = await paths();
    spawnMock.mockImplementation(() => { throw new Error('EACCES'); });
    const { startBackground } = await import('../src/proxy/lifecycle.js');
    await expect(startBackground()).rejects.toThrow('EACCES');
    expect(fs.existsSync(p.proxyLockFilePath())).toBe(false);
  });
  // KNOWN BUG, pinned with it.fails: acquireStartLock() returns null when another
  // starter holds the O_EXCL lock, but startBackground() ignores that and spawns
  // anyway, so the lock gives no mutual exclusion (the race it was added for,
  // #2407/#2484, is still open here). When startBackground is fixed to refuse or
  // wait, this test will start failing: change it.fails to it.
  it.fails('does not spawn while another starter holds the start lock', async () => {
    await installFakeBinary();
    const p = await paths();
    fs.writeFileSync(p.proxyLockFilePath(), '');
    spawnMock.mockReturnValue({ pid: 555, unref: vi.fn() });
    const { startBackground } = await import('../src/proxy/lifecycle.js');
    await startBackground().catch(() => undefined);
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe('stopProxy', () => {
  it('clears a stale PID file and reports nothing was running', async () => {
    const p = await paths();
    fs.writeFileSync(p.proxyPidFilePath(), '999999999');
    const { stopProxy } = await import('../src/proxy/lifecycle.js');
    expect(await stopProxy()).toEqual({ wasRunning: false, pid: null });
    expect(fs.existsSync(p.proxyPidFilePath())).toBe(false);
  });

  it('stops a live process with SIGTERM and removes the PID file', async () => {
    const p = await paths();
    const child = await startChild("setInterval(()=>{},1000);console.log('ready')");
    fs.writeFileSync(p.proxyPidFilePath(), String(child.pid));
    const { stopProxy } = await import('../src/proxy/lifecycle.js');

    const result = await stopProxy();

    expect(result).toEqual({ wasRunning: true, pid: child.pid });
    expect(alive(child.pid!)).toBe(false);
    expect(fs.existsSync(p.proxyPidFilePath())).toBe(false);
  });

  it('escalates to SIGKILL when the process ignores SIGTERM', async () => {
    const p = await paths();
    const child = await startChild("process.on('SIGTERM',()=>{});setInterval(()=>{},1000);console.log('ready')");
    fs.writeFileSync(p.proxyPidFilePath(), String(child.pid));
    const { stopProxy } = await import('../src/proxy/lifecycle.js');

    const result = await stopProxy();

    expect(result.wasRunning).toBe(true);
    // SIGKILL is sent synchronously; allow the kernel/libuv a moment to reap.
    for (let i = 0; i < 20 && alive(child.pid!); i++) await new Promise((r) => setTimeout(r, 50));
    expect(alive(child.pid!)).toBe(false);
    expect(fs.existsSync(p.proxyPidFilePath())).toBe(false);
  }, 10_000);
});

describe('watchProxyLog', () => {
  it('emits only lines appended after the watch started, one call per line', async () => {
    const p = await paths();
    fs.writeFileSync(p.proxyLogFilePath(), 'old line\n');
    const { watchProxyLog } = await import('../src/proxy/lifecycle.js');
    const seen: string[] = [];
    const watcher = watchProxyLog((l) => seen.push(l));
    try {
      fs.appendFileSync(p.proxyLogFilePath(), 'new one\nnew two\n\n');
      for (let i = 0; i < 40 && seen.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
      expect(seen).toEqual(['new one', 'new two']); // no 'old line', no empty-line callbacks
    } finally {
      watcher.close();
    }
  });
});
