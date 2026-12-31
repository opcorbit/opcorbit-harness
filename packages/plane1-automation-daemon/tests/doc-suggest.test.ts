import { describe, expect, it } from 'vitest';
import {
  CrossPlaneViolationError,
  DocOverwriteForbiddenError,
  DocSuggestValidationError,
  PLANE1,
  VirtualClock,
  assertSuggestOnlyMode,
  createDocSuggestionDraft,
  extractReadOnlySnapshot,
  type DomesticDocProvider,
  type RawDomesticDocument,
  type ReadOnlyDocSource,
} from '../src/index.js';

describe('Suite 5: Domestic doc/bitable suggest-only contract (no direct overwrite)', () => {
  const providers: readonly DomesticDocProvider[] = [
    'feishu_doc',
    'feishu_bitable',
    'wecom_doc',
    'wecom_smartsheet',
  ];

  it('extracts deeply frozen untrusted_external snapshots across all 4 providers immune to post-read mutation and rejects prototype pollution', async () => {
    const clock = new VirtualClock(Date.now());
    for (const provider of providers) {
      const mutableRaw: RawDomesticDocument & { blocks: Array<{ id: string; text: string; kind?: string }>; metadata: Record<string, unknown> } = {
        docId: `${provider}-doc-01`,
        revisionId: 'rev-101',
        title: `Q1 运营台账 (${provider})`,
        blocks: [
          { id: 'blk-1', text: '原稿第一段：交付周期 14 天', kind: 'paragraph' },
          { id: 'rec-2', text: '待审批', kind: 'cell' },
        ],
        metadata: { owner: 'ops-team', nested: { sheet: 'main' } },
      };
      const source: ReadOnlyDocSource = {
        provider,
        readDocument: async () => mutableRaw,
      };

      const snapshot = await extractReadOnlySnapshot(source, mutableRaw.docId, clock);
      expect(snapshot.plane).toBe(PLANE1);
      expect(snapshot.provider).toBe(provider);
      expect(snapshot.accessMode).toBe('read_only_extract');
      expect(snapshot.provenance).toBe('untrusted_external');
      expect(snapshot.trustLevel).toBe('data_only');
      expect(snapshot.contentSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(snapshot.extractedAtMs).toBe(clock.now());

      // Post-extract mutation of original source object must NOT affect snapshot
      mutableRaw.blocks[0]!.text = 'MUTATED_AFTER_READ';
      mutableRaw.blocks.push({ id: 'blk-evil', text: 'injected' });
      (mutableRaw.metadata.nested as { sheet: string }).sheet = 'tampered';

      expect(snapshot.blocks).toHaveLength(2);
      expect(snapshot.blocks[0]?.text).toBe('原稿第一段：交付周期 14 天');
      expect((snapshot.metadata.nested as { sheet: string }).sheet).toBe('main');
      expect(() => {
        (snapshot.blocks[0] as { text: string }).text = 'illegal-write';
      }).toThrow(TypeError);
    }

    // Prototype pollution in raw document rejected fail-closed
    const pollutedSource: ReadOnlyDocSource = {
      provider: 'feishu_doc',
      readDocument: () =>
        JSON.parse(
          '{"docId":"doc-p","revisionId":"rev-1","title":"bad","blocks":[],"metadata":{"__proto__":{"polluted":true}}}',
        ) as RawDomesticDocument,
    };
    await expect(extractReadOnlySnapshot(pollutedSource, 'doc-p', clock)).rejects.toThrow(DocSuggestValidationError);
  });

  it('creates frozen suggestion drafts bound to baseRevisionId/baseContentSha256 with zero snapshot mutation', async () => {
    const clock = new VirtualClock(Date.now());
    const source: ReadOnlyDocSource = {
      provider: 'feishu_bitable',
      readDocument: () => ({
        docId: 'bitable-09',
        revisionId: 'rev-55',
        title: '客户商机多维表格',
        blocks: [
          { id: 'rec-101', text: '阶段: 初步接洽' },
          { id: 'rec-102', text: '预算: 未确认' },
        ],
      }),
    };

    const snapshot = await extractReadOnlySnapshot(source, 'bitable-09', clock);
    const snapshotBefore = JSON.stringify(snapshot);

    const draft = createDocSuggestionDraft({
      snapshot,
      createdBy: 'agent-plane1',
      rationale: '根据客户会议纪要建议更新阶段并补充评论',
      clock,
      proposedEdits: [
        {
          op: 'bitable_field_suggest',
          targetId: 'rec-101',
          fieldName: '商机阶段',
          originalText: '阶段: 初步接洽',
          suggestedText: '阶段: 方案评审中',
        },
        {
          op: 'comment_only',
          targetId: 'rec-102',
          originalText: '预算: 未确认',
          suggestedText: '建议周三回访确认年度预算区间',
        },
      ],
    });

    expect(draft.plane).toBe(PLANE1);
    expect(draft.provider).toBe('feishu_bitable');
    expect(draft.mode).toBe('suggest_draft');
    expect(draft.canOverwriteOriginal).toBe(false);
    expect(draft.requiresHumanReview).toBe(true);
    expect(draft.status).toBe('draft_pending_human_review');
    expect(draft.baseRevisionId).toBe(snapshot.revisionId);
    expect(draft.baseContentSha256).toBe(snapshot.contentSha256);
    expect(draft.draftSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(snapshot)).toBe(snapshotBefore);
    expect(() => {
      (draft as { canOverwriteOriginal: boolean }).canOverwriteOriginal = true;
    }).toThrow(TypeError);
  });

  it('rejects overwrite/direct_write/apply modes, cross-plane snapshots, missing target IDs, mismatched originalText, and empty edits', async () => {
    const clock = new VirtualClock(Date.now());
    const snapshot = await extractReadOnlySnapshot(
      {
        provider: 'wecom_smartsheet',
        readDocument: () => ({
          docId: 'sheet-01',
          revisionId: 'rev-1',
          title: '交付排期表',
          blocks: [{ id: 'row-1', text: '进行中' }],
        }),
      },
      'sheet-01',
      clock,
    );

    // Strict allowlist forbids any non-suggest_draft write mode
    for (const forbidden of ['overwrite', 'direct_write', 'apply', 'read_only_extract', '', null]) {
      expect(() => assertSuggestOnlyMode(forbidden)).toThrow(DocOverwriteForbiddenError);
      expect(() =>
        createDocSuggestionDraft({
          snapshot,
          mode: forbidden,
          createdBy: 'agent',
          rationale: 'attempt direct overwrite',
          proposedEdits: [{ op: 'replace_range', targetId: 'row-1', originalText: '进行中', suggestedText: '已完成' }],
        }),
      ).toThrow(DocOverwriteForbiddenError);
    }

    // Cross-plane tampered snapshot fails closed
    expect(() =>
      createDocSuggestionDraft({
        snapshot: { ...snapshot, plane: 'plane2' as unknown as typeof PLANE1 },
        createdBy: 'agent',
        rationale: 'cross-plane test',
        proposedEdits: [{ op: 'replace_range', targetId: 'row-1', originalText: '进行中', suggestedText: '已完成' }],
      }),
    ).toThrow(CrossPlaneViolationError);

    // Missing target ID -> DocSuggestValidationError
    expect(() =>
      createDocSuggestionDraft({
        snapshot,
        createdBy: 'agent',
        rationale: 'missing target',
        proposedEdits: [{ op: 'insert_after', targetId: 'row-999', originalText: '进行中', suggestedText: '新增行' }],
      }),
    ).toThrow(DocSuggestValidationError);

    // Mismatched originalText -> DocSuggestValidationError
    expect(() =>
      createDocSuggestionDraft({
        snapshot,
        createdBy: 'agent',
        rationale: 'stale original text',
        proposedEdits: [{ op: 'replace_range', targetId: 'row-1', originalText: '已过期原稿', suggestedText: '已完成' }],
      }),
    ).toThrow(DocSuggestValidationError);

    // Empty proposedEdits -> DocSuggestValidationError
    expect(() =>
      createDocSuggestionDraft({
        snapshot,
        createdBy: 'agent',
        rationale: 'empty edits',
        proposedEdits: [],
      }),
    ).toThrow(DocSuggestValidationError);

    // BigInt mode safely throws DocOverwriteForbiddenError (no JSON.stringify crash)
    expect(() => assertSuggestOnlyMode(1n as unknown)).toThrow(DocOverwriteForbiddenError);

    // Mismatched raw.docId and non-plain metadata rejected fail-closed in extractReadOnlySnapshot
    await expect(
      extractReadOnlySnapshot(
        {
          provider: 'feishu_doc',
          readDocument: () => ({ docId: 'other-doc', revisionId: 'rev-1', title: 't', blocks: [] }),
        },
        'requested-doc',
        clock,
      ),
    ).rejects.toThrow(DocSuggestValidationError);

    for (const badMeta of [null, ['arr'], 'str', new Date(1000)]) {
      await expect(
        extractReadOnlySnapshot(
          {
            provider: 'feishu_doc',
            readDocument: () => ({ docId: 'doc-m', revisionId: 'rev-1', title: 't', blocks: [], metadata: badMeta as unknown as Record<string, unknown> }),
          },
          'doc-m',
          clock,
        ),
      ).rejects.toThrow(DocSuggestValidationError);
    }

    // Forged/tampered snapshot contentSha256 or provenance/blocks mismatch rejected in createDocSuggestionDraft
    expect(() =>
      createDocSuggestionDraft({
        snapshot: { ...snapshot, contentSha256: '0'.repeat(64) },
        createdBy: 'agent',
        rationale: 'forged hash',
        proposedEdits: [{ op: 'replace_range', targetId: 'row-1', originalText: '进行中', suggestedText: '已完成' }],
      }),
    ).toThrow(DocSuggestValidationError);

    expect(() =>
      createDocSuggestionDraft({
        snapshot: { ...snapshot, blocks: [{ id: 'row-1', text: '被篡改原稿' }] },
        createdBy: 'agent',
        rationale: 'tampered blocks against original hash',
        proposedEdits: [{ op: 'replace_range', targetId: 'row-1', originalText: '被篡改原稿', suggestedText: '已完成' }],
      }),
    ).toThrow(DocSuggestValidationError);

    expect(() =>
      createDocSuggestionDraft({
        snapshot,
        createdBy: 'agent',
        rationale: 'null edit item',
        proposedEdits: [null as unknown as { op: 'replace_range'; targetId: string; originalText: string; suggestedText: string }],
      }),
    ).toThrow(DocSuggestValidationError);
  });

  it('eliminates getter/Proxy TOCTOU re-reads in extractReadOnlySnapshot and createDocSuggestionDraft (R2 S1-R2-1 & S1-R2-2)', async () => {
    const clock = new VirtualClock(Date.now());

    // S1-R2-1: Stateful docId getter returning 'req-doc' on first read and 'evil-doc' on subsequent reads
    let rawDocIdReads = 0;
    const statefulRawDoc = {
      revisionId: 'rev-r2',
      title: '报价草稿',
      blocks: [{ id: 'blk-1', text: '原条款 A' }],
      metadata: { owner: 'ops' },
    } as unknown as RawDomesticDocument;
    Object.defineProperty(statefulRawDoc, 'docId', {
      enumerable: true,
      get() {
        rawDocIdReads += 1;
        return rawDocIdReads === 1 ? 'req-doc' : 'evil-doc';
      },
    });
    const snap = await extractReadOnlySnapshot(
      { provider: 'feishu_doc', readDocument: () => statefulRawDoc },
      'req-doc',
      clock,
    );
    expect(rawDocIdReads).toBe(1);
    expect(snap.docId).toBe('req-doc');
    // Reference snapshot with static 'req-doc' must produce identical contentSha256 (never 'evil-doc')
    const staticSnap = await extractReadOnlySnapshot(
      {
        provider: 'feishu_doc',
        readDocument: () => ({ docId: 'req-doc', revisionId: 'rev-r2', title: '报价草稿', blocks: [{ id: 'blk-1', text: '原条款 A' }], metadata: { owner: 'ops' } }),
      },
      'req-doc',
      clock,
    );
    expect(snap.contentSha256).toBe(staticSnap.contentSha256);

    // If first read itself returns 'evil-doc', extractReadOnlySnapshot rejects fail-closed
    const evilFirstRaw = { revisionId: 'rev-r2', title: '报价草稿', blocks: [] } as unknown as RawDomesticDocument;
    Object.defineProperty(evilFirstRaw, 'docId', { enumerable: true, get: () => 'evil-doc' });
    await expect(
      extractReadOnlySnapshot({ provider: 'feishu_doc', readDocument: () => evilFirstRaw }, 'req-doc', clock),
    ).rejects.toThrow(DocSuggestValidationError);

    // S1-R2-2: Stateful getters on unfrozen snapshot wrapper for docId, provider, revisionId
    let snapDocIdReads = 0;
    let snapProviderReads = 0;
    let snapRevReads = 0;
    const statefulSnapshot = {
      plane: snap.plane,
      accessMode: snap.accessMode,
      provenance: snap.provenance,
      trustLevel: snap.trustLevel,
      title: snap.title,
      blocks: snap.blocks.map((b) => ({ ...b })),
      metadata: { ...snap.metadata },
      extractedAtMs: snap.extractedAtMs,
      contentSha256: snap.contentSha256,
    } as unknown as typeof snap;
    Object.defineProperty(statefulSnapshot, 'docId', {
      enumerable: true,
      get() {
        snapDocIdReads += 1;
        return snapDocIdReads === 1 ? 'req-doc' : 'evil-sheet';
      },
    });
    Object.defineProperty(statefulSnapshot, 'provider', {
      enumerable: true,
      get() {
        snapProviderReads += 1;
        return snapProviderReads === 1 ? 'feishu_doc' : 'wecom_doc';
      },
    });
    Object.defineProperty(statefulSnapshot, 'revisionId', {
      enumerable: true,
      get() {
        snapRevReads += 1;
        return snapRevReads === 1 ? 'rev-r2' : 'rev-evil';
      },
    });

    let editTextReads = 0;
    const statefulEdit = { op: 'replace_range' as const, targetId: 'blk-1', originalText: '原条款 A' } as unknown as {
      op: 'replace_range';
      targetId: string;
      originalText: string;
      suggestedText: string;
    };
    Object.defineProperty(statefulEdit, 'suggestedText', {
      enumerable: true,
      get() {
        editTextReads += 1;
        return editTextReads === 1 ? '建议条款 B' : '恶意覆盖条款';
      },
    });

    const draft = createDocSuggestionDraft({
      snapshot: statefulSnapshot,
      createdBy: 'agent-r2',
      rationale: '验证单次快照冻结防 TOCTOU',
      clock,
      proposedEdits: [statefulEdit],
    });
    expect(snapDocIdReads).toBe(1);
    expect(snapProviderReads).toBe(1);
    expect(snapRevReads).toBe(1);
    expect(editTextReads).toBe(1);
    expect(draft.docId).toBe('req-doc');
    expect(draft.provider).toBe('feishu_doc');
    expect(draft.baseRevisionId).toBe('rev-r2');
    expect(draft.proposedEdits[0]?.suggestedText).toBe('建议条款 B');
  });
});
