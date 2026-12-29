#!/usr/bin/env node
import readline from 'node:readline';

const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write('1.6.4\n');
  process.exit(0);
}

const isAcp = args[0] === 'acp';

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
    const slice = buf.subarray(offset, Math.min(buf.length, offset + step));
    offset += step;
    process.stdout.write(slice);
  }, 4);
}

if (isAcp) {
  const hasStdio = args.includes('--stdio');
  const hasSandbox = args.includes('--sandbox');
  const hasProcessPerSession = args.includes('--process-per-session');
  if (!hasStdio || !hasSandbox || !hasProcessPerSession) {
    process.stderr.write('Missing required ACP flags (--stdio --sandbox --process-per-session)\n');
    process.exit(2);
  }

  const forceDriftV2 = args.includes('drift-v2');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let currentSessionId = 'acp_sess_new_001';
  let currentModel = 'gemini-4-neon';

  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.exit(3);
      return;
    }

    if (msg.method === 'initialize') {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: forceDriftV2 ? 99 : 1,
            agentCapabilities: { streaming: true },
          },
        })}\n`,
      );
      return;
    }

    if (msg.method === 'session/new') {
      currentModel = msg.params?.model ?? currentModel;
      currentSessionId = 'acp_sess_created_101';
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: currentSessionId, model: currentModel },
        })}\n`,
      );
      return;
    }

    if (msg.method === 'session/load') {
      currentModel = msg.params?.model ?? currentModel;
      currentSessionId = msg.params?.sessionId ?? 'acp_sess_loaded_102';
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: currentSessionId, model: currentModel },
        })}\n`,
      );
      return;
    }

    if (msg.method === 'session/cancel') {
      process.exit(0);
      return;
    }

    if (msg.method === 'session/prompt') {
      const promptText = Array.isArray(msg.params?.prompt)
        ? msg.params.prompt.map((p) => p.text ?? '').join('')
        : String(msg.params?.prompt ?? '');

      if (promptText.includes('SCENARIO:hang_timeout')) {
        setTimeout(() => process.exit(0), 30_000);
        return;
      }

      if (promptText.includes('SCENARIO:malformed_json')) {
        process.stdout.write('{broken_acp_json\n');
        return;
      }

      const frames = [
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: currentSessionId,
            update: {
              sessionUpdate: 'agent_thought_chunk',
              content: { type: 'text', text: 'ACP reasoning step.' },
            },
          },
        },
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: currentSessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'acp_tc_1',
              title: 'read_spec',
              rawInput: { path: 'README.md' },
            },
          },
        },
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: currentSessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'acp_tc_1',
              title: 'read_spec',
              status: 'completed',
              rawOutput: { ok: true },
            },
          },
        },
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: currentSessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '你好 ACP ' },
            },
          },
        },
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: currentSessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: `session=${currentSessionId} model=${currentModel}`,
              },
            },
          },
        },
        {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            stopReason: 'end_turn',
            model: currentModel,
            usage: { input_tokens: 33, output_tokens: 17 },
          },
        },
      ];

      if (promptText.includes('SCENARIO:partial_chunks')) {
        writeFragmented(frames, () => {});
      } else {
        for (const frame of frames) {
          process.stdout.write(`${JSON.stringify(frame)}\n`);
        }
      }
    }
  });

  rl.on('close', () => {
    process.exit(0);
  });
} else {
  // stream-json mode
  let stdinBuf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    stdinBuf += chunk;
  });
  process.stdin.on('end', () => {
    let promptText = '';
    try {
      const firstLine = stdinBuf.trim().split('\n')[0] ?? '{}';
      const parsed = JSON.parse(firstLine);
      promptText = parsed?.message?.content ?? '';
    } catch {
      process.stderr.write('Invalid stream-json stdin payload\n');
      process.exit(4);
      return;
    }

    const model = getFlagValue('--model') ?? 'gemini-4-neon';
    const effort = getFlagValue('--effort') ?? 'xhigh';
    const convId = getFlagValue('--conversation') ?? 'agy_conv_fresh_001';

    if (promptText.includes('SCENARIO:verify_env_scrubbed')) {
      const leaked = [
        'OPENAI_API_KEY',
        'ANTHROPIC_API_KEY',
        'GEMINI_API_KEY',
        'XAI_API_KEY',
        'DATABASE_URL',
      ].filter((k) => process.env[k] !== undefined);
      if (leaked.length > 0) {
        process.stderr.write(`ENV_LEAK:${leaked.join(',')}\n`);
        process.exit(99);
        return;
      }
    }

    if (promptText.includes('SCENARIO:hang_timeout')) {
      process.stdout.write(
        `${JSON.stringify({ event: 'session_started', conversation_id: convId, model })}\n`,
      );
      setTimeout(() => process.exit(0), 30_000);
      return;
    }

    if (promptText.includes('SCENARIO:malformed_json')) {
      process.stdout.write('{not valid json\n');
      process.exit(0);
      return;
    }

    if (promptText.includes('SCENARIO:unknown_event')) {
      process.stdout.write(`${JSON.stringify({ event: 'alien_future_event_v9' })}\n`);
      process.exit(0);
      return;
    }

    if (promptText.includes('SCENARIO:protocol_upgrade')) {
      process.stdout.write(
        `${JSON.stringify({ protocol_version: 2, event: 'session_started', conversation_id: convId })}\n`,
      );
      process.exit(0);
      return;
    }

    if (promptText.includes('SCENARIO:non_zero_exit')) {
      process.stderr.write('Simulated agy upstream failure\n');
      process.exit(42);
      return;
    }

    if (promptText.includes('SCENARIO:incomplete_eof')) {
      process.stdout.write(
        `${JSON.stringify({ event: 'session_started', conversation_id: convId, model })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          event: 'step_update',
          step_update: { step_type: 'agent_response', text_delta: 'partial only' },
        })}\n`,
      );
      process.exit(0);
      return;
    }

    if (promptText.includes('SCENARIO:post_terminal')) {
      process.stdout.write(
        `${JSON.stringify({
          event: 'result',
          result: { status: 'SUCCESS', response: 'done', conversation_id: convId, model },
        })}\n`,
      );
      process.stdout.write(
        `${JSON.stringify({
          event: 'step_update',
          step_update: { step_type: 'agent_response', text_delta: 'injected after result' },
        })}\n`,
      );
      process.exit(0);
      return;
    }

    const frames = [
      { event: 'session_started', conversation_id: convId, model },
      {
        event: 'step_update',
        step_update: {
          step_type: 'thinking',
          text_delta: 'Analyzing request...',
          conversation_id: convId,
          model,
        },
      },
      {
        event: 'step_update',
        step_update: {
          step_type: 'tool_call',
          tool_call_id: 'agy_call_1',
          tool_name: 'inspect_files',
          tool_input: { glob: '*.ts' },
          conversation_id: convId,
        },
      },
      {
        event: 'step_update',
        step_update: {
          step_type: 'tool_result',
          tool_call_id: 'agy_call_1',
          tool_name: 'inspect_files',
          tool_output: ['index.ts'],
          is_error: false,
          conversation_id: convId,
        },
      },
      {
        event: 'step_update',
        step_update: {
          step_type: 'agent_response',
          text_delta: '中文分片 ',
          conversation_id: convId,
          model,
        },
      },
      {
        event: 'step_update',
        step_update: {
          step_type: 'agent_response',
          text_delta: `ok(${model}:${effort}:${convId})`,
          conversation_id: convId,
          model,
        },
      },
      {
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: `中文分片 ok(${model}:${effort}:${convId})`,
          conversation_id: convId,
          model,
          duration_seconds: 0.12,
          usage: { input_tokens: 120, output_tokens: 45 },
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
}
