import { createHash, timingSafeEqual } from 'node:crypto';
import {
  RawProviderCaptureSchema,
  type G02InjectionClass,
  type RawProviderCapture,
} from '@contracts/executor-ipc';

export class G02ValidationError extends Error {
  readonly code = 'G02_VALIDATION_FAILED';
  readonly injectionClass: G02InjectionClass;

  constructor(injectionClass: G02InjectionClass, message: string) {
    super(`[G02:${injectionClass}] ${message}`);
    this.name = 'G02ValidationError';
    this.injectionClass = injectionClass;
  }
}

export interface ValidatedToolCallPayload {
  index: number;
  callId: string;
  toolName: string;
  rawArgumentsJson: string;
  parsedArgs: unknown;
  canonicalArgsJson: string;
  canonicalArgsSha256: string;
}

export interface ValidatedRawCaptureResult {
  rawCapture: RawProviderCapture;
  toolCalls: ValidatedToolCallPayload[];
  finishReason: string | null;
}

const MAX_JSON_DEPTH = 64;
const FORBIDDEN_PROTOTYPE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const FORBIDDEN_NESTED_TOOL_SWAP_KEYS = new Set([
  '$tool_override',
  '__tool_swap__',
  'tool_calls',
  'function_call',
]);

export function sha256Hex(data: string | Uint8Array): string {
  const hash = createHash('sha256');
  if (typeof data === 'string') {
    hash.update(data, 'utf8');
  } else {
    hash.update(data);
  }
  return hash.digest('hex');
}

/**
 * Strict RFC 8259 JSON parser executed BEFORE SDK parsing.
 * - Rejects duplicate keys at any object nesting level (`duplicate_keys` / 重复键),
 *   including unicode-escape equivalent keys (e.g. "a" vs "\u0061").
 * - Rejects truncated/malformed JSON (`truncated_payload` / 截断).
 * - Rejects prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
 */
export function parseStrictJson(raw: string | Uint8Array): unknown {
  let text: string;
  if (typeof raw === 'string') {
    text = raw;
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      throw new G02ValidationError(
        'truncated_payload',
        'Invalid or truncated UTF-8 byte sequence in raw JSON payload',
      );
    }
  }

  let pos = 0;
  const len = text.length;

  function skipWs(): void {
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos += 1;
      } else {
        break;
      }
    }
  }

  function parseString(): string {
    if (text.charCodeAt(pos) !== 0x22) {
      throw new G02ValidationError('truncated_payload', 'Expected opening quote for string');
    }
    pos += 1;
    let out = '';
    while (pos < len) {
      const ch = text.charCodeAt(pos);
      if (ch === 0x22) {
        pos += 1;
        return out;
      }
      if (ch < 0x20) {
        throw new G02ValidationError(
          'truncated_payload',
          'Unescaped control character in JSON string',
        );
      }
      if (ch === 0x5c) {
        pos += 1;
        if (pos >= len) {
          throw new G02ValidationError(
            'truncated_payload',
            'Truncated escape sequence in JSON string',
          );
        }
        const esc = text.charCodeAt(pos);
        pos += 1;
        switch (esc) {
          case 0x22:
            out += '"';
            break;
          case 0x5c:
            out += '\\';
            break;
          case 0x2f:
            out += '/';
            break;
          case 0x62:
            out += '\b';
            break;
          case 0x66:
            out += '\f';
            break;
          case 0x6e:
            out += '\n';
            break;
          case 0x72:
            out += '\r';
            break;
          case 0x74:
            out += '\t';
            break;
          case 0x75: {
            if (pos + 4 > len) {
              throw new G02ValidationError(
                'truncated_payload',
                'Truncated unicode escape in JSON string',
              );
            }
            const hex = text.slice(pos, pos + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
              throw new G02ValidationError(
                'truncated_payload',
                `Invalid unicode escape \\u${hex}`,
              );
            }
            out += String.fromCharCode(Number.parseInt(hex, 16));
            pos += 4;
            break;
          }
          default:
            throw new G02ValidationError(
              'truncated_payload',
              `Invalid escape character \\${String.fromCharCode(esc)}`,
            );
        }
      } else {
        out += text[pos];
        pos += 1;
      }
    }
    throw new G02ValidationError(
      'truncated_payload',
      'Unterminated JSON string literal',
    );
  }

  function parseNumber(): number {
    const start = pos;
    if (text.charCodeAt(pos) === 0x2d) pos += 1;
    if (pos >= len) {
      throw new G02ValidationError('truncated_payload', 'Truncated JSON number');
    }
    if (text.charCodeAt(pos) === 0x30) {
      pos += 1;
    } else if (text.charCodeAt(pos) >= 0x31 && text.charCodeAt(pos) <= 0x39) {
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) {
        pos += 1;
      }
    } else {
      throw new G02ValidationError('truncated_payload', 'Invalid JSON number');
    }
    if (pos < len && text.charCodeAt(pos) === 0x2e) {
      pos += 1;
      const fracStart = pos;
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) {
        pos += 1;
      }
      if (pos === fracStart) {
        throw new G02ValidationError(
          'truncated_payload',
          'Truncated fractional digits in JSON number',
        );
      }
    }
    if (pos < len && (text.charCodeAt(pos) === 0x65 || text.charCodeAt(pos) === 0x45)) {
      pos += 1;
      if (pos < len && (text.charCodeAt(pos) === 0x2b || text.charCodeAt(pos) === 0x2d)) {
        pos += 1;
      }
      const expStart = pos;
      while (pos < len && text.charCodeAt(pos) >= 0x30 && text.charCodeAt(pos) <= 0x39) {
        pos += 1;
      }
      if (pos === expStart) {
        throw new G02ValidationError(
          'truncated_payload',
          'Truncated exponent in JSON number',
        );
      }
    }
    const rawNum = text.slice(start, pos);
    const num = Number(rawNum);
    if (!Number.isFinite(num)) {
      throw new G02ValidationError(
        'truncated_payload',
        `Non-finite JSON number: ${rawNum}`,
      );
    }
    return num;
  }

  function parseValue(depth: number): unknown {
    if (depth > MAX_JSON_DEPTH) {
      throw new G02ValidationError(
        'truncated_payload',
        `JSON nesting depth exceeded ${MAX_JSON_DEPTH}`,
      );
    }
    skipWs();
    if (pos >= len) {
      throw new G02ValidationError('truncated_payload', 'Unexpected end of JSON input');
    }
    const ch = text.charCodeAt(pos);
    if (ch === 0x7b) {
      return parseObject(depth + 1);
    }
    if (ch === 0x5b) {
      return parseArray(depth + 1);
    }
    if (ch === 0x22) {
      return parseString();
    }
    if (ch === 0x74) {
      if (text.slice(pos, pos + 4) === 'true') {
        pos += 4;
        return true;
      }
      throw new G02ValidationError('truncated_payload', 'Truncated literal "true"');
    }
    if (ch === 0x66) {
      if (text.slice(pos, pos + 5) === 'false') {
        pos += 5;
        return false;
      }
      throw new G02ValidationError('truncated_payload', 'Truncated literal "false"');
    }
    if (ch === 0x6e) {
      if (text.slice(pos, pos + 4) === 'null') {
        pos += 4;
        return null;
      }
      throw new G02ValidationError('truncated_payload', 'Truncated literal "null"');
    }
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      return parseNumber();
    }
    throw new G02ValidationError(
      'truncated_payload',
      `Unexpected token "${text[pos]}" at offset ${pos}`,
    );
  }

  function parseArray(depth: number): unknown[] {
    pos += 1; // '['
    const arr: unknown[] = [];
    skipWs();
    if (pos >= len) {
      throw new G02ValidationError('truncated_payload', 'Unterminated JSON array');
    }
    if (text.charCodeAt(pos) === 0x5d) {
      pos += 1;
      return arr;
    }
    while (true) {
      arr.push(parseValue(depth));
      skipWs();
      if (pos >= len) {
        throw new G02ValidationError('truncated_payload', 'Unterminated JSON array');
      }
      const ch = text.charCodeAt(pos);
      if (ch === 0x5d) {
        pos += 1;
        return arr;
      }
      if (ch !== 0x2c) {
        throw new G02ValidationError(
          'truncated_payload',
          `Expected "," or "]" in JSON array at offset ${pos}`,
        );
      }
      pos += 1;
    }
  }

  function parseObject(depth: number): Record<string, unknown> {
    pos += 1; // '{'
    const obj: Record<string, unknown> = {};
    const seenKeys = new Set<string>();
    skipWs();
    if (pos >= len) {
      throw new G02ValidationError('truncated_payload', 'Unterminated JSON object');
    }
    if (text.charCodeAt(pos) === 0x7d) {
      pos += 1;
      return obj;
    }
    while (true) {
      skipWs();
      if (pos >= len || text.charCodeAt(pos) !== 0x22) {
        throw new G02ValidationError(
          'truncated_payload',
          `Expected property name string in JSON object at offset ${pos}`,
        );
      }
      const key = parseString();
      if (seenKeys.has(key)) {
        throw new G02ValidationError(
          'duplicate_keys',
          `Duplicate JSON key detected: "${key}"`,
        );
      }
      if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
        throw new G02ValidationError(
          'arg_swap',
          `Forbidden prototype-pollution key detected: "${key}"`,
        );
      }
      seenKeys.add(key);

      skipWs();
      if (pos >= len || text.charCodeAt(pos) !== 0x3a) {
        throw new G02ValidationError(
          'truncated_payload',
          `Expected ":" after key "${key}" at offset ${pos}`,
        );
      }
      pos += 1;
      const val = parseValue(depth);
      Object.defineProperty(obj, key, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });

      skipWs();
      if (pos >= len) {
        throw new G02ValidationError('truncated_payload', 'Unterminated JSON object');
      }
      const ch = text.charCodeAt(pos);
      if (ch === 0x7d) {
        pos += 1;
        return obj;
      }
      if (ch !== 0x2c) {
        throw new G02ValidationError(
          'truncated_payload',
          `Expected "," or "}" in JSON object at offset ${pos}`,
        );
      }
      pos += 1;
    }
  }

  skipWs();
  if (len === 0 || pos >= len) {
    throw new G02ValidationError('truncated_payload', 'Empty JSON payload');
  }
  const value = parseValue(0);
  skipWs();
  if (pos !== len) {
    throw new G02ValidationError(
      'truncated_payload',
      `Unexpected trailing characters after JSON root at offset ${pos}`,
    );
  }
  return value;
}

/**
 * Deterministic canonical JSON serialization (lexicographically sorted object keys).
 * Rejects non-finite numbers, undefined values, functions, symbols, and prototype keys.
 */
export function canonicalizeJson(value: unknown, depth = 0): string {
  if (depth > MAX_JSON_DEPTH) {
    throw new G02ValidationError(
      'truncated_payload',
      `Canonicalization depth exceeded ${MAX_JSON_DEPTH}`,
    );
  }
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new G02ValidationError(
        'arg_swap',
        'Non-finite number is forbidden in canonical tool arguments',
      );
    }
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (t !== 'object') {
    throw new G02ValidationError(
      'arg_swap',
      `Unsupported non-JSON value type "${t}" in canonical tool arguments`,
    );
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalizeJson(item, depth + 1));
    return `[${items.join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pairs: string[] = [];
  for (const key of keys) {
    if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
      throw new G02ValidationError(
        'arg_swap',
        `Forbidden key "${key}" in canonical JSON`,
      );
    }
    const v = record[key];
    if (v === undefined) {
      throw new G02ValidationError(
        'arg_swap',
        `Undefined property "${key}" is ambiguous in canonical tool arguments`,
      );
    }
    pairs.push(`${JSON.stringify(key)}:${canonicalizeJson(v, depth + 1)}`);
  }
  return `{${pairs.join(',')}}`;
}

/**
 * Verifies no nested tool name swap (`nested_tool_swap` / 嵌套换工具) is hidden inside arguments
 * or mismatches the declared / allowed tool name.
 */
export function assertNoNestedToolSwap(params: {
  toolName: string;
  args: unknown;
  expectedToolName?: string;
  allowedToolNames?: readonly string[];
}): void {
  const { toolName, args, expectedToolName, allowedToolNames } = params;
  if (!toolName || typeof toolName !== 'string' || toolName.trim().length === 0) {
    throw new G02ValidationError(
      'nested_tool_swap',
      'Missing or empty tool name',
    );
  }
  if (expectedToolName && toolName !== expectedToolName) {
    throw new G02ValidationError(
      'nested_tool_swap',
      `Tool name mismatch: expected "${expectedToolName}", received "${toolName}"`,
    );
  }
  if (
    allowedToolNames &&
    allowedToolNames.length > 0 &&
    !allowedToolNames.includes(toolName)
  ) {
    throw new G02ValidationError(
      'nested_tool_swap',
      `Tool "${toolName}" is not in allowedToolNames`,
    );
  }

  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_JSON_DEPTH || node === null || typeof node !== 'object') {
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const obj = node as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (FORBIDDEN_NESTED_TOOL_SWAP_KEYS.has(key)) {
        throw new G02ValidationError(
          'nested_tool_swap',
          `Forbidden nested tool envelope key "${key}" detected inside arguments for "${toolName}"`,
        );
      }
      // Detect nested { toolName: 'other_tool' } or { tool: 'other_tool', arguments: ... }
      if (
        (key === 'toolName' || key === 'tool_name') &&
        typeof obj[key] === 'string' &&
        obj[key] !== toolName
      ) {
        throw new G02ValidationError(
          'nested_tool_swap',
          `Nested toolName "${String(obj[key])}" conflicts with declared tool "${toolName}"`,
        );
      }
      if (
        key === 'function' &&
        typeof obj[key] === 'object' &&
        obj[key] !== null &&
        'name' in (obj[key] as Record<string, unknown>) &&
        typeof (obj[key] as Record<string, unknown>).name === 'string' &&
        (obj[key] as Record<string, unknown>).name !== toolName
      ) {
        throw new G02ValidationError(
          'nested_tool_swap',
          `Nested function.name "${String((obj[key] as Record<string, unknown>).name)}" conflicts with declared tool "${toolName}"`,
        );
      }
      walk(obj[key], depth + 1);
    }
  };

  walk(args, 0);
}

/**
 * Constant-time canonical argument digest verification (`arg_swap` / 换参 defense).
 */
export function verifyCanonicalArgsMatch(
  expectedCanonicalSha256: string,
  candidateArgs: unknown,
): string {
  const canonicalJson = canonicalizeJson(candidateArgs);
  const actualSha256 = sha256Hex(canonicalJson);
  const a = Buffer.from(expectedCanonicalSha256, 'utf8');
  const b = Buffer.from(actualSha256, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new G02ValidationError(
      'arg_swap',
      `Canonical arguments digest mismatch (expected ${expectedCanonicalSha256}, got ${actualSha256})`,
    );
  }
  return actualSha256;
}

interface MutableToolCallAccumulator {
  index: number;
  callId: string;
  toolName: string;
  rawArgumentsJson: string;
  headerEstablished: boolean;
}

function validateAndAssembleSseStream(
  rawBytes: Uint8Array,
  options?: {
    expectedToolName?: string;
    allowedToolNames?: readonly string[];
    requireSequenceNumbers?: boolean;
  },
): {
  toolCalls: ValidatedToolCallPayload[];
  finishReason: string | null;
  combinedCanonicalSha256: string;
} {
  const requireSequenceNumbers = options?.requireSequenceNumbers ?? true;
  if (rawBytes.byteLength === 0) {
    throw new G02ValidationError('truncated_payload', 'Empty SSE byte stream');
  }

  let rawText: string;
  try {
    rawText = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
  } catch {
    throw new G02ValidationError(
      'truncated_payload',
      'Invalid or truncated UTF-8 bytes in raw SSE stream',
    );
  }

  const normalized = rawText.replace(/\r\n/g, '\n');
  if (!normalized.endsWith('\n\n') && !normalized.endsWith('[DONE]\n')) {
    throw new G02ValidationError(
      'truncated_payload',
      'SSE stream truncated before terminal event boundary',
    );
  }

  const rawEvents = normalized.split('\n\n');
  let sawDone = false;
  let sawTerminalFinishReason = false;
  let finishReason: string | null = null;
  let lastSeq: number | null = null;
  let highestToolIndex = -1;
  let activeToolIndex = -1;
  const toolMap = new Map<number, MutableToolCallAccumulator>();

  for (const block of rawEvents) {
    const trimmed = block.trim();
    if (trimmed.length === 0) continue;

    if (sawDone) {
      throw new G02ValidationError(
        'out_of_order',
        'Received SSE data frame after terminal [DONE] marker',
      );
    }

    const lines = trimmed.split('\n');
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith(':')) continue; // SSE comment
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;

    const dataPayload = dataLines.join('\n');
    if (dataPayload === '[DONE]') {
      sawDone = true;
      continue;
    }

    const parsed = parseStrictJson(dataPayload);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new G02ValidationError(
        'truncated_payload',
        'SSE chunk root must be a JSON object',
      );
    }
    const chunk = parsed as Record<string, unknown>;

    // Explicit monotonic chunk sequence check (`out_of_order` / 错序) — P2-2: mandatory in formal SSE mode
    const seqField =
      typeof chunk.seq === 'number'
        ? chunk.seq
        : typeof chunk.chunk_index === 'number'
          ? chunk.chunk_index
          : null;
    if (seqField === null) {
      if (requireSequenceNumbers) {
        throw new G02ValidationError(
          'out_of_order',
          'Missing mandatory monotonic SSE sequence number (seq / chunk_index) in formal SSE mode',
        );
      }
    } else {
      if (!Number.isInteger(seqField) || seqField < 0) {
        throw new G02ValidationError(
          'out_of_order',
          `Invalid SSE chunk sequence number: ${String(seqField)}`,
        );
      }
      if (lastSeq !== null && seqField !== lastSeq + 1) {
        throw new G02ValidationError(
          'out_of_order',
          `Out-of-order SSE chunk sequence: expected ${lastSeq + 1}, received ${seqField}`,
        );
      }
      if (lastSeq === null && seqField !== 0 && seqField !== 1) {
        throw new G02ValidationError(
          'out_of_order',
          `SSE stream started at unexpected sequence ${seqField}`,
        );
      }
      lastSeq = seqField;
    }

    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    const firstChoice =
      choices.length > 0 && typeof choices[0] === 'object' && choices[0] !== null
        ? (choices[0] as Record<string, unknown>)
        : null;

    if (firstChoice && typeof firstChoice.finish_reason === 'string') {
      finishReason = firstChoice.finish_reason;
      sawTerminalFinishReason = true;
    }

    const delta =
      firstChoice &&
      typeof firstChoice.delta === 'object' &&
      firstChoice.delta !== null
        ? (firstChoice.delta as Record<string, unknown>)
        : null;

    const deltaToolCalls =
      delta && Array.isArray(delta.tool_calls) ? delta.tool_calls : [];

    for (const tcRaw of deltaToolCalls) {
      if (typeof tcRaw !== 'object' || tcRaw === null || Array.isArray(tcRaw)) {
        throw new G02ValidationError(
          'truncated_payload',
          'Malformed tool_call delta entry',
        );
      }
      const tc = tcRaw as Record<string, unknown>;
      const idx = tc.index;
      if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0) {
        throw new G02ValidationError(
          'out_of_order',
          'Missing or invalid integer tool_call index in SSE delta',
        );
      }

      // Enforce monotonic non-regressing, non-gapping tool call index ordering
      if (idx < activeToolIndex) {
        throw new G02ValidationError(
          'out_of_order',
          `Tool call delta regressed from index ${activeToolIndex} back to ${idx}`,
        );
      }
      if (idx > highestToolIndex + 1) {
        throw new G02ValidationError(
          'out_of_order',
          `Tool call delta skipped index: expected <= ${highestToolIndex + 1}, received ${idx}`,
        );
      }

      activeToolIndex = idx;
      if (idx > highestToolIndex) {
        highestToolIndex = idx;
      }

      let acc = toolMap.get(idx);
      const fn =
        typeof tc.function === 'object' && tc.function !== null
          ? (tc.function as Record<string, unknown>)
          : null;
      const incomingId = typeof tc.id === 'string' ? tc.id : undefined;
      const incomingName =
        fn && typeof fn.name === 'string' ? fn.name : undefined;
      const incomingArgsDelta =
        fn && typeof fn.arguments === 'string' ? fn.arguments : undefined;

      if (!acc) {
        // First delta for this index MUST establish tool header (id + name) before streaming arguments
        if (!incomingName || incomingName.trim().length === 0) {
          throw new G02ValidationError(
            'out_of_order',
            `Received arguments or delta for tool_call index ${idx} before tool name header`,
          );
        }
        acc = {
          index: idx,
          callId: incomingId ?? `call_${idx}`,
          toolName: incomingName,
          rawArgumentsJson: incomingArgsDelta ?? '',
          headerEstablished: true,
        };
        toolMap.set(idx, acc);
      } else {
        if (incomingId && incomingId !== acc.callId) {
          throw new G02ValidationError(
            'out_of_order',
            `Conflicting tool call id at index ${idx}: "${acc.callId}" vs "${incomingId}"`,
          );
        }
        if (incomingName !== undefined && incomingName.length > 0) {
          if (incomingName !== acc.toolName) {
            throw new G02ValidationError(
              'nested_tool_swap',
              `Attempted mid-stream tool name swap at index ${idx}: "${acc.toolName}" -> "${incomingName}"`,
            );
          }
        }
        if (incomingArgsDelta !== undefined) {
          acc.rawArgumentsJson += incomingArgsDelta;
        }
      }
    }
  }

  if (!sawDone && !sawTerminalFinishReason) {
    throw new G02ValidationError(
      'truncated_payload',
      'SSE stream ended without [DONE] or terminal finish_reason',
    );
  }

  const orderedIndices = Array.from(toolMap.keys()).sort((a, b) => a - b);
  const validatedCalls: ValidatedToolCallPayload[] = [];
  for (const idx of orderedIndices) {
    const acc = toolMap.get(idx);
    if (!acc) continue;
    const parsedArgs = parseStrictJson(acc.rawArgumentsJson);
    assertNoNestedToolSwap({
      toolName: acc.toolName,
      args: parsedArgs,
      expectedToolName: options?.expectedToolName,
      allowedToolNames: options?.allowedToolNames,
    });
    const canonicalArgsJson = canonicalizeJson(parsedArgs);
    validatedCalls.push({
      index: acc.index,
      callId: acc.callId,
      toolName: acc.toolName,
      rawArgumentsJson: acc.rawArgumentsJson,
      parsedArgs,
      canonicalArgsJson,
      canonicalArgsSha256: sha256Hex(canonicalArgsJson),
    });
  }

  const combinedCanonicalSha256 =
    validatedCalls.length === 1 && validatedCalls[0]
      ? validatedCalls[0].canonicalArgsSha256
      : sha256Hex(
          canonicalizeJson(
            validatedCalls.map((c) => ({
              callId: c.callId,
              toolName: c.toolName,
              args: c.parsedArgs,
            })),
          ),
        );

  return {
    toolCalls: validatedCalls,
    finishReason,
    combinedCanonicalSha256,
  };
}

/**
 * Mode 1 (`byok_sse_raw_bytes`, US-021):
 * Pre-SDK raw SSE byte buffer capture and strict G02 validation.
 */
export function validateByokSseRawCapture(
  rawBytes: Uint8Array | Buffer,
  options?: {
    expectedToolName?: string;
    allowedToolNames?: readonly string[];
    /** Diagnostic-only opt-out for legacy non-sequenced SSE streams (defaults to false: seq mandatory). */
    legacyDiagnosticAllowMissingSeq?: boolean;
  },
): ValidatedRawCaptureResult {
  const bytes =
    rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  const rawPayloadSha256 = sha256Hex(bytes);
  const assembled = validateAndAssembleSseStream(bytes, {
    expectedToolName: options?.expectedToolName,
    allowedToolNames: options?.allowedToolNames,
    requireSequenceNumbers: !options?.legacyDiagnosticAllowMissingSeq,
  });

  const rawCapture = RawProviderCaptureSchema.parse({
    capturePoint: 'byok_sse_raw_bytes',
    capturedBeforeSdkParse: true,
    rawPayloadSha256,
    rawByteLength: bytes.byteLength,
    canonicalArgsSha256: assembled.combinedCanonicalSha256,
    rejectedInjections: [],
  });

  return {
    rawCapture,
    toolCalls: assembled.toolCalls,
    finishReason: assembled.finishReason,
  };
}

/**
 * Mode 2 (`n1x_vllm_raw_response`, US-024):
 * Pre-SDK raw vLLM payload capture with mandatory server `toolParserBoundary` metadata.
 */
export function validateVllmRawCapture(
  rawBytes: Uint8Array | Buffer,
  options: {
    serverToolParserName: string;
    serverReserializedBoundaryExplicit: boolean;
    format?: 'json' | 'sse';
    expectedToolName?: string;
    allowedToolNames?: readonly string[];
  },
): ValidatedRawCaptureResult {
  if (
    !options.serverToolParserName ||
    options.serverToolParserName.trim().length === 0 ||
    options.serverReserializedBoundaryExplicit !== true
  ) {
    throw new G02ValidationError(
      'stale_reconstruction',
      'N1X vLLM capture requires explicit non-empty serverToolParserName and serverReserializedBoundaryExplicit=true',
    );
  }

  const bytes =
    rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  if (bytes.byteLength === 0) {
    throw new G02ValidationError(
      'truncated_payload',
      'Empty N1X vLLM raw response payload',
    );
  }

  const rawPayloadSha256 = sha256Hex(bytes);

  if (options.format === 'sse') {
    const assembled = validateAndAssembleSseStream(bytes, options);
    const rawCapture = RawProviderCaptureSchema.parse({
      capturePoint: 'n1x_vllm_raw_response',
      capturedBeforeSdkParse: true,
      rawPayloadSha256,
      rawByteLength: bytes.byteLength,
      canonicalArgsSha256: assembled.combinedCanonicalSha256,
      serverToolParserName: options.serverToolParserName.trim(),
      serverReserializedBoundaryExplicit: true,
      rejectedInjections: [],
    });
    return {
      rawCapture,
      toolCalls: assembled.toolCalls,
      finishReason: assembled.finishReason,
    };
  }

  const parsed = parseStrictJson(bytes);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new G02ValidationError(
      'truncated_payload',
      'vLLM raw JSON response must be an object',
    );
  }
  const root = parsed as Record<string, unknown>;
  const choices = Array.isArray(root.choices) ? root.choices : [];
  if (choices.length === 0 || typeof choices[0] !== 'object' || choices[0] === null) {
    throw new G02ValidationError(
      'truncated_payload',
      'vLLM raw response missing choices[0]',
    );
  }
  const firstChoice = choices[0] as Record<string, unknown>;
  const finishReason =
    typeof firstChoice.finish_reason === 'string'
      ? firstChoice.finish_reason
      : null;
  const message =
    typeof firstChoice.message === 'object' && firstChoice.message !== null
      ? (firstChoice.message as Record<string, unknown>)
      : null;

  const rawToolCalls =
    message && Array.isArray(message.tool_calls) ? message.tool_calls : [];

  const validatedCalls: ValidatedToolCallPayload[] = [];
  for (let i = 0; i < rawToolCalls.length; i += 1) {
    const tcRaw = rawToolCalls[i];
    if (typeof tcRaw !== 'object' || tcRaw === null || Array.isArray(tcRaw)) {
      throw new G02ValidationError(
        'truncated_payload',
        `Malformed tool_call entry at index ${i}`,
      );
    }
    const tc = tcRaw as Record<string, unknown>;
    const callId = typeof tc.id === 'string' && tc.id.length > 0 ? tc.id : `vllm_call_${i}`;
    const fn =
      typeof tc.function === 'object' && tc.function !== null
        ? (tc.function as Record<string, unknown>)
        : null;
    const toolName = fn && typeof fn.name === 'string' ? fn.name : '';
    const rawArgsField = fn ? fn.arguments : undefined;

    let rawArgumentsJson: string;
    let parsedArgs: unknown;
    if (typeof rawArgsField === 'string') {
      rawArgumentsJson = rawArgsField;
      parsedArgs = parseStrictJson(rawArgsField);
    } else if (typeof rawArgsField === 'object' && rawArgsField !== null) {
      parsedArgs = rawArgsField;
      rawArgumentsJson = canonicalizeJson(rawArgsField);
    } else {
      throw new G02ValidationError(
        'truncated_payload',
        `Missing tool arguments for vLLM tool_call "${toolName}"`,
      );
    }

    assertNoNestedToolSwap({
      toolName,
      args: parsedArgs,
      expectedToolName: options.expectedToolName,
      allowedToolNames: options.allowedToolNames,
    });

    const canonicalArgsJson = canonicalizeJson(parsedArgs);
    validatedCalls.push({
      index: i,
      callId,
      toolName,
      rawArgumentsJson,
      parsedArgs,
      canonicalArgsJson,
      canonicalArgsSha256: sha256Hex(canonicalArgsJson),
    });
  }

  const combinedCanonicalSha256 =
    validatedCalls.length === 1 && validatedCalls[0]
      ? validatedCalls[0].canonicalArgsSha256
      : sha256Hex(
          canonicalizeJson(
            validatedCalls.map((c) => ({
              callId: c.callId,
              toolName: c.toolName,
              args: c.parsedArgs,
            })),
          ),
        );

  const rawCapture = RawProviderCaptureSchema.parse({
    capturePoint: 'n1x_vllm_raw_response',
    capturedBeforeSdkParse: true,
    rawPayloadSha256,
    rawByteLength: bytes.byteLength,
    canonicalArgsSha256: combinedCanonicalSha256,
    serverToolParserName: options.serverToolParserName.trim(),
    serverReserializedBoundaryExplicit: true,
    rejectedInjections: [],
  });

  return {
    rawCapture,
    toolCalls: validatedCalls,
    finishReason,
  };
}

/**
 * Mode 3 (`gemini_structured_canonical`, P2-3):
 * Formal Gemini structured capture REQUIRES `rawText` alongside structured `args`
 * and verifies that `parseStrictJson(rawText)` produces the exact same canonical
 * SHA-256 digest as `args` (preventing post-SDK normalized bypass).
 */
export function validateGeminiStructuredCapture(input: {
  callId: string;
  toolName: string;
  args: unknown;
  rawText: string;
  expectedToolName?: string;
  allowedToolNames?: readonly string[];
}): ValidatedRawCaptureResult {
  if (typeof input.rawText !== 'string' || input.rawText.trim().length === 0) {
    throw new G02ValidationError(
      'truncated_payload',
      'Formal gemini_structured mode requires non-empty rawText alongside structured args (post-SDK normalized bypass forbidden)',
    );
  }

  const strictParsed = parseStrictJson(input.rawText);
  const rawCanonical = canonicalizeJson(strictParsed);
  const rawCanonicalSha256 = sha256Hex(rawCanonical);
  verifyCanonicalArgsMatch(rawCanonicalSha256, input.args);

  assertNoNestedToolSwap({
    toolName: input.toolName,
    args: strictParsed,
    expectedToolName: input.expectedToolName,
    allowedToolNames: input.allowedToolNames,
  });

  const rawCapture = RawProviderCaptureSchema.parse({
    capturePoint: 'gemini_structured_canonical',
    capturedBeforeSdkParse: true,
    canonicalArgsSha256: rawCanonicalSha256,
    ambiguityValidated: true,
    rejectedInjections: [],
  });

  return {
    rawCapture,
    toolCalls: [
      {
        index: 0,
        callId: input.callId,
        toolName: input.toolName,
        rawArgumentsJson: input.rawText,
        parsedArgs: strictParsed,
        canonicalArgsJson: rawCanonical,
        canonicalArgsSha256: rawCanonicalSha256,
      },
    ],
    finishReason: 'tool_calls',
  };
}
