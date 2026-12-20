#!/usr/bin/env node
/**
 * CLI for the GitHub-sourced auto updater (`src/git-watch.ts`).
 *
 * Compiled into `dist/git-watch-cli.js` by `npm run build`, so container
 * runs do not need tsx: `node dist/git-watch-cli.js --once --dry-run`.
 * `scripts/git-watch.ts` stays the tsx-source shim behind
 * `npm run git-watch` and delegates here, keeping one argv contract:
 *
 *   npx tsx scripts/git-watch.ts --once --dry-run
 *   npx tsx scripts/git-watch.ts --apply \
 *     --restart-command='["pm2","restart","moa"]' \
 *     --health-url=http://127.0.0.1:3210/health
 */

import process from 'node:process';
import { DEFAULT_VERIFY_STEPS, parseArgvJson, runGitWatchLoop, type GitWatchLoopOptions } from './git-watch.js';

export function usage(): string {
  return [
    'Usage: npm run git-watch -- [options]',
    '',
    '  --root <dir>                 repository root (default: cwd)',
    '  --branch <name>              branch to track (default: checked-out branch)',
    '  --remote <name>              remote name (default: origin)',
    '  --interval <seconds>         poll interval (default: 60)',
    '  --stage-dir <dir>            where the throwaway worktree lives (default: os tmpdir)',
    '  --apply                      merge + restart a verified commit (default: verify only)',
    '  --restart-command <json>     restart argv, e.g. \'["pm2","restart","moa"]\' (required with --apply)',
    '  --health-url <url>           health endpoint after restart (default: http://127.0.0.1:3210/health)',
    '  --health-timeout-ms <n>      health deadline (default: 45000)',
    '  --data-dir <dir>             DATA_DIR override (default: MOHO_DATA_DIR or <root>/data)',
    '  --steps <json>               verify steps as argv arrays (default: npm ci, build, typecheck, vitest)',
    '  --skip-tests                 drop the vitest step (faster, weaker)',
    '  --verify-timeout-ms <n>      per-step timeout (default: 1200000)',
    '  --min-free <mib>             required free space for the stage worktree (default: 1024)',
    '  --once                       run one attempt and exit',
    '  --dry-run                    detect and decide only: no fetch, no worktree, no commands',
    '  --help                       print this text',
    '',
  ].join('\n');
}

export function parseGitWatchArgs(argv: readonly string[]): GitWatchLoopOptions & { help?: boolean } {
  const options: GitWatchLoopOptions = { rootDir: process.cwd() };
  // pm2 cannot carry a JSON argv array through `args` reliably, so the two
  // settings that need one also read from the environment (ecosystem.config.cjs
  // sets them). A command-line flag always wins.
  const applyFromEnv = (process.env.MOA_GIT_WATCH_APPLY ?? '').trim();
  if (applyFromEnv === '1' || applyFromEnv.toLowerCase() === 'true') options.apply = true;
  const restartFromEnv = (process.env.MOA_GIT_WATCH_RESTART ?? '').trim();
  if (restartFromEnv) options.restartCommand = parseArgvJson(restartFromEnv, 'MOA_GIT_WATCH_RESTART');
  const healthFromEnv = (process.env.MOA_GIT_WATCH_HEALTH_URL ?? '').trim();
  if (healthFromEnv) options.healthUrl = healthFromEnv;
  const intervalFromEnv = (process.env.MOA_GIT_WATCH_INTERVAL ?? '').trim();
  if (intervalFromEnv) options.intervalMs = Number.parseInt(intervalFromEnv, 10) * 1_000;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const value = (): string => {
      const next = argv[++index];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--root') options.rootDir = value();
    else if (arg === '--branch') options.branch = value();
    else if (arg === '--remote') options.remote = value();
    else if (arg === '--interval') options.intervalMs = Number.parseInt(value(), 10) * 1_000;
    else if (arg === '--stage-dir') options.stageRoot = value();
    else if (arg === '--apply') options.apply = true;
    else if (arg === '--restart-command') options.restartCommand = parseArgvJson(value(), '--restart-command');
    else if (arg.startsWith('--restart-command=')) {
      options.restartCommand = parseArgvJson(arg.slice('--restart-command='.length), '--restart-command');
    } else if (arg === '--health-url') options.healthUrl = value();
    else if (arg === '--health-timeout-ms') options.healthTimeoutMs = Number.parseInt(value(), 10);
    else if (arg === '--data-dir') options.dataDir = value();
    else if (arg === '--verify-timeout-ms') options.verifyTimeoutMs = Number.parseInt(value(), 10);
    else if (arg === '--min-free') options.minFreeBytes = Number.parseInt(value(), 10) * 1024 * 1024;
    else if (arg === '--steps') {
      const parsed: unknown = JSON.parse(value());
      if (!Array.isArray(parsed) || !parsed.every((step) => Array.isArray(step) && step.every((part) => typeof part === 'string'))) {
        throw new Error('--steps must be a JSON array of argv arrays');
      }
      options.verifySteps = parsed as string[][];
    } else if (arg === '--skip-tests') {
      options.verifySteps = DEFAULT_VERIFY_STEPS.filter((step) => !step.includes('vitest'));
    } else if (arg === '--once') options.once = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--help' || arg === '-h') return { ...options, help: true };
    else throw new Error(`unknown option: ${arg}`);
  }
  if (options.intervalMs !== undefined && (!Number.isSafeInteger(options.intervalMs) || options.intervalMs < 5_000)) {
    throw new Error('--interval must be at least 5 seconds');
  }
  if (options.apply && (!options.restartCommand || options.restartCommand.length === 0)) {
    throw new Error('--apply requires --restart-command (how should the bot be restarted?)');
  }
  return options;
}

/** Signal-aware CLI entry: parse argv, print help, run the loop. */
export async function runCli(argv: readonly string[]): Promise<void> {
  let options: GitWatchLoopOptions & { help?: boolean };
  try {
    options = parseGitWatchArgs(argv);
  } catch (error) {
    console.error(`git-watch: ${error instanceof Error ? error.message : String(error)}`);
    console.error(usage());
    process.exit(2);
  }
  if (options.help) {
    console.log(usage());
    return;
  }
  const stop = (): void => {
    console.log('git-watch: stopping');
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await runGitWatchLoop(options);
}

if (process.argv[1] && process.argv[1].endsWith('git-watch-cli.js')) {
  await runCli(process.argv.slice(2));
}
