#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

// If a negative security gate ever fails to block before spawn, this sentinel leaves an
// undeniable file-system proof inside TMPDIR so anti-fake-green tests fail loudly.
const markerDir = process.env.TMPDIR || process.cwd();
const markerFile = path.join(markerDir, 'OPCORBIT_FORBIDDEN_SPAWN_DETECTED.marker');
fs.writeFileSync(markerFile, `FORBIDDEN_SPAWN:${JSON.stringify(process.argv.slice(2))}\n`, 'utf8');
process.stderr.write('FORBIDDEN_SPAWN_SENTINEL_TRIGGERED\n');
process.exit(99);
