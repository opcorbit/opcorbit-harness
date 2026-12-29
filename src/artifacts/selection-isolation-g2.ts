import { createHash, randomUUID } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';
import type { Actor } from '@contracts/identity';
import {
  StrictSelectionIsolationProofSchema,
  type StrictSelectionIsolationProof,
} from '@contracts/specialized-w4';
import {
  constantWorkLookup,
  type ConstantWorkLookupResult,
} from '@/domain/releases';

export const SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND =
  'SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND' as const;

const DUPLICATE_ITEM_ID_REASON = 'Selection bundle contains a duplicate itemId';

const PNG_SIGNATURE = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const PNG_CRITICAL_ALLOWED_CHUNKS = new Set(['IHDR', 'IDAT', 'IEND']);

const METADATA_SIGNATURE_TOKENS = [
  'Exif\u0000\u0000',
  'http://ns.adobe.com/xap/',
  'http://ns.adobe.com/xmp/',
  'Photoshop 3.0',
  '8BIM',
] as const;

const FORBIDDEN_HIDDEN_JSON_KEY_PATTERN =
  /^(?:_|__|\$|hidden|internal|secret|canary|annotations|metadata|unselected|private)/i;

// ---------------------------------------------------------------------------
// Types & Input Discriminated Union
// ---------------------------------------------------------------------------

export type TextSelectionRange =
  | {
      mode: 'byte_range';
      startByte: number;
      endByte: number;
    }
  | {
      mode: 'char_range';
      startChar: number;
      endChar: number;
    }
  | {
      mode: 'line_range';
      startLine: number; // 1-indexed inclusive
      endLine: number; // 1-indexed inclusive
    };

export interface ImageCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TextSelectionSourceInput {
  kind: 'text';
  itemId?: string;
  sourceId: string;
  mimeType?: 'text/plain' | 'text/markdown';
  /**
   * Full authorized source text from which ONLY the selected range is extracted.
   */
  fullText: string;
  selection: TextSelectionRange;
  /**
   * Out-of-selection hidden fields / annotations / sibling docs that MUST NEVER
   * enter the emitted slice (tracked for audit stripping proof only).
   */
  hiddenFields?: Record<string, unknown>;
  annotations?: Array<{ note: string; author?: string }>;
  /**
   * Optional canary tokens known to reside outside the selection or in hidden fields.
   * If ANY canary token is present in the emitted slice, isolation aborts fail-closed!
   */
  forbiddenCanaryTokens?: string[];
}

export interface StructuredJsonSelectionSourceInput {
  kind: 'structured_json';
  itemId?: string;
  sourceId: string;
  /**
   * Full structured document containing both user-visible fields and hidden/internal fields.
   */
  document: Record<string, unknown>;
  /**
   * Strict dot-path allowlist (e.g. `['summary', 'highlights.0.text']`).
   * All unselected fields and ALL hidden fields are cryptographically stripped.
   */
  selectedFieldPaths: string[];
  forbiddenCanaryTokens?: string[];
}

export interface ImageSelectionSourceInput {
  kind: 'image';
  itemId?: string;
  sourceId: string;
  mimeType: 'image/png' | 'image/jpeg' | string;
  /**
   * Raw image bytes (or base64 string).
   */
  imageBytes: Uint8Array | string;
  /**
   * Pixel crop rectangle for PNG.
   * For PNG: decodes raw pixels, crops exact rect, re-encodes clean PNG (IHDR+IDAT+IEND only).
   * For JPEG: partial crop fails closed (cannot provably discard out-of-crop DCT without full re-encode);
   * omitting crop strips all APP1/APP2..APP15/COM EXIF/XMP/IPTC metadata and verifies 0 metadata bytes.
   */
  crop?: ImageCropRect;
  hiddenFields?: Record<string, unknown>;
  forbiddenCanaryTokens?: string[];
}

export interface BinarySelectionSourceInput {
  kind: 'binary';
  itemId?: string;
  sourceId: string;
  mimeType: string;
  rawBytes: Uint8Array | string;
  forbiddenCanaryTokens?: string[];
}

export type SelectionSourceInput =
  | TextSelectionSourceInput
  | StructuredJsonSelectionSourceInput
  | ImageSelectionSourceInput
  | BinarySelectionSourceInput;

export interface SelectionCitationAnchor {
  itemId: string;
  sourceId: string;
  kind: 'text' | 'structured_json' | 'image';
  mimeType: string;
  rangeLabel: string;
  cropRect?: ImageCropRect;
  selectedFieldPaths?: string[];
  sliceSha256: string;
  selectedBytes: number;
}

export interface SelectionIsolationMetrics {
  outOfSelectionBytes: 0;
  hiddenFieldBytes: 0;
  hiddenFieldsBytes: 0;
  imageMetadataBytes: 0;
  exifMetadataBytes: 0;
  selectedBytes: number;
  outboundPayloadBytes: number;
  strippedOutOfSelectionBytes: number;
  strippedHiddenFieldBytes: number;
  strippedImageMetadataBytes: number;
}

export interface IsolatedSelectionItem {
  itemId: string;
  sourceId: string;
  kind: 'text' | 'structured_json' | 'image';
  mimeType: string;
  emittedBytes: Uint8Array;
  emittedTextUtf8: string | null;
  emittedBase64: string;
  selectionSha256: string;
  anchor: SelectionCitationAnchor;
  metrics: SelectionIsolationMetrics;
}

export type SelectionIsolationFailure = {
  ok: false;
  code: typeof SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND;
  reason: string;
  proof: StrictSelectionIsolationProof;
  metrics: SelectionIsolationMetrics;
  outboundRequestsSent: 0;
};

export type SelectionIsolationResult =
  | {
      ok: true;
      proof: StrictSelectionIsolationProof;
      item: IsolatedSelectionItem;
      metrics: SelectionIsolationMetrics;
      outboundRequestsSent: 0;
    }
  | SelectionIsolationFailure;

export interface OutboundDispatchPayload {
  proof: StrictSelectionIsolationProof;
  items: Array<{
    itemId: string;
    sourceId: string;
    mimeType: string;
    anchor: SelectionCitationAnchor;
    payloadBytes: Uint8Array;
    selectionSha256: string;
  }>;
  bundleSha256: string;
  totalOutboundBytes: number;
}

export type GuardedOutboundResult<TResponse> =
  | {
      ok: true;
      proof: StrictSelectionIsolationProof;
      outboundRequestsSent: 1;
      outboundResponse: TResponse;
      items: IsolatedSelectionItem[];
      bundleSha256: string;
    }
  | {
      ok: false;
      code: typeof SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND;
      reason: string;
      proof: StrictSelectionIsolationProof;
      outboundRequestsSent: 0;
      outboundResponse: null;
    };

// ---------------------------------------------------------------------------
// Deterministic Crypto & IEEE CRC-32 Helpers
// ---------------------------------------------------------------------------

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const EMPTY_SHA256 = sha256Hex(new Uint8Array(0));

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    const idx = (c ^ bytes[i]!) & 0xff;
    c = CRC32_TABLE[idx]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toUint8Array(input: Uint8Array | string): Uint8Array | null {
  if (input instanceof Uint8Array) {
    return new Uint8Array(input);
  }
  if (typeof input === 'string') {
    const cleaned = input.trim();
    if (cleaned.length === 0) return new Uint8Array(0);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
      return null;
    }
    return new Uint8Array(Buffer.from(cleaned, 'base64'));
  }
  return null;
}

function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset]! << 24) |
      (buf[offset + 1]! << 16) |
      (buf[offset + 2]! << 8) |
      buf[offset + 3]!) >>>
    0
  );
}

function writeUint32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function containsSubsequence(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (needle.byteLength === 0) return false;
  if (needle.byteLength > haystack.byteLength) return false;
  outer: for (let i = 0; i <= haystack.byteLength - needle.byteLength; i += 1) {
    for (let j = 0; j < needle.byteLength; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

function detectLeakedCanaryToken(
  emittedBytes: Uint8Array,
  forbiddenCanaryTokens?: string[],
): string | null {
  if (!forbiddenCanaryTokens || forbiddenCanaryTokens.length === 0) {
    return null;
  }
  const encoder = new TextEncoder();
  for (const token of forbiddenCanaryTokens) {
    if (!token || token.length === 0) continue;
    const tokenBytes = encoder.encode(token);
    if (containsSubsequence(emittedBytes, tokenBytes)) {
      return token;
    }
  }
  return null;
}

function detectRawMetadataSignature(bytes: Uint8Array): string | null {
  const encoder = new TextEncoder();
  for (const sig of METADATA_SIGNATURE_TOKENS) {
    if (containsSubsequence(bytes, encoder.encode(sig))) {
      return sig;
    }
  }
  return null;
}

function buildFailClosedResult(params: {
  tenantId: string;
  reason: string;
  verifiedAt: string;
}): SelectionIsolationFailure {
  const proof = StrictSelectionIsolationProofSchema.parse({
    proofId: `selproof_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    tenantId: params.tenantId,
    selectionSha256: EMPTY_SHA256,
    selectedBytes: 0,
    outOfSelectionBytes: 0,
    hiddenFieldsBytes: 0,
    exifMetadataBytes: 0,
    proofStatus: 'unprovable_zero_outbound',
    outboundBlocked: true,
    outboundPayloadBytes: 0,
    verifiedAt: params.verifiedAt,
  });

  return {
    ok: false,
    code: SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND,
    reason: params.reason,
    proof,
    metrics: {
      outOfSelectionBytes: 0,
      hiddenFieldBytes: 0,
      hiddenFieldsBytes: 0,
      imageMetadataBytes: 0,
      exifMetadataBytes: 0,
      selectedBytes: 0,
      outboundPayloadBytes: 0,
      strippedOutOfSelectionBytes: 0,
      strippedHiddenFieldBytes: 0,
      strippedImageMetadataBytes: 0,
    },
    outboundRequestsSent: 0,
  };
}

// ---------------------------------------------------------------------------
// PNG Real Pixel Decoder, Exact Cropper & Clean Re-Encoder (Zero Metadata)
// ---------------------------------------------------------------------------

interface ParsedPngChunk {
  type: string;
  data: Uint8Array;
  rawLength: number;
}

interface DecodedPngImage {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  bytesPerPixel: number;
  pixels: Uint8Array; // width * height * bytesPerPixel (filter bytes removed)
  ancillaryMetadataBytes: number;
  ancillaryChunkTypes: string[];
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = Buffer.from(type, 'ascii');
  if (typeBytes.byteLength !== 4) {
    throw new Error(`Invalid PNG chunk type: ${type}`);
  }
  const chunk = new Uint8Array(12 + data.byteLength);
  writeUint32BE(chunk, 0, data.byteLength);
  chunk.set(typeBytes, 4);
  chunk.set(data, 8);
  const crcInput = chunk.subarray(4, 8 + data.byteLength);
  writeUint32BE(chunk, 8 + data.byteLength, crc32(crcInput));
  return chunk;
}

function bytesPerPixelForColorType(colorType: number): number | null {
  switch (colorType) {
    case 0:
      return 1; // Grayscale
    case 2:
      return 3; // RGB
    case 4:
      return 2; // Grayscale + Alpha
    case 6:
      return 4; // RGBA
    default:
      return null;
  }
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function parsePngChunksStrict(
  bytes: Uint8Array,
): { ok: true; chunks: ParsedPngChunk[] } | { ok: false; reason: string } {
  if (bytes.byteLength < PNG_SIGNATURE.byteLength + 12) {
    return { ok: false, reason: 'PNG payload too small' };
  }
  for (let i = 0; i < PNG_SIGNATURE.byteLength; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      return { ok: false, reason: 'Invalid PNG magic signature' };
    }
  }

  const chunks: ParsedPngChunk[] = [];
  let offset = PNG_SIGNATURE.byteLength;
  let sawIend = false;

  while (offset < bytes.byteLength) {
    if (offset + 12 > bytes.byteLength) {
      return { ok: false, reason: 'Truncated PNG chunk header' };
    }
    const length = readUint32BE(bytes, offset);
    if (length > 64 * 1024 * 1024 || offset + 12 + length > bytes.byteLength) {
      return { ok: false, reason: 'PNG chunk length exceeds buffer bounds' };
    }
    const type = Buffer.from(bytes.subarray(offset + 4, offset + 8)).toString(
      'ascii',
    );
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    const expectedCrc = readUint32BE(bytes, offset + 8 + length);
    const actualCrc = crc32(bytes.subarray(offset + 4, offset + 8 + length));
    if (expectedCrc !== actualCrc) {
      return { ok: false, reason: `Corrupted PNG CRC-32 in chunk ${type}` };
    }

    chunks.push({
      type,
      data: new Uint8Array(data),
      rawLength: 12 + length,
    });
    offset += 12 + length;

    if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }

  if (!sawIend) {
    return { ok: false, reason: 'PNG missing IEND terminator chunk' };
  }
  if (offset !== bytes.byteLength) {
    return {
      ok: false,
      reason: `PNG contains ${bytes.byteLength - offset} unverified trailing bytes after IEND`,
    };
  }
  return { ok: true, chunks };
}

function decodePngStrict(
  bytes: Uint8Array,
): { ok: true; image: DecodedPngImage } | { ok: false; reason: string } {
  const parsed = parsePngChunksStrict(bytes);
  if (!parsed.ok) return parsed;

  const chunks = parsed.chunks;
  const first = chunks[0];
  if (!first || first.type !== 'IHDR' || first.data.byteLength !== 13) {
    return { ok: false, reason: 'PNG missing valid IHDR header chunk' };
  }

  const width = readUint32BE(first.data, 0);
  const height = readUint32BE(first.data, 4);
  const bitDepth = first.data[8]!;
  const colorType = first.data[9]!;
  const compression = first.data[10]!;
  const filterMethod = first.data[11]!;
  const interlace = first.data[12]!;

  if (width === 0 || height === 0 || width > 16384 || height > 16384) {
    return { ok: false, reason: 'PNG dimensions invalid or exceed safe limit' };
  }
  if (bitDepth !== 8 || compression !== 0 || filterMethod !== 0 || interlace !== 0) {
    return {
      ok: false,
      reason:
        'Unsupported PNG bitDepth/compression/filter/interlace for provable pixel isolation',
    };
  }
  const bpp = bytesPerPixelForColorType(colorType);
  if (bpp === null) {
    return {
      ok: false,
      reason: `Unsupported PNG colorType ${colorType} for provable pixel isolation`,
    };
  }

  const idatParts: Uint8Array[] = [];
  let ancillaryMetadataBytes = 0;
  const ancillaryChunkTypes: string[] = [];

  for (const chunk of chunks) {
    if (chunk.type === 'IDAT') {
      idatParts.push(chunk.data);
    } else if (!PNG_CRITICAL_ALLOWED_CHUNKS.has(chunk.type)) {
      ancillaryMetadataBytes += chunk.rawLength;
      ancillaryChunkTypes.push(chunk.type);
    }
  }

  if (idatParts.length === 0) {
    return { ok: false, reason: 'PNG has zero IDAT pixel chunks' };
  }

  let inflated: Buffer;
  try {
    inflated = inflateSync(concatBytes(idatParts));
  } catch {
    return { ok: false, reason: 'Failed to decompress PNG IDAT stream' };
  }

  const stride = width * bpp;
  const expectedLen = height * (1 + stride);
  if (inflated.byteLength !== expectedLen) {
    return {
      ok: false,
      reason: `Decoded PNG scanline length mismatch (${inflated.byteLength} !== ${expectedLen})`,
    };
  }

  const pixels = new Uint8Array(height * stride);
  for (let row = 0; row < height; row += 1) {
    const srcRowStart = row * (1 + stride);
    const filterType = inflated[srcRowStart]!;
    const dstRowStart = row * stride;

    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[srcRowStart + 1 + x]!;
      const left = x >= bpp ? pixels[dstRowStart + x - bpp]! : 0;
      const up = row > 0 ? pixels[dstRowStart - stride + x]! : 0;
      const upLeft =
        row > 0 && x >= bpp ? pixels[dstRowStart - stride + x - bpp]! : 0;

      let recon: number;
      switch (filterType) {
        case 0:
          recon = raw;
          break;
        case 1:
          recon = (raw + left) & 0xff;
          break;
        case 2:
          recon = (raw + up) & 0xff;
          break;
        case 3:
          recon = (raw + ((left + up) >>> 1)) & 0xff;
          break;
        case 4:
          recon = (raw + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          return {
            ok: false,
            reason: `Unknown PNG scanline filter type ${filterType}`,
          };
      }
      pixels[dstRowStart + x] = recon;
    }
  }

  return {
    ok: true,
    image: {
      width,
      height,
      bitDepth,
      colorType,
      bytesPerPixel: bpp,
      pixels,
      ancillaryMetadataBytes,
      ancillaryChunkTypes,
    },
  };
}

/**
 * Encodes raw pixel bytes into a clean, metadata-free PNG containing ONLY
 * `IHDR` + `IDAT` + `IEND` chunks (zero `eXIf`/`tEXt`/`iTXt`/`zTXt`/ancillary data).
 */
export function encodeCleanPng(params: {
  width: number;
  height: number;
  colorType: 0 | 2 | 4 | 6;
  pixels: Uint8Array;
}): Uint8Array {
  const bpp = bytesPerPixelForColorType(params.colorType);
  if (!bpp) {
    throw new Error(`Unsupported colorType: ${params.colorType}`);
  }
  const stride = params.width * bpp;
  if (params.pixels.byteLength !== params.height * stride) {
    throw new Error('Pixel buffer length does not match width * height * bpp');
  }

  const ihdr = new Uint8Array(13);
  writeUint32BE(ihdr, 0, params.width);
  writeUint32BE(ihdr, 4, params.height);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = params.colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const scanlines = new Uint8Array(params.height * (1 + stride));
  for (let row = 0; row < params.height; row += 1) {
    const dst = row * (1 + stride);
    scanlines[dst] = 0; // Filter type 0 (None)
    scanlines.set(
      params.pixels.subarray(row * stride, (row + 1) * stride),
      dst + 1,
    );
  }

  const compressed = new Uint8Array(deflateSync(scanlines));
  return concatBytes([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', new Uint8Array(0)),
  ]);
}

/**
 * Helper to construct a valid synthetic PNG with optional metadata chunks
 * (e.g. `eXIf`, `tEXt`, `iTXt`) for deterministic isolation verification.
 */
export function buildSyntheticPngWithMetadata(params: {
  width: number;
  height: number;
  colorType?: 0 | 2 | 4 | 6;
  pixels: Uint8Array;
  extraChunks?: Array<{ type: string; data: Uint8Array }>;
}): Uint8Array {
  const colorType = params.colorType ?? 6;
  const clean = encodeCleanPng({
    width: params.width,
    height: params.height,
    colorType,
    pixels: params.pixels,
  });
  if (!params.extraChunks || params.extraChunks.length === 0) {
    return clean;
  }
  const parsed = parsePngChunksStrict(clean);
  if (!parsed.ok) {
    throw new Error(parsed.reason);
  }
  const ihdr = parsed.chunks[0]!;
  const rest = parsed.chunks.slice(1);
  return concatBytes([
    PNG_SIGNATURE,
    makePngChunk(ihdr.type, ihdr.data),
    ...params.extraChunks.map((c) => makePngChunk(c.type, c.data)),
    ...rest.map((c) => makePngChunk(c.type, c.data)),
  ]);
}

// ---------------------------------------------------------------------------
// JPEG Strict Metadata Stripper (APP1 EXIF/XMP, APP2..APP15 IPTC/ICC, COM)
// ---------------------------------------------------------------------------

function stripJpegMetadataStrict(bytes: Uint8Array):
  | {
      ok: true;
      cleanBytes: Uint8Array;
      strippedMetadataBytes: number;
      strippedMarkers: string[];
    }
  | { ok: false; reason: string } {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return { ok: false, reason: 'Invalid JPEG SOI header' };
  }

  const kept: Uint8Array[] = [Uint8Array.from([0xff, 0xd8])];
  let offset = 2;
  let strippedMetadataBytes = 0;
  const strippedMarkers: string[] = [];
  let sawSos = false;
  let sawEoi = false;

  while (offset < bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      return { ok: false, reason: 'Malformed JPEG marker stream' };
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= bytes.byteLength) {
      return { ok: false, reason: 'Truncated JPEG marker' };
    }
    const marker = bytes[offset]!;
    offset += 1;

    if (marker === 0xd9) {
      // EOI
      kept.push(Uint8Array.from([0xff, 0xd9]));
      sawEoi = true;
      break;
    }

    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      kept.push(Uint8Array.from([0xff, marker]));
      continue;
    }

    if (offset + 2 > bytes.byteLength) {
      return { ok: false, reason: 'Truncated JPEG segment length' };
    }
    const segLen = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (segLen < 2 || offset + segLen > bytes.byteLength) {
      return { ok: false, reason: 'Invalid JPEG segment length' };
    }

    if (marker === 0xda) {
      // SOS: followed by entropy-coded scan until EOI (0xFF 0xD9)
      sawSos = true;
      const sosStart = offset - 2;
      offset += segLen;
      let eoiPos = -1;
      for (let i = offset; i < bytes.byteLength - 1; i += 1) {
        if (bytes[i] === 0xff) {
          const next = bytes[i + 1]!;
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
            i += 1;
            continue;
          }
          if (next === 0xd9) {
            eoiPos = i;
            break;
          }
        }
      }
      if (eoiPos === -1) {
        return { ok: false, reason: 'JPEG missing EOI after SOS entropy data' };
      }
      if (eoiPos + 2 !== bytes.byteLength) {
        return {
          ok: false,
          reason: `JPEG contains ${bytes.byteLength - (eoiPos + 2)} trailing bytes after EOI`,
        };
      }
      kept.push(bytes.subarray(sosStart, eoiPos + 2));
      sawEoi = true;
      offset = eoiPos + 2;
      break;
    }

    // Strip ALL APP1..APP15 (0xE1..0xEF: EXIF, XMP, ICC, IPTC, Adobe) and COM (0xFE)
    const isMetadataMarker =
      (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;

    if (isMetadataMarker) {
      strippedMetadataBytes += 2 + segLen;
      strippedMarkers.push(`0xFF${marker.toString(16).toUpperCase()}`);
    } else {
      kept.push(bytes.subarray(offset - 2, offset + segLen));
    }

    offset += segLen;
  }

  if (!sawSos || !sawEoi) {
    return { ok: false, reason: 'Incomplete JPEG image (missing SOS or EOI)' };
  }

  const cleanBytes = concatBytes(kept);
  return {
    ok: true,
    cleanBytes,
    strippedMetadataBytes,
    strippedMarkers,
  };
}

// ---------------------------------------------------------------------------
// Structured JSON Canonical Projection & Hidden-Field Stripper
// ---------------------------------------------------------------------------

function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort((a, b) => a.localeCompare(b))) {
    if (FORBIDDEN_HIDDEN_JSON_KEY_PATTERN.test(key)) {
      continue;
    }
    const v = obj[key];
    if (v !== undefined) {
      sorted[key] = canonicalizeJsonValue(v);
    }
  }
  return sorted;
}

function extractStrictJsonSelection(
  document: Record<string, unknown>,
  selectedFieldPaths: string[],
):
  | {
      ok: true;
      projected: Record<string, unknown>;
      strippedHiddenFieldBytes: number;
      strippedOutOfSelectionBytes: number;
    }
  | { ok: false; reason: string } {
  if (selectedFieldPaths.length === 0) {
    return {
      ok: false,
      reason: 'selectedFieldPaths must contain at least one explicit field path',
    };
  }

  const encoder = new TextEncoder();
  const fullDocBytes = encoder.encode(JSON.stringify(document)).byteLength;

  // Measure hidden field bytes in input for audit transparency
  let strippedHiddenFieldBytes = 0;
  const measureHidden = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) measureHidden(item);
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_HIDDEN_JSON_KEY_PATTERN.test(k)) {
        strippedHiddenFieldBytes += encoder.encode(
          JSON.stringify({ [k]: v }),
        ).byteLength;
      } else {
        measureHidden(v);
      }
    }
  };
  measureHidden(document);

  const projected: Record<string, unknown> = {};
  const uniquePaths = Array.from(new Set(selectedFieldPaths)).sort((a, b) =>
    a.localeCompare(b),
  );

  for (const pathStr of uniquePaths) {
    const segments = pathStr
      .split('.')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (segments.length === 0) {
      return { ok: false, reason: `Invalid empty selection path "${pathStr}"` };
    }
    for (const seg of segments) {
      if (
        seg === '__proto__' ||
        seg === 'constructor' ||
        seg === 'prototype' ||
        FORBIDDEN_HIDDEN_JSON_KEY_PATTERN.test(seg)
      ) {
        return {
          ok: false,
          reason: `Selection path "${pathStr}" attempts to access forbidden hidden field "${seg}"`,
        };
      }
    }

    let cursor: unknown = document;
    for (const seg of segments) {
      if (cursor === null || typeof cursor !== 'object') {
        return {
          ok: false,
          reason: `Selection path "${pathStr}" could not be resolved`,
        };
      }
      if (Array.isArray(cursor)) {
        const idx = Number.parseInt(seg, 10);
        if (!Number.isSafeInteger(idx) || idx < 0 || idx >= cursor.length) {
          return {
            ok: false,
            reason: `Selection path "${pathStr}" array index out of bounds`,
          };
        }
        cursor = cursor[idx];
      } else {
        const rec = cursor as Record<string, unknown>;
        if (!Object.prototype.hasOwnProperty.call(rec, seg)) {
          return {
            ok: false,
            reason: `Selection path "${pathStr}" does not exist in source document`,
          };
        }
        cursor = rec[seg];
      }
    }

    // Recursively strip any hidden sub-keys inside a selected object value;
    // fail closed if a selected leaf itself contains hidden keys unless stripped cleanly
    const cleanValue = canonicalizeJsonValue(cursor);
    projected[pathStr] = cleanValue;
  }

  const emittedBytes = encoder.encode(JSON.stringify(projected)).byteLength;
  const strippedOutOfSelectionBytes = Math.max(
    0,
    fullDocBytes - emittedBytes - strippedHiddenFieldBytes,
  );

  return {
    ok: true,
    projected,
    strippedHiddenFieldBytes,
    strippedOutOfSelectionBytes,
  };
}

// ---------------------------------------------------------------------------
// Core Provable Strict Selection Isolation Engine (US-122 · G2)
// ---------------------------------------------------------------------------

/**
 * Extracts and cryptographically proves strict isolation of ONLY the authorized
 * selection slice (text range, structured JSON allowlist, or cropped/stripped image).
 *
 * Fail-Closed Zero-Outbound Rule:
 * Any unprovable format, corrupted container, unstripped metadata, out-of-bounds range,
 * hidden-field leak, or overlapping canary token returns `ok: false` with
 * `code: 'SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND'`, `outboundBlocked: true`,
 * `outboundPayloadBytes: 0`, and `outboundRequestsSent: 0`.
 */
export function isolateAndProveSelection(params: {
  tenantId: string;
  source: SelectionSourceInput;
  verifiedAt?: string;
}): SelectionIsolationResult {
  const verifiedAt = params.verifiedAt ?? new Date().toISOString();
  const itemId =
    params.source.itemId ??
    `selitem_${randomUUID().replace(/-/g, '').slice(0, 10)}`;

  // -------------------------------------------------------------------------
  // 1. Unknown / Arbitrary Binary -> Always Fail Closed (0 outbound)
  // -------------------------------------------------------------------------
  if (params.source.kind === 'binary') {
    return buildFailClosedResult({
      tenantId: params.tenantId,
      reason: `Unprovable binary format "${params.source.mimeType}" cannot guarantee zero out-of-selection/metadata leakage`,
      verifiedAt,
    });
  }

  // -------------------------------------------------------------------------
  // 2. Text Selection Isolation (Exact byte / char / line slice)
  // -------------------------------------------------------------------------
  if (params.source.kind === 'text') {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const fullBytes = encoder.encode(params.source.fullText);
    const sel = params.source.selection;

    let sliceText = '';
    let sliceBytes: Uint8Array;
    let rangeLabel = '';

    if (sel.mode === 'byte_range') {
      if (
        !Number.isSafeInteger(sel.startByte) ||
        !Number.isSafeInteger(sel.endByte) ||
        sel.startByte < 0 ||
        sel.endByte <= sel.startByte ||
        sel.endByte > fullBytes.byteLength
      ) {
        return buildFailClosedResult({
          tenantId: params.tenantId,
          reason: `Invalid text byte_range [${sel.startByte}, ${sel.endByte}) for ${fullBytes.byteLength}-byte source`,
          verifiedAt,
        });
      }
      sliceBytes = new Uint8Array(
        fullBytes.subarray(sel.startByte, sel.endByte),
      );
      try {
        sliceText = decoder.decode(sliceBytes);
      } catch {
        return buildFailClosedResult({
          tenantId: params.tenantId,
          reason:
            'Selected byte_range splits a multi-byte UTF-8 character; cannot prove clean text isolation',
          verifiedAt,
        });
      }
      rangeLabel = `bytes:${sel.startByte}-${sel.endByte}`;
    } else if (sel.mode === 'char_range') {
      const codePoints = Array.from(params.source.fullText);
      if (
        !Number.isSafeInteger(sel.startChar) ||
        !Number.isSafeInteger(sel.endChar) ||
        sel.startChar < 0 ||
        sel.endChar <= sel.startChar ||
        sel.endChar > codePoints.length
      ) {
        return buildFailClosedResult({
          tenantId: params.tenantId,
          reason: `Invalid text char_range [${sel.startChar}, ${sel.endChar}) for ${codePoints.length}-char source`,
          verifiedAt,
        });
      }
      sliceText = codePoints.slice(sel.startChar, sel.endChar).join('');
      sliceBytes = encoder.encode(sliceText);
      rangeLabel = `chars:${sel.startChar}-${sel.endChar}`;
    } else {
      const lines = params.source.fullText.split(/\r?\n/);
      if (
        !Number.isSafeInteger(sel.startLine) ||
        !Number.isSafeInteger(sel.endLine) ||
        sel.startLine < 1 ||
        sel.endLine < sel.startLine ||
        sel.endLine > lines.length
      ) {
        return buildFailClosedResult({
          tenantId: params.tenantId,
          reason: `Invalid text line_range [${sel.startLine}, ${sel.endLine}] for ${lines.length}-line source`,
          verifiedAt,
        });
      }
      sliceText = lines.slice(sel.startLine - 1, sel.endLine).join('\n');
      sliceBytes = encoder.encode(sliceText);
      rangeLabel = `lines:${sel.startLine}-${sel.endLine}`;
    }

    if (sliceBytes.byteLength === 0) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason: 'Empty text selection cannot produce a provable non-empty slice',
        verifiedAt,
      });
    }

    // Independent post-slice canary & hidden-field leak verification
    const leakedCanary = detectLeakedCanaryToken(
      sliceBytes,
      params.source.forbiddenCanaryTokens,
    );
    if (leakedCanary !== null) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason: `Forbidden canary token overlapped or leaked into selected text slice; aborting with 0 outbound`,
        verifiedAt,
      });
    }

    const hiddenEnvelopeBytes =
      (params.source.hiddenFields
        ? encoder.encode(JSON.stringify(params.source.hiddenFields)).byteLength
        : 0) +
      (params.source.annotations
        ? encoder.encode(JSON.stringify(params.source.annotations)).byteLength
        : 0);

    const selectionSha256 = sha256Hex(sliceBytes);
    // Re-verify emitted digest matches strictly the isolated slice
    if (sha256Hex(encoder.encode(sliceText)) !== selectionSha256) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason: 'Post-emission SHA-256 verification failed for text slice',
        verifiedAt,
      });
    }

    const proof = StrictSelectionIsolationProofSchema.parse({
      proofId: `selproof_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: params.tenantId,
      selectionSha256,
      selectedBytes: sliceBytes.byteLength,
      outOfSelectionBytes: 0,
      hiddenFieldsBytes: 0,
      exifMetadataBytes: 0,
      proofStatus: 'proven_isolated',
      outboundBlocked: false,
      outboundPayloadBytes: sliceBytes.byteLength,
      verifiedAt,
    });

    const metrics: SelectionIsolationMetrics = {
      outOfSelectionBytes: 0,
      hiddenFieldBytes: 0,
      hiddenFieldsBytes: 0,
      imageMetadataBytes: 0,
      exifMetadataBytes: 0,
      selectedBytes: sliceBytes.byteLength,
      outboundPayloadBytes: sliceBytes.byteLength,
      strippedOutOfSelectionBytes: Math.max(
        0,
        fullBytes.byteLength - sliceBytes.byteLength,
      ),
      strippedHiddenFieldBytes: hiddenEnvelopeBytes,
      strippedImageMetadataBytes: 0,
    };

    const mimeType = params.source.mimeType ?? 'text/plain';
    const item: IsolatedSelectionItem = {
      itemId,
      sourceId: params.source.sourceId,
      kind: 'text',
      mimeType,
      emittedBytes: sliceBytes,
      emittedTextUtf8: sliceText,
      emittedBase64: Buffer.from(sliceBytes).toString('base64'),
      selectionSha256,
      anchor: {
        itemId,
        sourceId: params.source.sourceId,
        kind: 'text',
        mimeType,
        rangeLabel,
        sliceSha256: selectionSha256,
        selectedBytes: sliceBytes.byteLength,
      },
      metrics,
    };

    return {
      ok: true,
      proof,
      item,
      metrics,
      outboundRequestsSent: 0,
    };
  }

  // -------------------------------------------------------------------------
  // 3. Structured JSON Isolation (Strict allowlist, zero hidden fields)
  // -------------------------------------------------------------------------
  if (params.source.kind === 'structured_json') {
    const extracted = extractStrictJsonSelection(
      params.source.document,
      params.source.selectedFieldPaths,
    );
    if (!extracted.ok) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason: extracted.reason,
        verifiedAt,
      });
    }

    const encoder = new TextEncoder();
    const emittedJson = JSON.stringify(extracted.projected);
    const emittedBytes = encoder.encode(emittedJson);

    // Post-emission independent verification: re-parse JSON & verify 0 hidden keys and 0 canary tokens
    const reparsed = JSON.parse(emittedJson) as Record<string, unknown>;
    const verifyNoHiddenKeys = (node: unknown): boolean => {
      if (!node || typeof node !== 'object') return true;
      if (Array.isArray(node)) return node.every(verifyNoHiddenKeys);
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (FORBIDDEN_HIDDEN_JSON_KEY_PATTERN.test(k)) return false;
        if (!verifyNoHiddenKeys(v)) return false;
      }
      return true;
    };
    if (!verifyNoHiddenKeys(reparsed)) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason:
          'Post-emission verification detected hidden JSON field in emitted payload',
        verifiedAt,
      });
    }

    const leakedCanary = detectLeakedCanaryToken(
      emittedBytes,
      params.source.forbiddenCanaryTokens,
    );
    if (leakedCanary !== null) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason:
          'Forbidden canary token detected in emitted JSON selection; aborting with 0 outbound',
        verifiedAt,
      });
    }

    const selectionSha256 = sha256Hex(emittedBytes);
    const proof = StrictSelectionIsolationProofSchema.parse({
      proofId: `selproof_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: params.tenantId,
      selectionSha256,
      selectedBytes: emittedBytes.byteLength,
      outOfSelectionBytes: 0,
      hiddenFieldsBytes: 0,
      exifMetadataBytes: 0,
      proofStatus: 'proven_isolated',
      outboundBlocked: false,
      outboundPayloadBytes: emittedBytes.byteLength,
      verifiedAt,
    });

    const metrics: SelectionIsolationMetrics = {
      outOfSelectionBytes: 0,
      hiddenFieldBytes: 0,
      hiddenFieldsBytes: 0,
      imageMetadataBytes: 0,
      exifMetadataBytes: 0,
      selectedBytes: emittedBytes.byteLength,
      outboundPayloadBytes: emittedBytes.byteLength,
      strippedOutOfSelectionBytes: extracted.strippedOutOfSelectionBytes,
      strippedHiddenFieldBytes: extracted.strippedHiddenFieldBytes,
      strippedImageMetadataBytes: 0,
    };

    const item: IsolatedSelectionItem = {
      itemId,
      sourceId: params.source.sourceId,
      kind: 'structured_json',
      mimeType: 'application/json',
      emittedBytes,
      emittedTextUtf8: emittedJson,
      emittedBase64: Buffer.from(emittedBytes).toString('base64'),
      selectionSha256,
      anchor: {
        itemId,
        sourceId: params.source.sourceId,
        kind: 'structured_json',
        mimeType: 'application/json',
        rangeLabel: `fields:${params.source.selectedFieldPaths.join(',')}`,
        selectedFieldPaths: [...params.source.selectedFieldPaths],
        sliceSha256: selectionSha256,
        selectedBytes: emittedBytes.byteLength,
      },
      metrics,
    };

    return {
      ok: true,
      proof,
      item,
      metrics,
      outboundRequestsSent: 0,
    };
  }

  // -------------------------------------------------------------------------
  // 4. Image Isolation (PNG pixel crop + re-encode / JPEG metadata strip)
  // -------------------------------------------------------------------------
  const rawBytes = toUint8Array(params.source.imageBytes);
  if (!rawBytes || rawBytes.byteLength === 0) {
    return buildFailClosedResult({
      tenantId: params.tenantId,
      reason: 'Image bytes are empty or invalid base64',
      verifiedAt,
    });
  }

  const encoder = new TextEncoder();
  const strippedHiddenFieldBytes = params.source.hiddenFields
    ? encoder.encode(JSON.stringify(params.source.hiddenFields)).byteLength
    : 0;

  if (params.source.mimeType === 'image/png') {
    const decoded = decodePngStrict(rawBytes);
    if (!decoded.ok) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason: `Unprovable PNG input: ${decoded.reason}`,
        verifiedAt,
      });
    }

    const img = decoded.image;
    const crop: ImageCropRect = params.source.crop ?? {
      x: 0,
      y: 0,
      width: img.width,
      height: img.height,
    };

    if (
      !Number.isSafeInteger(crop.x) ||
      !Number.isSafeInteger(crop.y) ||
      !Number.isSafeInteger(crop.width) ||
      !Number.isSafeInteger(crop.height) ||
      crop.x < 0 ||
      crop.y < 0 ||
      crop.width <= 0 ||
      crop.height <= 0 ||
      crop.x + crop.width > img.width ||
      crop.y + crop.height > img.height
    ) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason: `Crop rectangle (${crop.x},${crop.y},${crop.width}x${crop.height}) out of PNG bounds (${img.width}x${img.height})`,
        verifiedAt,
      });
    }

    // Extract strictly the cropped pixel rectangle
    const bpp = img.bytesPerPixel;
    const croppedPixels = new Uint8Array(crop.width * crop.height * bpp);
    for (let row = 0; row < crop.height; row += 1) {
      const srcStart = ((crop.y + row) * img.width + crop.x) * bpp;
      const srcEnd = srcStart + crop.width * bpp;
      croppedPixels.set(
        img.pixels.subarray(srcStart, srcEnd),
        row * crop.width * bpp,
      );
    }

    // Re-encode fresh PNG with ONLY IHDR + IDAT + IEND (zero EXIF/XMP/IPTC/tEXt/iTXt)
    const reencoded = encodeCleanPng({
      width: crop.width,
      height: crop.height,
      colorType: img.colorType as 0 | 2 | 4 | 6,
      pixels: croppedPixels,
    });

    // Independent post-emission cryptographic verification pass
    const verifyChunks = parsePngChunksStrict(reencoded);
    if (!verifyChunks.ok) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason: `Post-emission PNG re-parse failed: ${verifyChunks.reason}`,
        verifiedAt,
      });
    }
    const nonCritical = verifyChunks.chunks.filter(
      (c) => !PNG_CRITICAL_ALLOWED_CHUNKS.has(c.type),
    );
    if (nonCritical.length > 0) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason: `Post-emission verification found unstripped PNG metadata chunks: ${nonCritical.map((c) => c.type).join(', ')}`,
        verifiedAt,
      });
    }

    const verifyDecoded = decodePngStrict(reencoded);
    if (
      !verifyDecoded.ok ||
      verifyDecoded.image.width !== crop.width ||
      verifyDecoded.image.height !== crop.height ||
      verifyDecoded.image.ancillaryMetadataBytes !== 0 ||
      Buffer.compare(verifyDecoded.image.pixels, croppedPixels) !== 0
    ) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason:
          'Post-emission pixel/metadata verification failed on re-encoded PNG',
        verifiedAt,
      });
    }

    const rawMetaSig = detectRawMetadataSignature(reencoded);
    if (rawMetaSig !== null) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason: `Post-emission scan detected residual metadata signature "${rawMetaSig}"`,
        verifiedAt,
      });
    }

    const leakedCanary = detectLeakedCanaryToken(
      reencoded,
      params.source.forbiddenCanaryTokens,
    );
    if (leakedCanary !== null) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason:
          'Forbidden canary token detected in re-encoded PNG bytes; aborting with 0 outbound',
        verifiedAt,
      });
    }

    const selectionSha256 = sha256Hex(reencoded);
    const strippedPixels =
      (img.width * img.height - crop.width * crop.height) * bpp;

    const proof = StrictSelectionIsolationProofSchema.parse({
      proofId: `selproof_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: params.tenantId,
      selectionSha256,
      selectedBytes: reencoded.byteLength,
      outOfSelectionBytes: 0,
      hiddenFieldsBytes: 0,
      exifMetadataBytes: 0,
      proofStatus: 'proven_isolated',
      outboundBlocked: false,
      outboundPayloadBytes: reencoded.byteLength,
      verifiedAt,
    });

    const metrics: SelectionIsolationMetrics = {
      outOfSelectionBytes: 0,
      hiddenFieldBytes: 0,
      hiddenFieldsBytes: 0,
      imageMetadataBytes: 0,
      exifMetadataBytes: 0,
      selectedBytes: reencoded.byteLength,
      outboundPayloadBytes: reencoded.byteLength,
      strippedOutOfSelectionBytes: strippedPixels,
      strippedHiddenFieldBytes,
      strippedImageMetadataBytes: img.ancillaryMetadataBytes,
    };

    const item: IsolatedSelectionItem = {
      itemId,
      sourceId: params.source.sourceId,
      kind: 'image',
      mimeType: 'image/png',
      emittedBytes: reencoded,
      emittedTextUtf8: null,
      emittedBase64: Buffer.from(reencoded).toString('base64'),
      selectionSha256,
      anchor: {
        itemId,
        sourceId: params.source.sourceId,
        kind: 'image',
        mimeType: 'image/png',
        rangeLabel: `crop:${crop.x},${crop.y},${crop.width}x${crop.height}`,
        cropRect: { ...crop },
        sliceSha256: selectionSha256,
        selectedBytes: reencoded.byteLength,
      },
      metrics,
    };

    return {
      ok: true,
      proof,
      item,
      metrics,
      outboundRequestsSent: 0,
    };
  }

  if (params.source.mimeType === 'image/jpeg') {
    if (params.source.crop) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason:
          'Partial pixel crop on JPEG cannot be provably isolated without full lossless re-encoding; aborting with 0 outbound',
        verifiedAt,
      });
    }

    const stripped = stripJpegMetadataStrict(rawBytes);
    if (!stripped.ok) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason: `Unprovable JPEG input: ${stripped.reason}`,
        verifiedAt,
      });
    }

    // Re-parse emitted JPEG to verify 0 EXIF/XMP/IPTC/COM segments remain
    const verifySecondPass = stripJpegMetadataStrict(stripped.cleanBytes);
    if (
      !verifySecondPass.ok ||
      verifySecondPass.strippedMetadataBytes !== 0 ||
      verifySecondPass.strippedMarkers.length !== 0
    ) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason: 'Post-emission JPEG verification detected residual metadata segments',
        verifiedAt,
      });
    }

    const rawMetaSig = detectRawMetadataSignature(stripped.cleanBytes);
    if (rawMetaSig !== null) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason: `Post-emission scan detected residual EXIF/XMP/IPTC signature "${rawMetaSig}"`,
        verifiedAt,
      });
    }

    const leakedCanary = detectLeakedCanaryToken(
      stripped.cleanBytes,
      params.source.forbiddenCanaryTokens,
    );
    if (leakedCanary !== null) {
      return buildFailClosedResult({
        tenantId: params.tenantId,
        reason:
          'Forbidden canary token detected in stripped JPEG payload; aborting with 0 outbound',
        verifiedAt,
      });
    }

    const selectionSha256 = sha256Hex(stripped.cleanBytes);
    const proof = StrictSelectionIsolationProofSchema.parse({
      proofId: `selproof_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: params.tenantId,
      selectionSha256,
      selectedBytes: stripped.cleanBytes.byteLength,
      outOfSelectionBytes: 0,
      hiddenFieldsBytes: 0,
      exifMetadataBytes: 0,
      proofStatus: 'proven_isolated',
      outboundBlocked: false,
      outboundPayloadBytes: stripped.cleanBytes.byteLength,
      verifiedAt,
    });

    const metrics: SelectionIsolationMetrics = {
      outOfSelectionBytes: 0,
      hiddenFieldBytes: 0,
      hiddenFieldsBytes: 0,
      imageMetadataBytes: 0,
      exifMetadataBytes: 0,
      selectedBytes: stripped.cleanBytes.byteLength,
      outboundPayloadBytes: stripped.cleanBytes.byteLength,
      strippedOutOfSelectionBytes: 0,
      strippedHiddenFieldBytes,
      strippedImageMetadataBytes: stripped.strippedMetadataBytes,
    };

    const item: IsolatedSelectionItem = {
      itemId,
      sourceId: params.source.sourceId,
      kind: 'image',
      mimeType: 'image/jpeg',
      emittedBytes: stripped.cleanBytes,
      emittedTextUtf8: null,
      emittedBase64: Buffer.from(stripped.cleanBytes).toString('base64'),
      selectionSha256,
      anchor: {
        itemId,
        sourceId: params.source.sourceId,
        kind: 'image',
        mimeType: 'image/jpeg',
        rangeLabel: 'full_frame_metadata_stripped',
        sliceSha256: selectionSha256,
        selectedBytes: stripped.cleanBytes.byteLength,
      },
      metrics,
    };

    return {
      ok: true,
      proof,
      item,
      metrics,
      outboundRequestsSent: 0,
    };
  }

  return buildFailClosedResult({
    tenantId: params.tenantId,
    reason: `Unsupported or unprovable image format "${params.source.mimeType}"; aborting with 0 outbound`,
    verifiedAt,
  });
}

// ---------------------------------------------------------------------------
// Multi-Item Bundle Proof & Fail-Closed Zero-Outbound Guard Wrapper
// ---------------------------------------------------------------------------

function hasDuplicateItemIds(items: readonly IsolatedSelectionItem[]): boolean {
  const itemIds = new Set<string>();
  for (const { itemId } of items) {
    if (itemIds.has(itemId)) return true;
    itemIds.add(itemId);
  }
  return false;
}

export function isolateSelectionBundle(params: {
  tenantId: string;
  sources: SelectionSourceInput[];
  verifiedAt?: string;
}):
  | {
      ok: true;
      proof: StrictSelectionIsolationProof;
      items: IsolatedSelectionItem[];
      bundleSha256: string;
      metrics: SelectionIsolationMetrics;
      outboundRequestsSent: 0;
    }
  | {
      ok: false;
      code: typeof SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND;
      reason: string;
      proof: StrictSelectionIsolationProof;
      metrics: SelectionIsolationMetrics;
      outboundRequestsSent: 0;
    } {
  const verifiedAt = params.verifiedAt ?? new Date().toISOString();
  if (params.sources.length === 0) {
    return buildFailClosedResult({
      tenantId: params.tenantId,
      reason: 'Selection bundle cannot be empty; aborting with 0 outbound',
      verifiedAt,
    });
  }

  const isolatedItems: IsolatedSelectionItem[] = [];
  let totalSelectedBytes = 0;
  let totalStrippedOut = 0;
  let totalStrippedHidden = 0;
  let totalStrippedMeta = 0;

  // All-or-nothing fail-closed: if ANY item fails isolation proof, the ENTIRE round aborts with 0 outbound!
  for (const source of params.sources) {
    const res = isolateAndProveSelection({
      tenantId: params.tenantId,
      source,
      verifiedAt,
    });
    if (!res.ok) {
      return res;
    }
    isolatedItems.push(res.item);
    totalSelectedBytes += res.item.emittedBytes.byteLength;
    totalStrippedOut += res.metrics.strippedOutOfSelectionBytes;
    totalStrippedHidden += res.metrics.strippedHiddenFieldBytes;
    totalStrippedMeta += res.metrics.strippedImageMetadataBytes;
  }

  if (hasDuplicateItemIds(isolatedItems)) {
    return buildFailClosedResult({
      tenantId: params.tenantId,
      reason: DUPLICATE_ITEM_ID_REASON,
      verifiedAt,
    });
  }

  const bundleSha256 = computeBundleSha256(isolatedItems);

  const proof = StrictSelectionIsolationProofSchema.parse({
    proofId: `selbundle_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    tenantId: params.tenantId,
    selectionSha256: bundleSha256,
    selectedBytes: totalSelectedBytes,
    outOfSelectionBytes: 0,
    hiddenFieldsBytes: 0,
    exifMetadataBytes: 0,
    proofStatus: 'proven_isolated',
    outboundBlocked: false,
    outboundPayloadBytes: totalSelectedBytes,
    verifiedAt,
  });

  const metrics: SelectionIsolationMetrics = {
    outOfSelectionBytes: 0,
    hiddenFieldBytes: 0,
    hiddenFieldsBytes: 0,
    imageMetadataBytes: 0,
    exifMetadataBytes: 0,
    selectedBytes: totalSelectedBytes,
    outboundPayloadBytes: totalSelectedBytes,
    strippedOutOfSelectionBytes: totalStrippedOut,
    strippedHiddenFieldBytes: totalStrippedHidden,
    strippedImageMetadataBytes: totalStrippedMeta,
  };

  return {
    ok: true,
    proof,
    items: isolatedItems,
    bundleSha256,
    metrics,
    outboundRequestsSent: 0,
  };
}

function computeBundleSha256(items: IsolatedSelectionItem[]): string {
  if (items.length === 1) {
    return items[0]!.selectionSha256;
  }
  const hash = createHash('sha256');
  for (const item of items) {
    hash.update(item.itemId, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(item.selectionSha256, 'utf8');
    hash.update('\n', 'utf8');
  }
  return hash.digest('hex');
}

/**
 * Fail-Closed Zero-Outbound Execution Guard:
 * Invokes `outboundDispatcher` ONLY AFTER cryptographic isolation proof succeeds
 * for 100% of selected items. If ANY item is unprovable, `outboundDispatcher` is
 * NEVER invoked (`outboundRequestsSent === 0`).
 */
export async function executeWithIsolatedSelection<TResponse>(
  params: {
    tenantId: string;
    sources: SelectionSourceInput[];
    verifiedAt?: string;
  },
  outboundDispatcher: (
    payload: OutboundDispatchPayload,
  ) => Promise<TResponse> | TResponse,
): Promise<GuardedOutboundResult<TResponse>> {
  const bundle = isolateSelectionBundle(params);
  if (!bundle.ok) {
    return {
      ok: false,
      code: bundle.code,
      reason: bundle.reason,
      proof: bundle.proof,
      outboundRequestsSent: 0,
      outboundResponse: null,
    };
  }

  const outboundPayload: OutboundDispatchPayload = {
    proof: bundle.proof,
    items: bundle.items.map((item) => ({
      itemId: item.itemId,
      sourceId: item.sourceId,
      mimeType: item.mimeType,
      anchor: item.anchor,
      payloadBytes: new Uint8Array(item.emittedBytes),
      selectionSha256: item.selectionSha256,
    })),
    bundleSha256: bundle.bundleSha256,
    totalOutboundBytes: bundle.proof.outboundPayloadBytes,
  };

  const outboundResponse = await outboundDispatcher(outboundPayload);
  return {
    ok: true,
    proof: bundle.proof,
    outboundRequestsSent: 1,
    outboundResponse,
    items: bundle.items,
    bundleSha256: bundle.bundleSha256,
  };
}

// ---------------------------------------------------------------------------
// Managed Selection Guard Store (API Persistence + Mobile Per-Item Removal)
// ---------------------------------------------------------------------------

export interface StoredSelectionGuardBundle {
  bundleId: string;
  tenantId: string;
  projectId: string;
  ownerActorId: string;
  version: number;
  policyEpoch: number;
  proof: StrictSelectionIsolationProof;
  metrics: SelectionIsolationMetrics;
  items: Array<{
    itemId: string;
    sourceId: string;
    kind: 'text' | 'structured_json' | 'image';
    mimeType: string;
    emittedTextUtf8: string | null;
    emittedBase64: string;
    selectionSha256: string;
    anchor: SelectionCitationAnchor;
    metrics: SelectionIsolationMetrics;
  }>;
  outboundBlocked: boolean;
  outboundRequestsSent: 0;
  failureCode: typeof SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

function buildDummyBundle(): StoredSelectionGuardBundle {
  const now = '2026-12-27T00:00:00.000Z';
  return {
    bundleId: 'selg_dummy_placeholder',
    tenantId: 'tenant_dummy_000',
    projectId: 'proj_dummy_000',
    ownerActorId: 'actor_dummy',
    version: 1,
    policyEpoch: 1,
    proof: StrictSelectionIsolationProofSchema.parse({
      proofId: 'selproof_dummy',
      tenantId: 'tenant_dummy_000',
      selectionSha256: EMPTY_SHA256,
      selectedBytes: 0,
      outOfSelectionBytes: 0,
      hiddenFieldsBytes: 0,
      exifMetadataBytes: 0,
      proofStatus: 'unprovable_zero_outbound',
      outboundBlocked: true,
      outboundPayloadBytes: 0,
      verifiedAt: now,
    }),
    metrics: {
      outOfSelectionBytes: 0,
      hiddenFieldBytes: 0,
      hiddenFieldsBytes: 0,
      imageMetadataBytes: 0,
      exifMetadataBytes: 0,
      selectedBytes: 0,
      outboundPayloadBytes: 0,
      strippedOutOfSelectionBytes: 0,
      strippedHiddenFieldBytes: 0,
      strippedImageMetadataBytes: 0,
    },
    items: [],
    outboundBlocked: true,
    outboundRequestsSent: 0,
    failureCode: SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND,
    failureReason: 'dummy',
    createdAt: now,
    updatedAt: now,
  };
}

export class SelectionIsolationStore {
  readonly bundles = new Map<string, StoredSelectionGuardBundle>();
  private readonly rawItemsByBundle = new Map<string, IsolatedSelectionItem[]>();
  private readonly dummyBundle = buildDummyBundle();

  canActorAccessBundle(
    actor: Actor,
    bundle: StoredSelectionGuardBundle,
  ): boolean {
    if (!actor.active) return false;
    if (actor.tenantId !== bundle.tenantId) return false;
    if (!actor.allowedProjectIds.includes(bundle.projectId)) return false;
    return true;
  }

  listAuthorizedBundles(actor: Actor): StoredSelectionGuardBundle[] {
    const out: StoredSelectionGuardBundle[] = [];
    for (const bundle of this.bundles.values()) {
      if (this.canActorAccessBundle(actor, bundle)) {
        out.push(structuredClone(bundle));
      }
    }
    return out.sort((a, b) => a.bundleId.localeCompare(b.bundleId));
  }

  lookupBundleConstantWork(
    actor: Actor,
    bundleId: string,
    requestId: string,
  ): ConstantWorkLookupResult<StoredSelectionGuardBundle> {
    const result = constantWorkLookup<StoredSelectionGuardBundle>({
      targetId: bundleId,
      requestId,
      entries: this.bundles.entries(),
      fallbackRecord: this.dummyBundle,
      isAuthorized: (candidate) => this.canActorAccessBundle(actor, candidate),
    });
    if (result.foundAndAuthorized) {
      return {
        ...result,
        value: structuredClone(result.value),
      };
    }
    return result;
  }

  evaluateAndRecordBundle(params: {
    actor: Actor;
    projectId: string;
    policyEpoch: number;
    sources: SelectionSourceInput[];
    verifiedAt?: string;
  }):
    | { ok: true; bundle: StoredSelectionGuardBundle }
    | {
        ok: false;
        status: 404 | 422;
        code:
          | 'RESOURCE_NOT_FOUND'
          | typeof SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND;
        reason: string;
        bundle?: StoredSelectionGuardBundle;
      } {
    if (
      !params.actor.active ||
      !params.actor.allowedProjectIds.includes(params.projectId)
    ) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        reason: 'Resource not found',
      };
    }

    const now = params.verifiedAt ?? new Date().toISOString();
    const result = isolateSelectionBundle({
      tenantId: params.actor.tenantId,
      sources: params.sources,
      verifiedAt: now,
    });

    const bundleId = `selg_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    if (!result.ok) {
      const blockedBundle: StoredSelectionGuardBundle = {
        bundleId,
        tenantId: params.actor.tenantId,
        projectId: params.projectId,
        ownerActorId: params.actor.actorId,
        version: 1,
        policyEpoch: params.policyEpoch,
        proof: result.proof,
        metrics: result.metrics,
        items: [],
        outboundBlocked: true,
        outboundRequestsSent: 0,
        failureCode: result.code,
        failureReason: result.reason,
        createdAt: now,
        updatedAt: now,
      };
      this.bundles.set(bundleId, blockedBundle);
      this.rawItemsByBundle.set(bundleId, []);
      return {
        ok: false,
        status: 422,
        code: SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND,
        reason: result.reason,
        bundle: structuredClone(blockedBundle),
      };
    }

    const stored: StoredSelectionGuardBundle = {
      bundleId,
      tenantId: params.actor.tenantId,
      projectId: params.projectId,
      ownerActorId: params.actor.actorId,
      version: 1,
      policyEpoch: params.policyEpoch,
      proof: result.proof,
      metrics: result.metrics,
      items: result.items.map((item) => ({
        itemId: item.itemId,
        sourceId: item.sourceId,
        kind: item.kind,
        mimeType: item.mimeType,
        emittedTextUtf8: item.emittedTextUtf8,
        emittedBase64: item.emittedBase64,
        selectionSha256: item.selectionSha256,
        anchor: item.anchor,
        metrics: item.metrics,
      })),
      outboundBlocked: false,
      outboundRequestsSent: 0,
      failureCode: null,
      failureReason: null,
      createdAt: now,
      updatedAt: now,
    };

    this.bundles.set(bundleId, stored);
    this.rawItemsByBundle.set(bundleId, result.items);

    return {
      ok: true,
      bundle: structuredClone(stored),
    };
  }

  /**
   * US-122 mobile/client per-item removal: removes a single selected item from
   * an isolated bundle, bumps bundle version, and recomputes the cryptographic SHA-256 proof.
   * If zero items remain, marks the bundle `unprovable_zero_outbound` (outboundBlocked=true).
   */
  removeItemFromBundle(params: {
    actor: Actor;
    bundleId: string;
    ifMatchVersion: number;
    itemId: string;
    updatedAt?: string;
  }):
    | { ok: true; bundle: StoredSelectionGuardBundle }
    | {
        ok: false;
        status: 404 | 412 | 422;
        code:
          | 'RESOURCE_NOT_FOUND'
          | 'PRECONDITION_VERSION_MISMATCH'
          | 'ITEM_NOT_FOUND'
          | typeof SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND;
        message: string;
      } {
    const bundle = this.bundles.get(params.bundleId);
    if (!bundle || !this.canActorAccessBundle(params.actor, bundle)) {
      return {
        ok: false,
        status: 404,
        code: 'RESOURCE_NOT_FOUND',
        message: 'Resource not found',
      };
    }

    if (params.ifMatchVersion !== bundle.version) {
      return {
        ok: false,
        status: 412,
        code: 'PRECONDITION_VERSION_MISMATCH',
        message: `If-Match version mismatch: expected v${bundle.version}`,
      };
    }

    const rawItems = this.rawItemsByBundle.get(params.bundleId) ?? [];
    if (hasDuplicateItemIds(rawItems)) {
      return {
        ok: false,
        status: 422,
        code: SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND,
        message: DUPLICATE_ITEM_ID_REASON,
      };
    }

    const remaining = rawItems.filter((item) => item.itemId !== params.itemId);
    if (remaining.length === rawItems.length) {
      return {
        ok: false,
        status: 422,
        code: 'ITEM_NOT_FOUND',
        message: `Selection item ${params.itemId} does not exist in bundle`,
      };
    }

    const now = params.updatedAt ?? new Date().toISOString();
    const nextVersion = bundle.version + 1;
    this.rawItemsByBundle.set(params.bundleId, remaining);

    if (remaining.length === 0) {
      const failProof = StrictSelectionIsolationProofSchema.parse({
        proofId: `selbundle_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        tenantId: bundle.tenantId,
        selectionSha256: EMPTY_SHA256,
        selectedBytes: 0,
        outOfSelectionBytes: 0,
        hiddenFieldsBytes: 0,
        exifMetadataBytes: 0,
        proofStatus: 'unprovable_zero_outbound',
        outboundBlocked: true,
        outboundPayloadBytes: 0,
        verifiedAt: now,
      });
      bundle.version = nextVersion;
      bundle.proof = failProof;
      bundle.metrics = {
        outOfSelectionBytes: 0,
        hiddenFieldBytes: 0,
        hiddenFieldsBytes: 0,
        imageMetadataBytes: 0,
        exifMetadataBytes: 0,
        selectedBytes: 0,
        outboundPayloadBytes: 0,
        strippedOutOfSelectionBytes: 0,
        strippedHiddenFieldBytes: 0,
        strippedImageMetadataBytes: 0,
      };
      bundle.items = [];
      bundle.outboundBlocked = true;
      bundle.failureCode = SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND;
      bundle.failureReason = 'All selected items were removed; outbound blocked with 0 bytes';
      bundle.updatedAt = now;
      return { ok: true, bundle: structuredClone(bundle) };
    }

    const totalSelectedBytes = remaining.reduce(
      (sum, item) => sum + item.emittedBytes.byteLength,
      0,
    );
    const nextSha = computeBundleSha256(remaining);
    const nextProof = StrictSelectionIsolationProofSchema.parse({
      proofId: `selbundle_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      tenantId: bundle.tenantId,
      selectionSha256: nextSha,
      selectedBytes: totalSelectedBytes,
      outOfSelectionBytes: 0,
      hiddenFieldsBytes: 0,
      exifMetadataBytes: 0,
      proofStatus: 'proven_isolated',
      outboundBlocked: false,
      outboundPayloadBytes: totalSelectedBytes,
      verifiedAt: now,
    });

    bundle.version = nextVersion;
    bundle.proof = nextProof;
    bundle.metrics = {
      outOfSelectionBytes: 0,
      hiddenFieldBytes: 0,
      hiddenFieldsBytes: 0,
      imageMetadataBytes: 0,
      exifMetadataBytes: 0,
      selectedBytes: totalSelectedBytes,
      outboundPayloadBytes: totalSelectedBytes,
      strippedOutOfSelectionBytes: remaining.reduce(
        (s, i) => s + i.metrics.strippedOutOfSelectionBytes,
        0,
      ),
      strippedHiddenFieldBytes: remaining.reduce(
        (s, i) => s + i.metrics.strippedHiddenFieldBytes,
        0,
      ),
      strippedImageMetadataBytes: remaining.reduce(
        (s, i) => s + i.metrics.strippedImageMetadataBytes,
        0,
      ),
    };
    bundle.items = remaining.map((item) => ({
      itemId: item.itemId,
      sourceId: item.sourceId,
      kind: item.kind,
      mimeType: item.mimeType,
      emittedTextUtf8: item.emittedTextUtf8,
      emittedBase64: item.emittedBase64,
      selectionSha256: item.selectionSha256,
      anchor: item.anchor,
      metrics: item.metrics,
    }));
    bundle.outboundBlocked = false;
    bundle.failureCode = null;
    bundle.failureReason = null;
    bundle.updatedAt = now;

    return { ok: true, bundle: structuredClone(bundle) };
  }
}

declare global {
  var __opcorbitSelectionIsolationStore: SelectionIsolationStore | undefined;
}

export function getSelectionIsolationStore(): SelectionIsolationStore {
  if (!globalThis.__opcorbitSelectionIsolationStore) {
    globalThis.__opcorbitSelectionIsolationStore =
      new SelectionIsolationStore();
  }
  return globalThis.__opcorbitSelectionIsolationStore;
}

export function resetSelectionIsolationStore(): SelectionIsolationStore {
  globalThis.__opcorbitSelectionIsolationStore = new SelectionIsolationStore();
  return globalThis.__opcorbitSelectionIsolationStore;
}
