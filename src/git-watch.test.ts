import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  decide,
  parseArgvJson,
  mountTypeOf,
  parseLsRemote,
  runGitWatchOnce,
  waitForHealth,
  type CommandResult,
  type CommandRunner,
  type GitWatchOptions,
} from './git-watch.js';

const LOCAL = 'a'.repeat(40);
const UPSTREAM = 'b'.repeat(40);

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function tempRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'moa-git-watch-'));
  roots.push(root);
  await fs.mkdir(path.join(root, 'dist'), { recursive: true });
  await fs.mkdir(path.join(root, 'webui'), { recursive: true });
  await fs.writeFile(path.join(root, 'dist', 'index.js'), 'old-dist\n');
  await fs.writeFile(path.join(root, 'webui', 'index.html'), 'old-webui\n');
  await fs.writeFile(path.join(root, 'package-lock.json'), '{}\n');
  return root;
}

interface FakeState {
  local?: string;
  upstream?: string;
  ancestor?: boolean;
  dirty?: string;
  stepFailures?: string[];
  health?: boolean;
  restartCode?: number;
  stageFiles?: boolean;
}

function fakeRunner(state: FakeState, calls: string[]): CommandRunner {
  const answer = (command: string, args: string[], cwd?: string): CommandResult => {
    const key = [command, ...args].join(' ');
    calls.push(`${key}${cwd ? ` @${path.basename(cwd)}` : ''}`);
    if (command === 'git') {
      switch (key) {
        case 'git rev-parse --is-inside-work-tree': return { code: 0, stdout: 'true\n', stderr: '' };
        case 'git symbolic-ref --quiet --short HEAD': return { code: 0, stdout: 'main\n', stderr: '' };
        case 'git rev-parse HEAD': return { code: 0, stdout: `${state.local ?? LOCAL}\n`, stderr: '' };
        case `git ls-remote --heads origin refs/heads/main`:
          return { code: 0, stdout: `${state.upstream ?? UPSTREAM}\trefs/heads/main\n`, stderr: '' };
        case 'git fetch --no-tags origin refs/heads/main': return { code: 0, stdout: '', stderr: '' };
        case 'git rev-parse FETCH_HEAD': return { code: 0, stdout: `${state.upstream ?? UPSTREAM}\n`, stderr: '' };
        case `git merge-base --is-ancestor ${state.local ?? LOCAL} ${state.upstream ?? UPSTREAM}`:
          return { code: state.ancestor === false ? 1 : 0, stdout: '', stderr: '' };
        case 'git status --porcelain --untracked-files=no':
          return { code: 0, stdout: state.dirty ?? '', stderr: '' };
        case 'git worktree prune': return { code: 0, stdout: '', stderr: '' };
        default:
          if (key.startsWith('git worktree add --detach ')) return { code: 0, stdout: '', stderr: '' };
          if (key.startsWith('git worktree remove --force ')) return { code: 0, stdout: '', stderr: '' };
          if (key.startsWith('git merge --ff-only --no-edit ')) return { code: 0, stdout: '', stderr: '' };
          if (key.startsWith('git reset --hard ')) return { code: 0, stdout: '', stderr: '' };
          return { code: 99, stdout: '', stderr: `unexpected git: ${key}` };
      }
    }
    if (command === 'npm' || command === 'npx') {
      const label = key;
      if (state.stepFailures?.includes(label)) return { code: 1, stdout: '', stderr: `${label} exploded` };
      return { code: 0, stdout: '', stderr: '' };
    }
    if (command === 'pm2') return { code: state.restartCode ?? 0, stdout: '', stderr: '' };
    return { code: 99, stdout: '', stderr: `unexpected: ${key}` };
  };

  return {
    async run(command, args, options = {}) {
      const result = answer(command, args, options.cwd);
      if (command === 'git' && args[0] === 'worktree' && args[1] === 'add' && state.stageFiles !== false) {
        const stage = args[args.length - 2]!;
        await fs.mkdir(path.join(stage, 'dist'), { recursive: true });
        await fs.mkdir(path.join(stage, 'webui'), { recursive: true });
        await fs.writeFile(path.join(stage, 'dist', 'index.js'), 'new-dist\n');
        await fs.writeFile(path.join(stage, 'webui', 'index.html'), 'new-webui\n');
        await fs.writeFile(path.join(stage, 'package-lock.json'), '{}\n');
      }
      return result;
    },
  };
}

function baseOptions(root: string, extra: Partial<GitWatchOptions> = {}): GitWatchOptions {
  return {
    rootDir: root,
    branch: 'main',
    stageRoot: path.join(root, 'stage'),
    dataDir: path.join(root, 'data'),
    healthUrl: 'http://127.0.0.1:3210/health',
    healthTimeoutMs: 50,
    healthIntervalMs: 5,
    ...extra,
  };
}

function deps(state: FakeState, calls: string[]) {
  return {
    runner: fakeRunner(state, calls),
    fetchImpl: (async () => ({ ok: state.health !== false, status: state.health === false ? 503 : 200 })) as unknown as typeof fetch,
    now: () => new Date('2026-12-20T00:00:00.000Z'),
    sleep: async () => undefined,
    output: { log: vi.fn(), error: vi.fn() },
  };
}

describe('git-watch pure logic', () => {
  it('reads the tracked ref out of ls-remote output', () => {
    const output = `${UPSTREAM}\trefs/heads/main\n${LOCAL}\trefs/heads/other\n`;
    expect(parseLsRemote(output, 'refs/heads/main')).toBe(UPSTREAM);
    expect(parseLsRemote(output, 'refs/heads/missing')).toBeUndefined();
    expect(parseLsRemote('not a sha\trefs/heads/main\n', 'refs/heads/main')).toBeUndefined();
  });

  it('decides idle, update, diverged and dirty', () => {
    expect(decide({ local: LOCAL, upstream: LOCAL, fastForward: true, dirty: false }).action).toBe('idle');
    expect(decide({ local: LOCAL, upstream: UPSTREAM, fastForward: true, dirty: false }).action).toBe('update');
    const diverged = decide({ local: LOCAL, upstream: UPSTREAM, fastForward: false, dirty: false });
    expect(diverged).toMatchObject({ action: 'reject' });
    expect(diverged.action === 'reject' && diverged.reason).toContain('diverged');
    const dirty = decide({ local: LOCAL, upstream: UPSTREAM, fastForward: true, dirty: true });
    expect(dirty).toMatchObject({ action: 'reject' });
    expect(dirty.action === 'reject' && dirty.reason).toContain('local changes');
  });

  it('reads the filesystem type of the containing mount', () => {
    const mounts = [
      '/dev/root / ext4 rw 0 0',
      'tmpfs /tmp tmpfs rw,nosuid 0 0',
      '/dev/vdb /data ext4 rw 0 0',
      'tmpfs /data/tmp tmpfs rw 0 0',
    ].join('\n');
    expect(mountTypeOf('/tmp/stage', mounts)).toBe('tmpfs');
    expect(mountTypeOf('/data/stage', mounts)).toBe('ext4');
    expect(mountTypeOf('/data/tmp/stage', mounts)).toBe('tmpfs');
    expect(mountTypeOf('/', mounts)).toBe('ext4');
    expect(mountTypeOf('/nowhere', mounts)).toBe('ext4'); // everything sits under /
    expect(mountTypeOf('/tmp', '')).toBeUndefined();
  });

  it('accepts JSON argv and rejects shell strings', () => {
    expect(parseArgvJson('["pm2","restart","moa"]', '--restart-command')).toEqual(['pm2', 'restart', 'moa']);
    expect(() => parseArgvJson('pm2 restart moa', '--restart-command')).toThrow('JSON argv');
    expect(() => parseArgvJson('[]', '--restart-command')).toThrow('non-empty');
  });

  it('polls health until it answers or the deadline passes', async () => {
    const ok = await waitForHealth('http://x/health', {
      timeoutMs: 50,
      intervalMs: 5,
      fetchImpl: (async () => ({ ok: true, status: 200 })) as unknown as typeof fetch,
      sleep: async () => undefined,
    });
    expect(ok.healthy).toBe(true);

    const bad = await waitForHealth('http://x/health', {
      timeoutMs: 30,
      intervalMs: 5,
      fetchImpl: (async () => ({ ok: false, status: 503 })) as unknown as typeof fetch,
      sleep: async () => undefined,
    });
    expect(bad.healthy).toBe(false);
    expect(bad.detail).toContain('503');
  });
});

describe('git-watch attempt', () => {
  it('is idle when upstream already matches HEAD', async () => {
    const root = await tempRoot();
    const calls: string[] = [];
    const result = await runGitWatchOnce(baseOptions(root), deps({ local: LOCAL, upstream: LOCAL }, calls));
    expect(result.status).toBe('idle');
    expect(calls.some((call) => call.includes('worktree add'))).toBe(false);
    expect(calls.some((call) => call.includes('merge --ff-only'))).toBe(false);
  });

  it('rejects a diverged history without touching the tree', async () => {
    const root = await tempRoot();
    const calls: string[] = [];
    const result = await runGitWatchOnce(baseOptions(root), deps({ ancestor: false }, calls));
    expect(result).toMatchObject({ status: 'rejected' });
    expect(calls.some((call) => call.includes('worktree add'))).toBe(false);
    expect(calls.some((call) => call.includes('merge --ff-only'))).toBe(false);
  });

  it('rejects a dirty tracked tree', async () => {
    const root = await tempRoot();
    const calls: string[] = [];
    const result = await runGitWatchOnce(baseOptions(root), deps({ dirty: ' M src/index.ts\n' }, calls));
    expect(result).toMatchObject({ status: 'rejected' });
    expect(result.status === 'rejected' && result.reason).toContain('local changes');
  });

  it('verifies in a throwaway worktree and never merges when apply is off', async () => {
    const root = await tempRoot();
    const calls: string[] = [];
    const result = await runGitWatchOnce(baseOptions(root), deps({}, calls));
    expect(result).toMatchObject({ status: 'verified', sha: UPSTREAM });
    expect(calls.some((call) => call.includes('worktree add --detach'))).toBe(true);
    expect(calls.some((call) => call.includes('worktree remove --force'))).toBe(true);
    expect(calls.some((call) => call.includes('merge --ff-only'))).toBe(false);
    const state = JSON.parse(await fs.readFile(path.join(root, 'data', 'git-watch', 'state.json'), 'utf8')) as Record<string, any>;
    expect(state.lastAttempt).toMatchObject({ sha: UPSTREAM, result: 'verified' });
  });

  it('rejects and cleans up when a verification step fails', async () => {
    const root = await tempRoot();
    const calls: string[] = [];
    const result = await runGitWatchOnce(
      baseOptions(root),
      deps({ stepFailures: ['npm run typecheck'] }, calls),
    );
    expect(result).toMatchObject({ status: 'rejected', step: 'npm run typecheck' });
    expect(calls.some((call) => call.includes('worktree remove --force'))).toBe(true);
    expect(calls.some((call) => call.includes('merge --ff-only'))).toBe(false);
    const state = JSON.parse(await fs.readFile(path.join(root, 'data', 'git-watch', 'state.json'), 'utf8')) as Record<string, any>;
    expect(state.lastAttempt).toMatchObject({ result: 'rejected', step: 'npm run typecheck' });
    expect(state.lastAttempt.log).toContain('typecheck');
  });

  it('applies a verified commit: merge, sync artifacts, restart, health', async () => {
    const root = await tempRoot();
    const calls: string[] = [];
    const result = await runGitWatchOnce(
      baseOptions(root, { apply: true, restartCommand: ['pm2', 'restart', 'moa'] }),
      deps({}, calls),
    );
    expect(result).toMatchObject({ status: 'applied', from: LOCAL, to: UPSTREAM });
    expect(calls.some((call) => call.includes(`merge --ff-only --no-edit ${UPSTREAM}`))).toBe(true);
    expect(calls.some((call) => call.startsWith('pm2 restart moa'))).toBe(true);
    expect(await fs.readFile(path.join(root, 'dist', 'index.js'), 'utf8')).toBe('new-dist\n');
    expect(await fs.readFile(path.join(root, 'webui', 'index.html'), 'utf8')).toBe('new-webui\n');
    const state = JSON.parse(await fs.readFile(path.join(root, 'data', 'git-watch', 'state.json'), 'utf8')) as Record<string, any>;
    expect(state.lastGoodSha).toBe(UPSTREAM);
    expect(state.lastAttempt.result).toBe('applied');
    await expect(fs.access(path.join(root, '.mohobot-update.lock'))).rejects.toThrow();
  });

  it('rolls back to the previous commit when the restarted process is unhealthy', async () => {
    const root = await tempRoot();
    const calls: string[] = [];
    const result = await runGitWatchOnce(
      baseOptions(root, { apply: true, restartCommand: ['pm2', 'restart', 'moa'] }),
      deps({ health: false }, calls),
    );
    expect(result).toMatchObject({ status: 'rolled-back', from: LOCAL, to: UPSTREAM });
    expect(calls.some((call) => call.includes(`reset --hard ${LOCAL}`))).toBe(true);
    expect(calls.filter((call) => call.startsWith('pm2 restart moa')).length).toBe(2);
    expect(await fs.readFile(path.join(root, 'dist', 'index.js'), 'utf8')).toBe('old-dist\n');
    const state = JSON.parse(await fs.readFile(path.join(root, 'data', 'git-watch', 'state.json'), 'utf8')) as Record<string, any>;
    expect(state.lastAttempt.result).toBe('rolled-back');
  });

  it('refuses to apply without a restart command', async () => {
    const root = await tempRoot();
    const calls: string[] = [];
    const result = await runGitWatchOnce(baseOptions(root, { apply: true }), deps({}, calls));
    expect(result).toMatchObject({ status: 'rejected' });
    expect(calls.some((call) => call.includes('merge --ff-only'))).toBe(false);
  });

  it('skips while another update holds the lock', async () => {
    const root = await tempRoot();
    await fs.mkdir(path.join(root, '.mohobot-update.lock'));
    const calls: string[] = [];
    const result = await runGitWatchOnce(baseOptions(root), deps({}, calls));
    expect(result).toMatchObject({ status: 'skipped' });
    expect(calls.some((call) => call.includes('worktree add'))).toBe(false);
  });

  it('dry run decides without fetching or staging', async () => {
    const root = await tempRoot();
    const calls: string[] = [];
    const result = await runGitWatchOnce(baseOptions(root, { dryRun: true }), deps({}, calls));
    expect(result).toMatchObject({ status: 'skipped' });
    expect(calls.some((call) => call.includes('fetch'))).toBe(false);
    expect(calls.some((call) => call.includes('worktree'))).toBe(false);
  });
});
