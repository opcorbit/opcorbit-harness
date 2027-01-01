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
  private decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  private buffer = '';
  private bufferedBytes = 0;
  private lastCodeUnit = 0;

  constructor(options: {
    readonly driverId: ByosDriverId;
    readonly maxLineBytes?: number;
  }) {
    this.driverId = options.driverId;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  }

  push(chunk: Buffer | string): string[] {
    const text = typeof chunk === 'string' ? this.decode() + chunk : this.decode(chunk);
    const lines: string[] = [];

    let offset = 0;
    while (offset < text.length) {
      const newline = text.indexOf('\n', offset);
      const segment = text.slice(offset, newline === -1 ? text.length : newline);
      const lastCodeUnit = segment.length > 0
        ? segment.charCodeAt(segment.length - 1)
        : this.lastCodeUnit;
      const endsWithCr = lastCodeUnit === 13;
      // String chunks can split a surrogate pair. Its combined encoding is two bytes shorter.
      const joinsSurrogates = /[\uDC00-\uDFFF]/.test(segment[0] ?? '') &&
        this.lastCodeUnit >= 0xD800 && this.lastCodeUnit <= 0xDBFF;
      const bytes = this.bufferedBytes + Buffer.byteLength(segment) - (joinsSurrogates ? 2 : 0);
      if (bytes - Number(endsWithCr) > this.maxLineBytes) {
        this.resetAfterError();
        this.throwLineLimit();
      }
      const raw = this.buffer + segment;
      if (newline === -1) {
        this.buffer = raw;
        this.bufferedBytes = bytes;
        this.lastCodeUnit = lastCodeUnit;
        break;
      }

      this.clearBuffer();
      const line = endsWithCr ? raw.slice(0, -1) : raw;
      if (line.trim().length > 0) lines.push(line);
      offset = newline + 1;
    }

    return lines;
  }

  flush(): string[] {
    this.decode();
    const line = this.buffer.endsWith('\r') ? this.buffer.slice(0, -1) : this.buffer;
    this.clearBuffer();
    return line.trim().length > 0 ? [line] : [];
  }

  private decode(chunk?: Buffer): string {
    try {
      return this.decoder.decode(chunk, { stream: chunk !== undefined });
    } catch {
      this.resetAfterError();
      throw new ByosDriverError(
        'ERR_PROTOCOL_MALFORMED_JSON',
        `Invalid UTF-8 from "${this.driverId}" CLI`,
        { driverId: this.driverId, httpStatus: 502 },
      );
    }
  }

  private clearBuffer(): void {
    this.buffer = '';
    this.bufferedBytes = 0;
    this.lastCodeUnit = 0;
  }

  private resetAfterError(): void {
    this.clearBuffer();
    this.decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  }

  private throwLineLimit(): never {
    throw new ByosDriverError(
      'ERR_PROTOCOL_LINE_LIMIT_EXCEEDED',
      `NDJSON/JSON-RPC line from "${this.driverId}" exceeded ${this.maxLineBytes} bytes`,
      { driverId: this.driverId, httpStatus: 502, details: { maxLineBytes: this.maxLineBytes } },
    );
  }
}
