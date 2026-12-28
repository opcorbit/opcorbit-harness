#!/usr/bin/env node

const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write('grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]\n');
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
  const step = 5;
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
  const model = getFlagValue('--model') ?? getFlagValue('-m') ?? 'grok-4.7';
  const sessionId = getFlagValue('-r') ?? 'grok_sess_001';
  const outputFormat = getFlagValue('--output-format');

  if (!args.includes('-p') || outputFormat !== 'stream-json') {
    process.stderr.write('Expected -p --output-format stream-json\n');
    process.exit(2);
    return;
  }

  if (promptText.includes('SCENARIO:verify_env_scrubbed')) {
    const leaked = [
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'XAI_API_KEY',
      'GROK_API_KEY',
      'DATABASE_URL',
    ].filter((k) => process.env[k] !== undefined);
    if (leaked.length > 0) {
      process.stderr.write(`ENV_LEAK:${leaked.join(',')}\n`);
      process.exit(99);
      return;
    }
  }

  if (promptText.includes('SCENARIO:upstream_forbidden_model')) {
    process.stdout.write(
      `${JSON.stringify({
        type: 'system',
        subtype: 'init',
        session_id: sessionId,
        model: 'claude-opus-5-6',
      })}\n`,
    );
    setTimeout(() => process.exit(0), 5_000);
    return;
  }

  if (promptText.includes('SCENARIO:hang_timeout')) {
    process.stdout.write(
      `${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model })}\n`,
    );
    setTimeout(() => process.exit(0), 30_000);
    return;
  }

  if (promptText.includes('SCENARIO:malformed_json')) {
    process.stdout.write('not-json-at-all\n');
    process.exit(0);
    return;
  }

  if (promptText.includes('SCENARIO:unknown_event')) {
    process.stdout.write(`${JSON.stringify({ type: 'grok_v9_unknown' })}\n`);
    process.exit(0);
    return;
  }

  if (promptText.includes('SCENARIO:protocol_upgrade')) {
    process.stdout.write(
      `${JSON.stringify({ protocol_version: 4, type: 'system', session_id: sessionId, model })}\n`,
    );
    process.exit(0);
    return;
  }

  if (promptText.includes('SCENARIO:non_zero_exit')) {
    process.stderr.write('Simulated grok upstream error\n');
    process.exit(23);
    return;
  }

  if (promptText.includes('SCENARIO:incomplete_eof')) {
    process.stdout.write(
      `${JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model })}\n`,
    );
    process.exit(0);
    return;
  }

  const finalText = `Grok白名单响应(${model}:${sessionId})`;
  const frames = [
    {
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      model,
    },
    {
      type: 'stream_event',
      session_id: sessionId,
      event: {
        type: 'content_block_delta',
        delta: { type: 'thinking_delta', thinking: 'Cross-checking claims...' },
      },
    },
    {
      type: 'tool_call',
      subtype: 'started',
      call_id: 'grok_tc_1',
      session_id: sessionId,
      tool_call: { name: 'search_docs', arguments: { q: 'contract' } },
    },
    {
      type: 'tool_call',
      subtype: 'completed',
      call_id: 'grok_tc_1',
      session_id: sessionId,
      tool_call: { name: 'search_docs', result: { hits: 2 }, is_error: false },
    },
    {
      type: 'stream_event',
      session_id: sessionId,
      event: {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'Grok白名单响应' },
      },
    },
    {
      type: 'text_delta',
      session_id: sessionId,
      delta: `(${model}:${sessionId})`,
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: sessionId,
      model,
      result: finalText,
      usage: { input_tokens: 88, output_tokens: 22 },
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
