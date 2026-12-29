#!/usr/bin/env node

const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.180.0-alpha.5.1\n');
  process.exit(0);
}

if (args.includes('--help')) {
  const hasSandboxAndCd =
    args[0] === 'exec' &&
    args.includes('--sandbox') &&
    args.includes('--cd') &&
    args.includes('resume');
  if (hasSandboxAndCd) {
    process.stdout.write('Usage: codex exec --sandbox <MODE> --cd <DIR> resume [OPTIONS] [SESSION_ID] [PROMPT]\n');
    process.exit(0);
  }
  process.stdout.write('Usage: codex exec [OPTIONS]\n');
  process.exit(0);
}

function getFlagValue(flag) {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return null;
}

function writeFragmented(payloads, onDone) {
  const joined = payloads.map((p) => `${JSON.stringify(p)}\n`).join('');
  const buf = Buffer.from(joined, 'utf8');
  let offset = 0;
  const step = 6;
  const timer = setInterval(() => {
    if (offset >= buf.length) {
      clearInterval(timer);
      onDone();
      return;
    }
    process.stdout.write(buf.subarray(offset, Math.min(buf.length, offset + step)));
    offset += step;
  }, 4);
}

let promptText = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  promptText += chunk;
});
process.stdin.on('end', () => {
  const isResume = args[0] === 'exec' && args.includes('resume');
  const sandboxMode = getFlagValue('--sandbox') ?? 'missing-sandbox';
  const pinnedCd = getFlagValue('--cd') ?? process.cwd();
  const model = getFlagValue('--model') ?? 'gpt-6.3-astra';
  const sessionId = isResume
    ? args[args.length - 2] ?? 'codex_resumed_unknown'
    : 'codex_thread_001';

  if (promptText.includes('SCENARIO:verify_env_scrubbed')) {
    const leaked = [
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'GEMINI_API_KEY',
      'DATABASE_URL',
    ].filter((k) => process.env[k] !== undefined);
    if (leaked.length > 0) {
      process.stderr.write(`ENV_LEAK:${leaked.join(',')}\n`);
      process.exit(99);
      return;
    }
  }

  if (promptText.includes('SCENARIO:hang_timeout')) {
    process.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: sessionId })}\n`);
    setTimeout(() => process.exit(0), 30_000);
    return;
  }

  if (promptText.includes('SCENARIO:malformed_json')) {
    process.stdout.write('{broken_codex_jsonl\n');
    process.exit(0);
    return;
  }

  if (promptText.includes('SCENARIO:unknown_event')) {
    process.stdout.write(`${JSON.stringify({ type: 'unknown.future.event' })}\n`);
    process.exit(0);
    return;
  }

  if (promptText.includes('SCENARIO:protocol_upgrade')) {
    process.stdout.write(
      `${JSON.stringify({ schema_version: 3, type: 'thread.started', thread_id: sessionId })}\n`,
    );
    process.exit(0);
    return;
  }

  if (promptText.includes('SCENARIO:non_zero_exit')) {
    process.stderr.write('Simulated codex failure\n');
    process.exit(17);
    return;
  }

  if (promptText.includes('SCENARIO:turn_failed')) {
    process.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: sessionId })}\n`);
    process.stdout.write(
      `${JSON.stringify({ type: 'turn.failed', error: { message: 'upstream model error' } })}\n`,
    );
    process.exit(1);
    return;
  }

  if (promptText.includes('SCENARIO:incomplete_eof')) {
    process.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: sessionId })}\n`);
    process.stdout.write(
      `${JSON.stringify({ type: 'response.output_text.delta', delta: 'incomplete' })}\n`,
    );
    process.exit(0);
    return;
  }

  if (promptText.includes('SCENARIO:post_terminal')) {
    process.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: sessionId })}\n`);
    process.stdout.write(
      `${JSON.stringify({
        type: 'turn.completed',
        model,
        usage: { input_tokens: 10, output_tokens: 5 },
      })}\n`,
    );
    process.stdout.write(
      `${JSON.stringify({ type: 'response.output_text.delta', delta: 'late frame' })}\n`,
    );
    process.exit(0);
    return;
  }

  const finalText = `Codex[${sandboxMode}] session=${sessionId} cwd=${pinnedCd} 校验通过`;
  const frames = [
    { type: 'thread.started', thread_id: sessionId, model },
    { type: 'turn.started', thread_id: sessionId },
    {
      type: 'item.started',
      item: {
        id: 'cmd_1',
        type: 'command_execution',
        command: 'git status --short',
      },
    },
    {
      type: 'item.completed',
      item: {
        id: 'cmd_1',
        type: 'command_execution',
        command: 'git status --short',
        aggregated_output: 'clean\n',
        exit_code: 0,
        status: 'completed',
      },
    },
    {
      type: 'item.started',
      item: {
        id: 'mcp_1',
        type: 'mcp_tool_call',
        tool: 'read_diff',
        arguments: { target: 'HEAD' },
      },
    },
    {
      type: 'item.completed',
      item: {
        id: 'mcp_1',
        type: 'mcp_tool_call',
        tool: 'read_diff',
        result: { files: 1 },
        status: 'completed',
      },
    },
    {
      type: 'response.output_text.delta',
      delta: `Codex[${sandboxMode}] `,
    },
    {
      type: 'response.output_text.delta',
      delta: `session=${sessionId} cwd=${process.cwd()} 校验通过`,
    },
    {
      type: 'item.completed',
      item: {
        id: 'msg_1',
        type: 'agent_message',
        text: finalText,
      },
    },
    {
      type: 'turn.completed',
      model,
      usage: {
        input_tokens: 210,
        cached_input_tokens: 50,
        output_tokens: 80,
      },
    },
  ];

  if (promptText.includes('SCENARIO:partial_chunks')) {
    writeFragmented(frames, () => process.exit(0));
  } else {
    for (const frame of frames) {
      process.stdout.write(`${JSON.stringify(frame)}\n`);
    }
    process.exit(0);
  }
});
