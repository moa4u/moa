/**
 * GitHub-sourced auto update ("git watch").
 *
 * Watches the tracked branch on the remote and applies an upstream commit only
 * after it has been proven in a throwaway worktree under the system temp dir.
 * The running process is never touched until every verification step passed,
 * which is what makes "reject the update" real: a broken commit costs one temp
 * worktree and one log file, never a broken deployment.
 *
 * Flow per attempt:
 *   1. `git ls-remote` the tracked branch (no local mutation).
 *   2. `git fetch` that branch and re-read the sha (race guard).
 *   3. refuse when the histories diverged or the tracked tree is dirty.
 *   4. `git worktree add --detach <tmp>/moa-stage-<sha> <sha>` and run the
 *      verification steps there (install, build, typecheck, tests).
 *   5. any failure: remove the worktree, record the rejection, keep running.
 *   6. success: back up the current build output, fast-forward, sync the
 *      verified artifacts, restart, then require a healthy endpoint.
 *   7. unhealthy after restart: reset to the previous commit, restore the
 *      backed-up artifacts and restart again (one rollback, no retry loop).
 *
 * Everything external (process runner, fetch, clock, sleep) is injectable so
 * the whole flow is testable without a real build.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveDataDir } from './core/data-dir.js';

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  run(command: string, args: string[], options?: { cwd?: string; timeoutMs?: number }): Promise<CommandResult>;
}

/** Spawns real child processes without a shell; stdout/stderr are captured. */
export function spawnRunner(): CommandRunner {
  return {
    run(command, args, options = {}) {
      return new Promise<CommandResult>((resolve, reject) => {
        const child = spawn(command, args, {
          cwd: options.cwd,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        const timer = options.timeoutMs
          ? setTimeout(() => child.kill('SIGKILL'), options.timeoutMs)
          : undefined;
        child.stdout?.on('data', (chunk) => (stdout += String(chunk)));
        child.stderr?.on('data', (chunk) => (stderr += String(chunk)));
        child.once('error', (error) => {
          if (timer) clearTimeout(timer);
          reject(error);
        });
        child.once('close', (code) => {
          if (timer) clearTimeout(timer);
          resolve({ code: code ?? -1, stdout, stderr });
        });
      });
    },
  };
}

export type GitWatchDecision =
  | { action: 'idle'; local: string; upstream: string }
  | { action: 'update'; local: string; upstream: string }
  | { action: 'reject'; local: string; upstream: string; reason: string };

/**
 * Pure decision: given both shas, whether the local commit is an ancestor of
 * the upstream one, and whether the tracked tree has local edits.
 */
export function decide(input: {
  local: string;
  upstream: string;
  fastForward: boolean;
  dirty: boolean;
}): GitWatchDecision {
  const { local, upstream } = input;
  if (local === upstream) return { action: 'idle', local, upstream };
  if (!input.fastForward) {
    return {
      action: 'reject',
      local,
      upstream,
      reason: 'local and upstream histories diverged; refusing to rewrite local commits',
    };
  }
  if (input.dirty) {
    return {
      action: 'reject',
      local,
      upstream,
      reason: 'tracked working tree has local changes; commit or stash them first',
    };
  }
  return { action: 'update', local, upstream };
}

/** Reads the sha of one ref out of `git ls-remote` output. */
export function parseLsRemote(stdout: string, ref: string): string | undefined {
  for (const line of stdout.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const [sha, name] = parts;
    if (name === ref && sha && /^[0-9a-f]{40}$/.test(sha)) return sha;
  }
  return undefined;
}

/** `["a","b"]` -> argv; the same contract as the updater's restart command. */
export function parseArgvJson(value: string, flag: string): string[] {  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${flag} must be a JSON argv array, for example ["pm2","restart","moa"]`);
  }
  if (
    !Array.isArray(parsed)
    || parsed.length === 0
    || !parsed.every((item) => typeof item === 'string' && item.length > 0 && !item.includes('\u0000'))
  ) {
    throw new Error(`${flag} must be a non-empty JSON array of non-empty strings`);
  }
  return parsed as string[];
}

/**
 * Filesystem type of the longest mount point containing `target`, parsed from
 * /proc/mounts text. The stage worktree is ~250 MB of node_modules, so a
 * RAM-backed /tmp (common in containers and on this device) must not be used.
 */
export function mountTypeOf(target: string, mounts: string): string | undefined {
  const absolute = path.resolve(target);
  let best: { mount: string; fstype: string } | undefined;
  for (const line of mounts.split('\n')) {
    const [device, rawMount, fstype] = line.trim().split(/\s+/);
    if (!device || !rawMount || !fstype) continue;
    const mount = rawMount.replaceAll('\\040', ' ').replaceAll('\\011', '\t').replaceAll('\\134', '\\');
    const covers = absolute === mount || absolute.startsWith(mount.endsWith('/') ? mount : `${mount}/`);
    if (covers && (!best || mount.length > best.mount.length)) best = { mount, fstype };
  }
  return best?.fstype;
}

/**
 * Picks where the throwaway worktree lives. An explicit --stage-dir always
 * wins (with a warning on tmpfs); otherwise the system temp dir is used unless
 * it is RAM-backed, in which case the data volume hosts the stage.
 */
async function chooseStageRoot(input: {
  explicit?: string;
  dataDir: string;
  output: { log(message: string): void };
}): Promise<string> {
  let mounts = '';
  try {
    mounts = await fs.readFile('/proc/mounts', 'utf8');
  } catch {
    // Not Linux: trust the caller's preference.
  }
  const typeOf = (target: string): string | undefined => (mounts ? mountTypeOf(target, mounts) : undefined);
  if (input.explicit) {
    if (typeOf(input.explicit) === 'tmpfs') {
      input.output.log(`git-watch: ${input.explicit} is tmpfs (RAM-backed); a stage worktree there costs RAM, not disk`);
    }
    return input.explicit;
  }
  const preferred = os.tmpdir();
  if (typeOf(preferred) === 'tmpfs') {
    const fallback = path.join(input.dataDir, 'git-watch', 'stage');
    input.output.log(`git-watch: ${preferred} is tmpfs (RAM-backed); staging in ${fallback} instead`);
    return fallback;
  }
  return preferred;
}

export const DEFAULT_VERIFY_STEPS: readonly (readonly string[])[] = [
  ['npm', 'ci', '--no-audit', '--no-fund'],
  ['npm', 'run', 'build'],
  ['npm', 'run', 'typecheck'],
  ['npx', 'vitest', 'run'],
];

export interface GitWatchAttempt {
  sha: string;
  at: string;
  result: 'verified' | 'applied' | 'rejected' | 'rolled-back';
  reason?: string;
  step?: string;
  log?: string;
}

export interface GitWatchState {
  lastGoodSha?: string;
  lastAttempt?: GitWatchAttempt;
  history: GitWatchAttempt[];
}

export interface GitWatchOptions {
  rootDir: string;
  /** Branch tracked on the remote. Defaults to the checked-out branch. */
  branch?: string;
  /** Remote name. Defaults to `origin`. */
  remote?: string;
  /** Where the throwaway worktree lives. Defaults to the system temp dir. */
  stageRoot?: string;
  /** Verification steps, each an argv. Defaults to install/build/typecheck/vitest. */
  verifySteps?: readonly (readonly string[])[];
  /** Per-step timeout. Defaults to 20 minutes. */
  verifyTimeoutMs?: number;
  /** Apply a verified commit (merge + restart). Defaults to false: verify only. */
  apply?: boolean;
  /** Restart argv, required when `apply` is on. */
  restartCommand?: string[];
  /** Health endpoint polled after a restart. */
  healthUrl?: string;
  healthTimeoutMs?: number;
  healthIntervalMs?: number;
  /** DATA_DIR override; defaults to MOHO_DATA_DIR then `<rootDir>/data`. */
  dataDir?: string;
  /** Detect and decide only: no fetch, no worktree, no commands beyond git reads. */
  dryRun?: boolean;
  /** Minimum free space on the stage volume, in bytes. Defaults to 1 GiB. */
  minFreeBytes?: number;
}

export interface GitWatchDeps {
  runner: CommandRunner;
  fetchImpl: typeof fetch;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  output: { log(message: string): void; error(message: string): void };
}

export type GitWatchResult =
  | { status: 'idle'; local: string; upstream: string }
  | { status: 'skipped'; reason: string }
  | { status: 'rejected'; reason: string; step?: string; log?: string }
  | { status: 'verified'; sha: string }
  | { status: 'applied'; from: string; to: string }
  | { status: 'rolled-back'; from: string; to: string; reason: string };

const LOCK_DIR = '.mohobot-update.lock';
const DEFAULT_HEALTH_URL = 'http://127.0.0.1:3210/health';
const DEFAULT_HEALTH_TIMEOUT_MS = 45_000;
const DEFAULT_HEALTH_INTERVAL_MS = 1_000;

function tail(text: string, lines = 40): string {
  const all = text.trimEnd().split('\n');
  return all.slice(-lines).join('\n');
}

function short(sha: string): string {
  return sha.slice(0, 12);
}

/** Polls a health endpoint until it answers 2xx or the deadline passes. */
export async function waitForHealth(
  url: string,
  options: { timeoutMs: number; intervalMs: number; fetchImpl: typeof fetch; sleep: (ms: number) => Promise<void> },
): Promise<{ healthy: boolean; detail: string }> {
  const deadline = Date.now() + options.timeoutMs;
  let last = 'no response';
  while (Date.now() <= deadline) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(5_000, options.intervalMs + 4_000));
      const response = await options.fetchImpl(url, { signal: controller.signal });
      clearTimeout(timer);
      if (response.ok) return { healthy: true, detail: `HTTP ${response.status}` };
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await options.sleep(options.intervalMs);
  }
  return { healthy: false, detail: `no healthy response within ${options.timeoutMs}ms (last: ${last})` };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function copyTree(source: string, destination: string): Promise<void> {
  await fs.rm(destination, { recursive: true, force: true });
  await fs.cp(source, destination, { recursive: true });
}

async function readLockfile(root: string): Promise<string | undefined> {
  try {
    return await fs.readFile(path.join(root, 'package-lock.json'), 'utf8');
  } catch {
    return undefined;
  }
}

async function readState(file: string): Promise<GitWatchState> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as GitWatchState;
    return { ...parsed, history: Array.isArray(parsed.history) ? parsed.history : [] };
  } catch {
    return { history: [] };
  }
}

async function writeState(file: string, state: GitWatchState): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const trimmed: GitWatchState = { ...state, history: state.history.slice(-20) };
  await fs.writeFile(file, `${JSON.stringify(trimmed, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

async function acquireLock(rootDir: string): Promise<(() => Promise<void>) | undefined> {
  const lockDir = path.join(rootDir, LOCK_DIR);
  try {
    await fs.mkdir(lockDir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
    throw error;
  }
  await fs.writeFile(
    path.join(lockDir, 'owner.json'),
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), tool: 'git-watch' }, null, 2),
    { mode: 0o600 },
  );
  return async () => {
    await fs.rm(lockDir, { recursive: true, force: true });
  };
}

async function freeBytes(target: string): Promise<number> {
  try {
    const stats = await fs.statfs(target);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * One watch attempt: detect, verify in a temp worktree, optionally apply.
 * Never throws for a rejected update; throws only for a broken environment
 * (git missing, no upstream, unreadable state).
 */
export async function runGitWatchOnce(
  options: GitWatchOptions,
  deps: Partial<GitWatchDeps> = {},
): Promise<GitWatchResult> {
  const runner = deps.runner ?? spawnRunner();
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const output = deps.output ?? {
    log: (message: string) => console.log(message),
    error: (message: string) => console.error(message),
  };
  const rootDir = path.resolve(options.rootDir);
  const remote = options.remote ?? 'origin';
  const dataDir = resolveDataDir({ rootDir, dataDir: options.dataDir });
  const stateFile = path.join(dataDir, 'git-watch', 'state.json');
  const logDir = path.join(dataDir, 'git-watch', 'logs');
  const backupDir = path.join(dataDir, 'git-watch', 'previous');
  const stageRoot = await chooseStageRoot({ explicit: options.stageRoot, dataDir, output });
  const healthUrl = options.healthUrl ?? DEFAULT_HEALTH_URL;
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const healthIntervalMs = options.healthIntervalMs ?? DEFAULT_HEALTH_INTERVAL_MS;
  const steps = options.verifySteps ?? DEFAULT_VERIFY_STEPS;
  const verifyTimeoutMs = options.verifyTimeoutMs ?? 20 * 60_000;

  const git = async (args: string[], cwd = rootDir): Promise<CommandResult> => runner.run('git', args, { cwd });
  const mustGit = async (args: string[], cwd = rootDir): Promise<string> => {
    const result = await git(args, cwd);
    if (result.code !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${tail(result.stderr) || `exit ${result.code}`}`);
    }
    return result.stdout.trim();
  };

  const record = async (attempt: GitWatchAttempt, lastGoodSha?: string): Promise<void> => {
    const state = await readState(stateFile);
    const next: GitWatchState = {
      ...(lastGoodSha ?? state.lastGoodSha ? { lastGoodSha: lastGoodSha ?? state.lastGoodSha } : {}),
      lastAttempt: attempt,
      history: [...state.history, attempt],
    };
    await writeState(stateFile, next);
  };

  if ((await git(['rev-parse', '--is-inside-work-tree'])).stdout.trim() !== 'true') {
    throw new Error(`${rootDir} is not a git work tree`);
  }
  const branchResult = options.branch ? undefined : await git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!options.branch && (branchResult?.code !== 0 || !branchResult.stdout.trim())) {
    throw new Error('checkout is in detached HEAD; pass --branch <name>');
  }
  const branch = options.branch ?? branchResult!.stdout.trim();
  const local = await mustGit(['rev-parse', 'HEAD']);

  const lsRemote = await git(['ls-remote', '--heads', remote, `refs/heads/${branch}`]);
  if (lsRemote.code !== 0) {
    throw new Error(`git ls-remote ${remote} failed: ${tail(lsRemote.stderr) || `exit ${lsRemote.code}`}`);
  }
  const parsedUpstream = parseLsRemote(lsRemote.stdout, `refs/heads/${branch}`);
  if (!parsedUpstream) throw new Error(`remote ${remote} has no branch ${branch}`);
  const upstream: string = parsedUpstream;

  if (upstream === local) return { status: 'idle', local, upstream };

  if (options.dryRun) {
    const ancestor = await git(['merge-base', '--is-ancestor', local, upstream]);
    const dirty = (await mustGit(['status', '--porcelain', '--untracked-files=no'])).length > 0;
    const decision = decide({ local, upstream, fastForward: ancestor.code === 0, dirty });
    if (decision.action === 'reject') return { status: 'rejected', reason: decision.reason };
    return { status: 'skipped', reason: `dry run: ${short(local)} -> ${short(upstream)} would be verified` };
  }

  const release = await acquireLock(rootDir);
  if (!release) {
    return { status: 'skipped', reason: `another update holds ${LOCK_DIR}` };
  }

  const stage = path.join(stageRoot, `moa-stage-${upstream.slice(0, 12)}`);
  let stageReady = false;
  try {
    const fetched = await git(['fetch', '--no-tags', remote, `refs/heads/${branch}`]);
    if (fetched.code !== 0) throw new Error(`git fetch failed: ${tail(fetched.stderr) || `exit ${fetched.code}`}`);
    const fetchedSha = await mustGit(['rev-parse', 'FETCH_HEAD']);
    if (fetchedSha !== upstream) {
      return { status: 'skipped', reason: `upstream moved during the attempt (${short(upstream)} -> ${short(fetchedSha)})` };
    }

    const ancestor = await git(['merge-base', '--is-ancestor', local, upstream]);
    const dirty = (await mustGit(['status', '--porcelain', '--untracked-files=no'])).length > 0;
    const decision = decide({ local, upstream, fastForward: ancestor.code === 0, dirty });
    if (decision.action === 'reject') {
      await record({ sha: upstream, at: now().toISOString(), result: 'rejected', reason: decision.reason });
      return { status: 'rejected', reason: decision.reason };
    }

    const free = await freeBytes(stageRoot);
    if (free < (options.minFreeBytes ?? 1024 ** 3)) {
      const reason = `not enough free space in ${stageRoot} (${Math.round(free / 1024 ** 2)} MiB)`;
      await record({ sha: upstream, at: now().toISOString(), result: 'rejected', reason });
      return { status: 'rejected', reason };
    }

    await fs.rm(stage, { recursive: true, force: true });
    const added = await git(['worktree', 'add', '--detach', stage, upstream]);
    if (added.code !== 0) throw new Error(`git worktree add failed: ${tail(added.stderr) || `exit ${added.code}`}`);
    stageReady = true;

    const removeStage = async (): Promise<void> => {
      if (!stageReady) return;
      stageReady = false;
      await git(['worktree', 'remove', '--force', stage]);
      await fs.rm(stage, { recursive: true, force: true });
      await git(['worktree', 'prune']);
    };

    await fs.mkdir(logDir, { recursive: true, mode: 0o700 });
    for (const step of steps) {
      const [command, ...args] = step;
      if (!command) continue;
      const label = step.join(' ');
      output.log(`verify ${short(upstream)}: ${label}`);
      const result = await runner.run(command, args, { cwd: stage, timeoutMs: verifyTimeoutMs });
      if (result.code !== 0) {
        const logFile = path.join(logDir, `${short(upstream)}-${label.replaceAll(/[^a-z0-9]+/gi, '-').slice(0, 40)}.log`);
        await fs.writeFile(logFile, `${label}\n\n${result.stdout}\n${result.stderr}\n`, { encoding: 'utf8', mode: 0o600 });
        await removeStage();
        await record({
          sha: upstream,
          at: now().toISOString(),
          result: 'rejected',
          reason: `${label} failed (exit ${result.code})`,
          step: label,
          log: logFile,
        });
        return { status: 'rejected', reason: `${label} failed (exit ${result.code})`, step: label, log: logFile };
      }
    }

    if (!options.apply) {
      await removeStage();
      await record({ sha: upstream, at: now().toISOString(), result: 'verified', reason: 'verified only; apply is disabled' });
      return { status: 'verified', sha: upstream };
    }

    if (!options.restartCommand || options.restartCommand.length === 0) {
      await removeStage();
      const reason = 'apply requires a restart command';
      await record({ sha: upstream, at: now().toISOString(), result: 'rejected', reason });
      return { status: 'rejected', reason };
    }

    // Re-check the tree right before touching it: the verify window can be
    // minutes long and an editor save must never be merged over.
    if ((await mustGit(['status', '--porcelain', '--untracked-files=no'])).length > 0) {
      await removeStage();
      const reason = 'tracked working tree changed during verification';
      await record({ sha: upstream, at: now().toISOString(), result: 'rejected', reason });
      return { status: 'rejected', reason };
    }

    const lockfileBefore = await readLockfile(rootDir);
    const lockfileAfter = await readLockfile(stage);
    const depsChanged = lockfileBefore !== lockfileAfter;

    await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
    for (const artifact of ['dist', 'webui']) {
      const current = path.join(rootDir, artifact);
      if (await pathExists(current)) await copyTree(current, path.join(backupDir, artifact));
    }

    const merged = await git(['merge', '--ff-only', '--no-edit', upstream]);
    if (merged.code !== 0) {
      await removeStage();
      const reason = `git merge --ff-only failed: ${tail(merged.stderr) || `exit ${merged.code}`}`;
      await record({ sha: upstream, at: now().toISOString(), result: 'rejected', reason });
      return { status: 'rejected', reason };
    }

    if (depsChanged) {
      const install = await runner.run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: rootDir, timeoutMs: verifyTimeoutMs });
      if (install.code !== 0) {
        await git(['reset', '--hard', local]);
        await removeStage();
        const reason = `npm ci after merge failed: ${tail(install.stderr) || `exit ${install.code}`}`;
        await record({ sha: upstream, at: now().toISOString(), result: 'rejected', reason });
        return { status: 'rejected', reason };
      }
    }

    let synced = true;
    for (const artifact of ['dist', 'webui']) {
      const built = path.join(stage, artifact);
      if (!(await pathExists(built))) {
        synced = false;
        continue;
      }
      await copyTree(built, path.join(rootDir, artifact));
    }
    if (!synced) {
      const build = await runner.run('npm', ['run', 'build'], { cwd: rootDir, timeoutMs: verifyTimeoutMs });
      if (build.code !== 0) {
        await git(['reset', '--hard', local]);
        await removeStage();
        const reason = `rebuild after merge failed: ${tail(build.stderr) || `exit ${build.code}`}`;
        await record({ sha: upstream, at: now().toISOString(), result: 'rejected', reason });
        return { status: 'rejected', reason };
      }
    }

    const restart = async (): Promise<CommandResult> => {
      const [command, ...args] = options.restartCommand!;
      return runner.run(command!, args, { cwd: rootDir, timeoutMs: 120_000 });
    };

    const restarted = await restart();
    if (restarted.code !== 0) {
      output.error(`restart command failed (exit ${restarted.code}); rolling back`);
      return await rollback({ reason: `restart failed (exit ${restarted.code})` });
    }

    const health = await waitForHealth(healthUrl, {
      timeoutMs: healthTimeoutMs,
      intervalMs: healthIntervalMs,
      fetchImpl,
      sleep,
    });
    if (!health.healthy) {
      output.error(`health check failed after restart: ${health.detail}; rolling back`);
      return await rollback({ reason: `unhealthy after restart: ${health.detail}` });
    }

    await removeStage();
    await record({ sha: upstream, at: now().toISOString(), result: 'applied' }, upstream);
    return { status: 'applied', from: local, to: upstream };

    async function rollback(input: { reason: string }): Promise<GitWatchResult> {
      await git(['reset', '--hard', local]);
      if (depsChanged) {
        await runner.run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: rootDir, timeoutMs: verifyTimeoutMs });
      }
      for (const artifact of ['dist', 'webui']) {
        const backup = path.join(backupDir, artifact);
        if (await pathExists(backup)) await copyTree(backup, path.join(rootDir, artifact));
      }
      const again = await restart();
      const healthAgain = await waitForHealth(healthUrl, {
        timeoutMs: healthTimeoutMs,
        intervalMs: healthIntervalMs,
        fetchImpl,
        sleep,
      });
      await removeStage();
      const detail = again.code === 0 && healthAgain.healthy
        ? input.reason
        : `${input.reason}; rollback restart ${again.code === 0 ? 'ran' : `failed (exit ${again.code})`} and health is ${healthAgain.healthy ? 'ok' : 'still failing'}`;
      await record({ sha: upstream, at: now().toISOString(), result: 'rolled-back', reason: detail });
      return { status: 'rolled-back', from: local, to: upstream, reason: detail };
    }
  } finally {
    if (stageReady) {
      await git(['worktree', 'remove', '--force', stage]).catch(() => undefined);
      await fs.rm(stage, { recursive: true, force: true }).catch(() => undefined);
    }
    await release();
  }
}

export interface GitWatchLoopOptions extends GitWatchOptions {
  /** Milliseconds between polls. Defaults to 60s. */
  intervalMs?: number;
  /** Stop after the first attempt. */
  once?: boolean;
  /** Called after every attempt; a throwing handler is logged and ignored. */
  onResult?: (result: GitWatchResult) => void;
}

/**
 * Polls forever (or once) and never exits on a failed attempt: a rejected
 * update is an expected outcome, not a crash. Only a broken environment
 * (no git, no upstream) surfaces as an error to the caller.
 */
export async function runGitWatchLoop(options: GitWatchLoopOptions, deps: Partial<GitWatchDeps> = {}): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const output = deps.output ?? {
    log: (message: string) => console.log(message),
    error: (message: string) => console.error(message),
  };
  const intervalMs = options.intervalMs ?? 60_000;
  for (;;) {
    let result: GitWatchResult | undefined;
    try {
      result = await runGitWatchOnce(options, { ...deps, sleep, output });
      if (result.status !== 'idle' || options.once) output.log(`git-watch: ${result.status} ${JSON.stringify(result)}`);
      options.onResult?.(result);
    } catch (error) {
      output.error(`git-watch attempt failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (options.once) return;
    await sleep(intervalMs);
    void result;
  }
}
