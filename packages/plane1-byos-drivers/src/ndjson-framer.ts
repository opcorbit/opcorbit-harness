import { StringDecoder } from 'node:string_decoder';
import { ByosDriverError } from './errors';
import type { ByosDriverId } from './types';

export const DEFAULT_MAX_LINE_BYTES = 512 * 1024; // 512 KiB

/**
 * Incremental UTF-8 line framer supporting arbitrary chunk fragmentation
 * (mid-JSON token splits, mid-UTF8 multibyte splits, CRLF/LF normalization,
 * trailing unterminated frames, and strict line-length caps).
 */
export class NdjsonLineFramer {
  private readonly driverId: ByosDriverId;
  private readonly maxLineBytes: number;
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';

  constructor(options: {
    readonly driverId: ByosDriverId;
    readonly maxLineBytes?: number;
  }) {
    this.driverId = options.driverId;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  }

  push(chunk: Buffer | string): string[] {
    const text =
      typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    if (!text) return [];

    this.buffer += text;
    const lines: string[] = [];

    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      let line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      if (Buffer.byteLength(line, 'utf8') > this.maxLineBytes) {
        throw new ByosDriverError(
          'ERR_PROTOCOL_LINE_LIMIT_EXCEEDED',
          `Single NDJSON/JSON-RPC line from "${this.driverId}" exceeded ${this.maxLineBytes} bytes`,
          {
            driverId: this.driverId,
            httpStatus: 502,
            details: { maxLineBytes: this.maxLineBytes },
          },
        );
      }
      if (line.trim().length > 0) {
        lines.push(line);
      }
      newlineIndex = this.buffer.indexOf('\n');
    }

    if (Buffer.byteLength(this.buffer, 'utf8') > this.maxLineBytes) {
      throw new ByosDriverError(
        'ERR_PROTOCOL_LINE_LIMIT_EXCEEDED',
        `Unterminated frame buffer from "${this.driverId}" exceeded ${this.maxLineBytes} bytes`,
        {
          driverId: this.driverId,
          httpStatus: 502,
          details: { maxLineBytes: this.maxLineBytes },
        },
      );
    }

    return lines;
  }

  flush(): string[] {
    const trailing = this.decoder.end();
    if (trailing) {
      this.buffer += trailing;
    }
    const lines: string[] = [];
    if (this.buffer.trim().length > 0) {
      let remaining = this.buffer;
      if (remaining.endsWith('\r')) {
        remaining = remaining.slice(0, -1);
      }
      if (Buffer.byteLength(remaining, 'utf8') > this.maxLineBytes) {
        throw new ByosDriverError(
          'ERR_PROTOCOL_LINE_LIMIT_EXCEEDED',
          `Trailing frame from "${this.driverId}" exceeded ${this.maxLineBytes} bytes`,
          {
            driverId: this.driverId,
            httpStatus: 502,
            details: { maxLineBytes: this.maxLineBytes },
          },
        );
      }
      lines.push(remaining);
    }
    this.buffer = '';
    return lines;
  }
}
