import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { StrictSelectionIsolationProofSchema } from '@contracts/specialized-w4';
import {
  SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND,
  buildSyntheticPngWithMetadata,
  executeWithIsolatedSelection,
  isolateAndProveSelection,
  resetSelectionIsolationStore,
} from '@/artifacts/selection-isolation-g2';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Builds a minimal valid JPEG containing APP1 (EXIF), APP13 (IPTC/Photoshop),
 * and COM (comment) metadata segments around a valid SOF0 + SOS + EOI frame.
 */
function buildSyntheticJpegWithExif(params: {
  exifSecret: string;
  iptcSecret: string;
  commentSecret: string;
}): Uint8Array {
  const enc = new TextEncoder();
  const makeSeg = (marker: number, payload: Uint8Array): Uint8Array => {
    const len = payload.byteLength + 2;
    const out = new Uint8Array(4 + payload.byteLength);
    out[0] = 0xff;
    out[1] = marker;
    out[2] = (len >>> 8) & 0xff;
    out[3] = len & 0xff;
    out.set(payload, 4);
    return out;
  };

  const soi = Uint8Array.from([0xff, 0xd8]);
  const app0 = makeSeg(
    0xe0,
    Uint8Array.from([0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
  );
  const app1Exif = makeSeg(0xe1, enc.encode(`Exif\u0000\u0000${params.exifSecret}`));
  const app13Iptc = makeSeg(0xed, enc.encode(`Photoshop 3.0\u0000${params.iptcSecret}`));
  const com = makeSeg(0xfe, enc.encode(params.commentSecret));
  const sof0 = makeSeg(
    0xc0,
    Uint8Array.from([0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00]),
  );
  const sosHeader = makeSeg(0xda, Uint8Array.from([0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]));
  const entropyAndEoi = Uint8Array.from([0x7f, 0x00, 0xff, 0xd9]);

  const parts = [soi, app0, app1Exif, app13Iptc, com, sof0, sosHeader, entropyAndEoi];
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    combined.set(p, offset);
    offset += p.byteLength;
  }
  return combined;
}

describe('US-122 (G2): Provable Strict Selection Isolation Engine', () => {
  const TENANT_ID = 'tenant_synth_001';

  it('extracts ONLY the exact text selection range with 0 leaked canary/out-of-selection/hidden bytes and matching SHA-256', async () => {
    const CANARY_BEFORE = 'CANARY_BEFORE_OUTSIDE_9001';
    const SELECTED_SLICE = '核心交付范围：仅限脱敏台账核对清单，不含任何报价。';
    const CANARY_AFTER = 'CANARY_AFTER_OUTSIDE_9002';
    const CANARY_HIDDEN = 'CANARY_HIDDEN_ANNOTATION_9003';
    const fullText = `${CANARY_BEFORE}\n${SELECTED_SLICE}\n${CANARY_AFTER}`;

    const fullBytes = new TextEncoder().encode(fullText);
    const startByte = new TextEncoder().encode(`${CANARY_BEFORE}\n`).byteLength;
    const endByte = startByte + new TextEncoder().encode(SELECTED_SLICE).byteLength;

    const outboundSpy = vi.fn(async (payload) => ({
      receivedSha: payload.bundleSha256,
      receivedBytes: payload.totalOutboundBytes,
    }));

    const guarded = await executeWithIsolatedSelection(
      {
        tenantId: TENANT_ID,
        sources: [
          {
            kind: 'text',
            itemId: 'txt_sel_01',
            sourceId: 'doc_alpha_01',
            fullText,
            selection: { mode: 'byte_range', startByte, endByte },
            hiddenFields: { secretNote: CANARY_HIDDEN },
            annotations: [{ note: CANARY_HIDDEN, author: 'reviewer_b' }],
            forbiddenCanaryTokens: [CANARY_BEFORE, CANARY_AFTER, CANARY_HIDDEN],
          },
        ],
      },
      outboundSpy,
    );

    expect(guarded.ok).toBe(true);
    if (!guarded.ok) return;

    expect(StrictSelectionIsolationProofSchema.safeParse(guarded.proof).success).toBe(true);
    expect(guarded.outboundRequestsSent).toBe(1);
    expect(outboundSpy).toHaveBeenCalledTimes(1);

    const emittedItem = guarded.items[0]!;
    expect(emittedItem.emittedTextUtf8).toBe(SELECTED_SLICE);
    expect(emittedItem.emittedBytes.byteLength).toBe(
      new TextEncoder().encode(SELECTED_SLICE).byteLength,
    );
    expect(emittedItem.emittedBytes.byteLength).toBeLessThan(fullBytes.byteLength);

    // Zero canary leakage
    const emittedString = new TextDecoder().decode(emittedItem.emittedBytes);
    expect(emittedString).not.toContain(CANARY_BEFORE);
    expect(emittedString).not.toContain(CANARY_AFTER);
    expect(emittedString).not.toContain(CANARY_HIDDEN);

    // Cryptographic proof & exact SHA-256 digest match ONLY the selected slice
    const expectedSliceSha = sha256(new TextEncoder().encode(SELECTED_SLICE));
    expect(emittedItem.selectionSha256).toBe(expectedSliceSha);
    expect(guarded.proof.selectionSha256).toBe(expectedSliceSha);
    expect(guarded.proof.outOfSelectionBytes).toBe(0);
    expect(guarded.proof.hiddenFieldsBytes).toBe(0);
    expect(guarded.proof.exifMetadataBytes).toBe(0);
    expect(emittedItem.metrics.outOfSelectionBytes).toBe(0);
    expect(emittedItem.metrics.hiddenFieldBytes).toBe(0);
    expect(emittedItem.metrics.imageMetadataBytes).toBe(0);
    expect(emittedItem.metrics.strippedOutOfSelectionBytes).toBeGreaterThan(0);
    expect(emittedItem.metrics.strippedHiddenFieldBytes).toBeGreaterThan(0);
  });

  it('strips ALL hidden JSON fields and unselected sibling fields with 0 bytes leaked, and fails closed if hidden key is requested', async () => {
    const HIDDEN_CANARY = 'CANARY_JSON_HIDDEN_4411';
    const UNSELECTED_CANARY = 'CANARY_JSON_UNSELECTED_4422';

    const document = {
      summary: '获准公开段落摘要',
      highlights: [
        {
          title: '关键核对项 A',
          _hiddenNested: HIDDEN_CANARY,
        },
        {
          title: UNSELECTED_CANARY,
        },
      ],
      _hidden: HIDDEN_CANARY,
      hiddenFields: { pricing: HIDDEN_CANARY },
      internalNotes: HIDDEN_CANARY,
      annotations: [{ text: HIDDEN_CANARY }],
      unselectedSibling: UNSELECTED_CANARY,
    };

    const res = isolateAndProveSelection({
      tenantId: TENANT_ID,
      source: {
        kind: 'structured_json',
        sourceId: 'json_doc_01',
        document,
        selectedFieldPaths: ['summary', 'highlights.0.title'],
        forbiddenCanaryTokens: [HIDDEN_CANARY, UNSELECTED_CANARY],
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(StrictSelectionIsolationProofSchema.safeParse(res.proof).success).toBe(true);
    expect(res.item.emittedTextUtf8).not.toContain(HIDDEN_CANARY);
    expect(res.item.emittedTextUtf8).not.toContain(UNSELECTED_CANARY);
    expect(JSON.parse(res.item.emittedTextUtf8!)).toEqual({
      'highlights.0.title': '关键核对项 A',
      summary: '获准公开段落摘要',
    });
    expect(res.metrics.outOfSelectionBytes).toBe(0);
    expect(res.metrics.hiddenFieldBytes).toBe(0);
    expect(res.metrics.hiddenFieldsBytes).toBe(0);
    expect(res.metrics.imageMetadataBytes).toBe(0);
    expect(res.metrics.strippedHiddenFieldBytes).toBeGreaterThan(0);
    expect(res.proof.selectionSha256).toBe(sha256(res.item.emittedBytes));

    // Trying to select a hidden field MUST fail closed with 0 outbound requests
    const outboundSpy = vi.fn();
    const blocked = await executeWithIsolatedSelection(
      {
        tenantId: TENANT_ID,
        sources: [
          {
            kind: 'structured_json',
            sourceId: 'json_doc_01',
            document,
            selectedFieldPaths: ['summary', '_hidden'],
          },
        ],
      },
      outboundSpy,
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.code).toBe(SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND);
      expect(blocked.proof.proofStatus).toBe('unprovable_zero_outbound');
      expect(blocked.proof.outboundBlocked).toBe(true);
      expect(blocked.proof.outboundPayloadBytes).toBe(0);
      expect(blocked.outboundRequestsSent).toBe(0);
    }
    expect(outboundSpy).not.toHaveBeenCalled();
  });

  it('crops PNG pixel region, re-encodes cleanly, and cryptographically strips ALL fake EXIF/XMP/tEXt/iTXt chunks (0 metadata bytes leaked)', () => {
    const EXIF_CANARY = 'CANARY_PNG_EXIF_GPS_LAT_31_23';
    const TEXT_CANARY = 'CANARY_PNG_TEXT_AUTHOR_SECRET';
    const XMP_CANARY = 'CANARY_PNG_XMP_CAMERA_SERIAL';

    // Create 6x6 RGBA image: outer border = red (255,0,0,255), inner 2x2 at (2,2) = green (0,255,0,255)
    const width = 6;
    const height = 6;
    const pixels = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const idx = (y * width + x) * 4;
        const isInner = x >= 2 && x < 4 && y >= 2 && y < 4;
        pixels[idx] = isInner ? 0 : 255;
        pixels[idx + 1] = isInner ? 255 : 0;
        pixels[idx + 2] = 0;
        pixels[idx + 3] = 255;
      }
    }

    const enc = new TextEncoder();
    const dirtyPng = buildSyntheticPngWithMetadata({
      width,
      height,
      colorType: 6,
      pixels,
      extraChunks: [
        { type: 'eXIf', data: enc.encode(`Exif\u0000\u0000${EXIF_CANARY}`) },
        { type: 'tEXt', data: enc.encode(`Author\u0000${TEXT_CANARY}`) },
        {
          type: 'iTXt',
          data: enc.encode(`XML:com.adobe.xmp\u0000http://ns.adobe.com/xap/1.0/\u0000${XMP_CANARY}`),
        },
      ],
    });

    // Sanity check: dirty input PNG indeed contains the fake EXIF/XMP/tEXt canaries
    const dirtyText = Buffer.from(dirtyPng).toString('latin1');
    expect(dirtyText).toContain(EXIF_CANARY);
    expect(dirtyText).toContain(TEXT_CANARY);
    expect(dirtyText).toContain(XMP_CANARY);
    expect(dirtyText).toContain('eXIf');

    const isolated = isolateAndProveSelection({
      tenantId: TENANT_ID,
      source: {
        kind: 'image',
        sourceId: 'img_alpha_01.png',
        mimeType: 'image/png',
        imageBytes: dirtyPng,
        crop: { x: 2, y: 2, width: 2, height: 2 },
        forbiddenCanaryTokens: [EXIF_CANARY, TEXT_CANARY, XMP_CANARY],
      },
    });

    expect(isolated.ok).toBe(true);
    if (!isolated.ok) return;

    expect(StrictSelectionIsolationProofSchema.safeParse(isolated.proof).success).toBe(true);
    expect(isolated.metrics.outOfSelectionBytes).toBe(0);
    expect(isolated.metrics.hiddenFieldBytes).toBe(0);
    expect(isolated.metrics.imageMetadataBytes).toBe(0);
    expect(isolated.metrics.exifMetadataBytes).toBe(0);
    expect(isolated.metrics.strippedImageMetadataBytes).toBeGreaterThan(0);
    expect(isolated.metrics.strippedOutOfSelectionBytes).toBe((36 - 4) * 4);
    expect(isolated.proof.selectionSha256).toBe(sha256(isolated.item.emittedBytes));

    // Verify ZERO metadata chunks or canary strings exist in emitted PNG bytes
    const cleanLatin1 = Buffer.from(isolated.item.emittedBytes).toString('latin1');
    expect(cleanLatin1).not.toContain('eXIf');
    expect(cleanLatin1).not.toContain('tEXt');
    expect(cleanLatin1).not.toContain('iTXt');
    expect(cleanLatin1).not.toContain(EXIF_CANARY);
    expect(cleanLatin1).not.toContain(TEXT_CANARY);
    expect(cleanLatin1).not.toContain(XMP_CANARY);

    // Re-running isolation on emitted PNG with no crop confirms dimensions are strictly 2x2 and 0 ancillary bytes
    const recheck = isolateAndProveSelection({
      tenantId: TENANT_ID,
      source: {
        kind: 'image',
        sourceId: 'recheck.png',
        mimeType: 'image/png',
        imageBytes: isolated.item.emittedBytes,
      },
    });
    expect(recheck.ok).toBe(true);
    if (recheck.ok) {
      expect(recheck.metrics.strippedImageMetadataBytes).toBe(0);
      expect(recheck.item.anchor.cropRect).toEqual({ x: 0, y: 0, width: 2, height: 2 });
    }
  });

  it('strips fake JPEG APP1/APP13/COM EXIF/IPTC metadata and fails closed on partial JPEG crop', async () => {
    const EXIF_CANARY = 'CANARY_JPEG_EXIF_SECRET';
    const IPTC_CANARY = 'CANARY_JPEG_IPTC_SECRET';
    const COM_CANARY = 'CANARY_JPEG_COMMENT_SECRET';

    const dirtyJpeg = buildSyntheticJpegWithExif({
      exifSecret: EXIF_CANARY,
      iptcSecret: IPTC_CANARY,
      commentSecret: COM_CANARY,
    });

    const isolated = isolateAndProveSelection({
      tenantId: TENANT_ID,
      source: {
        kind: 'image',
        sourceId: 'photo_01.jpg',
        mimeType: 'image/jpeg',
        imageBytes: dirtyJpeg,
        forbiddenCanaryTokens: [EXIF_CANARY, IPTC_CANARY, COM_CANARY],
      },
    });
    expect(isolated.ok).toBe(true);
    if (!isolated.ok) return;

    const cleanLatin1 = Buffer.from(isolated.item.emittedBytes).toString('latin1');
    expect(cleanLatin1).not.toContain(EXIF_CANARY);
    expect(cleanLatin1).not.toContain(IPTC_CANARY);
    expect(cleanLatin1).not.toContain(COM_CANARY);
    expect(cleanLatin1).not.toContain('Exif\u0000\u0000');
    expect(isolated.metrics.imageMetadataBytes).toBe(0);
    expect(isolated.metrics.exifMetadataBytes).toBe(0);
    expect(isolated.metrics.strippedImageMetadataBytes).toBeGreaterThan(0);

    // Partial crop on JPEG cannot be provably isolated without DCT re-encoding -> 0 outbound!
    const outboundSpy = vi.fn();
    const blockedCrop = await executeWithIsolatedSelection(
      {
        tenantId: TENANT_ID,
        sources: [
          {
            kind: 'image',
            sourceId: 'photo_01.jpg',
            mimeType: 'image/jpeg',
            imageBytes: dirtyJpeg,
            crop: { x: 0, y: 0, width: 1, height: 1 },
          },
        ],
      },
      outboundSpy,
    );
    expect(blockedCrop.ok).toBe(false);
    if (!blockedCrop.ok) {
      expect(blockedCrop.code).toBe(SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND);
      expect(blockedCrop.outboundRequestsSent).toBe(0);
      expect(blockedCrop.proof.outboundBlocked).toBe(true);
      expect(blockedCrop.proof.outboundPayloadBytes).toBe(0);
    }
    expect(outboundSpy).not.toHaveBeenCalled();
  });

  it('aborts with 0 outbound requests (SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND) for unknown binary, corrupted PNG, overlapping canary, or mixed unprovable bundle', async () => {
    const outboundSpy = vi.fn();

    // 1. Unknown binary format (e.g. PDF / octet-stream)
    const unknownBinary = await executeWithIsolatedSelection(
      {
        tenantId: TENANT_ID,
        sources: [
          {
            kind: 'binary',
            sourceId: 'mystery.bin',
            mimeType: 'application/octet-stream',
            rawBytes: Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]),
          },
        ],
      },
      outboundSpy,
    );
    expect(unknownBinary.ok).toBe(false);
    if (!unknownBinary.ok) {
      expect(unknownBinary.code).toBe(SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND);
      expect(unknownBinary.proof.proofStatus).toBe('unprovable_zero_outbound');
      expect(unknownBinary.proof.outboundBlocked).toBe(true);
      expect(unknownBinary.proof.outboundPayloadBytes).toBe(0);
      expect(unknownBinary.outboundRequestsSent).toBe(0);
    }

    // 2. Overlapping hidden canary token inside selected text slice
    const overlappingCanary = await executeWithIsolatedSelection(
      {
        tenantId: TENANT_ID,
        sources: [
          {
            kind: 'text',
            sourceId: 'doc_canary_overlap',
            fullText: 'hello SECRET_CANARY_OVERLAP world',
            selection: { mode: 'char_range', startChar: 0, endChar: 27 },
            forbiddenCanaryTokens: ['SECRET_CANARY_OVERLAP'],
          },
        ],
      },
      outboundSpy,
    );
    expect(overlappingCanary.ok).toBe(false);
    if (!overlappingCanary.ok) {
      expect(overlappingCanary.code).toBe(SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND);
      expect(overlappingCanary.outboundRequestsSent).toBe(0);
    }

    // 3. Corrupted PNG (tampered CRC / trailing bytes after IEND)
    const validPng = buildSyntheticPngWithMetadata({
      width: 1,
      height: 1,
      colorType: 6,
      pixels: Uint8Array.from([10, 20, 30, 255]),
    });
    const pngWithTrailing = new Uint8Array(validPng.byteLength + 6);
    pngWithTrailing.set(validPng, 0);
    pngWithTrailing.set(new TextEncoder().encode('SECRET'), validPng.byteLength);

    const trailingPngRes = await executeWithIsolatedSelection(
      {
        tenantId: TENANT_ID,
        sources: [
          {
            kind: 'image',
            sourceId: 'trailing.png',
            mimeType: 'image/png',
            imageBytes: pngWithTrailing,
          },
        ],
      },
      outboundSpy,
    );
    expect(trailingPngRes.ok).toBe(false);
    if (!trailingPngRes.ok) {
      expect(trailingPngRes.code).toBe(SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND);
      expect(trailingPngRes.outboundRequestsSent).toBe(0);
    }

    // 4. Mixed bundle (1 valid text + 1 unprovable binary) -> ENTIRE round aborts with 0 outbound!
    const mixedBundle = await executeWithIsolatedSelection(
      {
        tenantId: TENANT_ID,
        sources: [
          {
            kind: 'text',
            sourceId: 'good.txt',
            fullText: 'good slice only',
            selection: { mode: 'char_range', startChar: 0, endChar: 10 },
          },
          {
            kind: 'binary',
            sourceId: 'bad.zip',
            mimeType: 'application/zip',
            rawBytes: Uint8Array.from([0x50, 0x4b, 0x03, 0x04]),
          },
        ],
      },
      outboundSpy,
    );
    expect(mixedBundle.ok).toBe(false);
    if (!mixedBundle.ok) {
      expect(mixedBundle.code).toBe(SELECTION_ISOLATION_UNPROVABLE_ZERO_OUTBOUND);
      expect(mixedBundle.outboundRequestsSent).toBe(0);
    }

    expect(outboundSpy).not.toHaveBeenCalled();
  });

  it('supports mobile per-item removal and recomputes bundle SHA-256 deterministically', () => {
    const fixtures = loadSyntheticFixtures();
    const approverA = fixtures.actors.find((a) => a.actorId === 'approver_a')!;
    const store = resetSelectionIsolationStore();

    const created = store.evaluateAndRecordBundle({
      actor: approverA,
      projectId: 'proj_synth_pilot_a',
      policyEpoch: 1,
      sources: [
        {
          kind: 'text',
          itemId: 'item_a',
          sourceId: 'doc_1',
          fullText: 'line1\nline2\nline3',
          selection: { mode: 'line_range', startLine: 2, endLine: 2 },
        },
        {
          kind: 'text',
          itemId: 'item_b',
          sourceId: 'doc_2',
          fullText: 'alpha beta gamma',
          selection: { mode: 'char_range', startChar: 6, endChar: 10 },
        },
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.bundle.items).toHaveLength(2);

    const afterRemoveOne = store.removeItemFromBundle({
      actor: approverA,
      bundleId: created.bundle.bundleId,
      ifMatchVersion: 1,
      itemId: 'item_a',
    });
    expect(afterRemoveOne.ok).toBe(true);
    if (!afterRemoveOne.ok) return;
    expect(afterRemoveOne.bundle.version).toBe(2);
    expect(afterRemoveOne.bundle.items).toHaveLength(1);
    expect(afterRemoveOne.bundle.proof.selectionSha256).toBe(
      sha256(new TextEncoder().encode('beta')),
    );

    const afterRemoveLast = store.removeItemFromBundle({
      actor: approverA,
      bundleId: created.bundle.bundleId,
      ifMatchVersion: 2,
      itemId: 'item_b',
    });
    expect(afterRemoveLast.ok).toBe(true);
    if (!afterRemoveLast.ok) return;
    expect(afterRemoveLast.bundle.outboundBlocked).toBe(true);
    expect(afterRemoveLast.bundle.proof.proofStatus).toBe(
      'unprovable_zero_outbound',
    );
    expect(afterRemoveLast.bundle.proof.outboundPayloadBytes).toBe(0);
  });
});
