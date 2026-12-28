#!/usr/bin/env node

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('9.9.9\n');
  process.exit(0);
}
process.exit(1);
