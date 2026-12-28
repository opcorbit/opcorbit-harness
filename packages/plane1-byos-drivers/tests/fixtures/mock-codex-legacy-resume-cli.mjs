#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Fixture simulating an older codex binary whose `exec resume` subcommand
 * does NOT accept `--sandbox` / `--cd` flags. Must cause CodexByosDriver to
 * fail closed with ERR_CODEX_RESUME_SANDBOX_UNSUPPORTED before spawning resume.
 */
const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.120.0\n');
  process.exit(0);
}

if (args.includes('--help') && args.includes('resume') && (args.includes('--sandbox') || args.includes('--cd'))) {
  process.stderr.write('error: unexpected argument \'--sandbox\' found before resume\n');
  process.exit(2);
}

process.stderr.write('LEGACY_RESUME_SHOULD_NEVER_EXECUTE\n');
process.exit(99);
