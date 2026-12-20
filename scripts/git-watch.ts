#!/usr/bin/env node
/**
 * tsx-source shim for the git-watch CLI. The implementation (argv
 * contract, usage, loop) lives in `src/git-watch-cli.ts` so `npm run
 * build` also emits a node-runnable `dist/git-watch-cli.js` for
 * container deployments without tsx (see scripts/container-supervisor.sh).
 */

import process from 'node:process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const { runCli } = await import('../src/git-watch-cli.js');
  await runCli(process.argv.slice(2));
}
