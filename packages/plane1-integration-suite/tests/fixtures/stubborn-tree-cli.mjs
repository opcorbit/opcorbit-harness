#!/usr/bin/env node
/**
 * Copyright 2026 OpcOrbit Contributors
 * SPDX-License-Identifier: Apache-2.0
 *
 * Real OS subprocess-tree fixture mimicking an agy stream-json CLI that spawns
 * a stubborn SIGTERM-ignoring grandchild process in the same POSIX process group.
 * Used for real C01 / double-Esc <5s zero-orphan kill & session-fence E2E tests.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write('1.6.4\n');
  process.exit(0);
}

// Ignore SIGTERM on this child as well to force SIGTERM -> SIGKILL escalation
process.on('SIGTERM', () => {
  // Intentionally ignored to verify ProcessGroupSupervisor SIGKILL escalation
});

function getFlagValue(flag) {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return null;
}

const requestedModel = getFlagValue('--model') || 'gemini-4-neon';
const resumeSessionId = getFlagValue('--resume');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.once('line', (line) => {
  let promptText = '';
  try {
    const parsed = JSON.parse(line);
    promptText =
      typeof parsed?.content === 'string'
        ? parsed.content
        : typeof parsed?.message?.content === 'string'
          ? parsed.message.content
          : JSON.stringify(parsed);
  } catch {
    promptText = line;
  }

  const sessionId = resumeSessionId || `sess_tree_${process.pid}`;

  // Optional marker proof if a fenced resume ever slipped past the guard
  const markerMatch = promptText.match(/MARKER_FILE:(\S+)/);
  if (markerMatch && markerMatch[1]) {
    fs.writeFileSync(markerMatch[1], `SPAWNED:${sessionId}\n`, 'utf8');
  }

  if (promptText.includes('SCENARIO:spawn_stubborn_tree')) {
    // Spawn a real grandchild that ALSO ignores SIGTERM and stays alive for 60s
    const grandchild = spawn(
      process.execPath,
      [
        '-e',
        'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 60000);',
      ],
      {
        stdio: 'ignore',
        detached: false,
      },
    );

    const initFrame = {
      event: 'session_started',
      conversation_id: sessionId,
      model: requestedModel,
    };
    const pidFrame = {
      event: 'step_update',
      step_update: {
        step_type: 'agent_response',
        text_delta: JSON.stringify({
          childPid: process.pid,
          grandchildPid: grandchild.pid,
        }),
        conversation_id: sessionId,
        model: requestedModel,
      },
    };
    process.stdout.write(`${JSON.stringify(initFrame)}\n${JSON.stringify(pidFrame)}\n`);
    // Stay alive indefinitely until killed by C01 / double-Esc
    setInterval(() => {}, 1000);
    return;
  }

  // Fast normal completion (used for 3p serial mutex tests)
  const delayMatch = promptText.match(/SLEEP_MS:(\d+)/);
  const sleepMs = delayMatch ? Number.parseInt(delayMatch[1], 10) : 20;

  process.stdout.write(
    `${JSON.stringify({
      event: 'session_started',
      conversation_id: sessionId,
      model: requestedModel,
    })}\n`,
  );

  setTimeout(() => {
    process.stdout.write(
      `${JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'agent_response',
          text_delta: `ok:${requestedModel}`,
          conversation_id: sessionId,
          model: requestedModel,
        },
      })}\n${JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: `ok:${requestedModel}`,
          conversation_id: sessionId,
          model: requestedModel,
          duration_seconds: sleepMs / 1000,
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      })}\n`,
    );
    process.exit(0);
  }, sleepMs);
});
