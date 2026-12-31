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
});
