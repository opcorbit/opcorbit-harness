import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  computeSectionDiffs,
  type DeliverableDraftView,
  type DeliverableSectionView,
  type SectionDiffView,
} from '../../../features/deliverables/model';

function section(
  bodyMarkdown: string,
  sectionKey: DeliverableSectionView['sectionKey'] = 'service_overview',
  heading: string = sectionKey,
): DeliverableSectionView {
  return { sectionKey, heading, bodyMarkdown };
}

function draft(sections: DeliverableSectionView[]): DeliverableDraftView {
  return {
    draftId: 'draft',
    projectId: 'project',
    opportunityId: 'opportunity',
    releaseId: 'release',
    artifactId: 'artifact',
    version: 1,
    evidenceVersion: 1,
    policyEpoch: 1,
    status: 'draft_pending_review',
    title: '单页测试',
    sections,
    markdown: '',
    renderedSha256: '',
    returnReason: null,
    requiredChanges: [],
    approverActorId: 'approver',
    approverName: '审批人',
    reviewerName: null,
    sodModeLabel: '',
    selfReviewMarker: false,
    updatedAt: '2026-01-01T00:00:00Z',
    approvalDecision: null,
    persistedOnServer: false,
  };
}

function compare(previous: string, current: string): SectionDiffView {
  const [diff] = computeSectionDiffs(draft([section(previous)]), draft([section(current)]));
  if (!diff) throw new Error('Expected a section diff');
  return diff;
}

function project(diff: SectionDiffView, omit: 'added' | 'removed'): string[] {
  return diff.lines.filter((line) => line.kind !== omit).map((line) => line.text);
}

function expectRoundTrip(diff: SectionDiffView, previous: string, current: string): void {
  expect(project(diff, 'added').join('\n')).toBe(previous);
  expect(project(diff, 'removed').join('\n')).toBe(current);
}

function longestCommonSubsequence(previous: string[], current: string[]): number {
  const lengths = Array.from({ length: previous.length + 1 }, () =>
    Array<number>(current.length + 1).fill(0),
  );

  previous.forEach((line, oldIndex) => {
    current.forEach((nextLine, newIndex) => {
      lengths[oldIndex + 1]![newIndex + 1] =
        line === nextLine
          ? lengths[oldIndex]![newIndex]! + 1
          : Math.max(lengths[oldIndex]![newIndex + 1]!, lengths[oldIndex + 1]![newIndex]!);
    });
  });
  return lengths[previous.length]![current.length]!;
}

describe('US-035 ordered section diffs', () => {
  it('preserves the public signature and unchanged repeated and blank lines', () => {
    expectTypeOf(computeSectionDiffs).toEqualTypeOf<
      (previous: DeliverableDraftView, current: DeliverableDraftView) => SectionDiffView[]
    >();
    const body = '\n同一行\n同一行\n';
    const diff = compare(body, body);

    expect(diff).toEqual({
      sectionKey: 'service_overview',
      heading: 'service_overview',
      changed: false,
      previousText: body,
      currentText: body,
      lines: body.split('\n').map((text) => ({ kind: 'unchanged', text })),
    });
    expect(computeSectionDiffs(draft([]), draft([]))).toEqual([]);
  });

  it('marks moved text as a removal and an addition and reconstructs both orders', () => {
    const previous = '甲\n乙\n丙';
    const current = '乙\n丙\n甲';
    const diff = compare(previous, current);

    expect(diff.changed).toBe(true);
    expect(diff.lines.filter((line) => line.kind === 'unchanged').map((line) => line.text))
      .toEqual(['乙', '丙']);
    expect(diff.lines.filter((line) => line.kind !== 'unchanged')).toEqual([
      { kind: 'removed', text: '甲' },
      { kind: 'added', text: '甲' },
    ]);
    expectRoundTrip(diff, previous, current);
  });

  it.each([
    { previous: '甲\n重复\n重复\n乙', current: '甲\n重复\n乙', kind: 'removed' },
    { previous: '甲\n重复\n乙', current: '甲\n重复\n重复\n乙', kind: 'added' },
  ] as const)('marks exactly one duplicate as $kind', ({ previous, current, kind }) => {
    const diff = compare(previous, current);

    expect(diff.lines.filter((line) => line.kind !== 'unchanged')).toEqual([
      { kind, text: '重复' },
    ]);
    expectRoundTrip(diff, previous, current);
  });

  it('keeps leading, interior and trailing blanks and marks only the removed blank', () => {
    const previous = '\n甲\n\n乙\n';
    const current = '\n甲\n乙\n';
    const diff = compare(previous, current);

    expect(project(diff, 'added')).toEqual(['', '甲', '', '乙', '']);
    expect(project(diff, 'removed')).toEqual(['', '甲', '乙', '']);
    expect(diff.lines.filter((line) => line.kind !== 'unchanged')).toEqual([
      { kind: 'removed', text: '' },
    ]);
    expectRoundTrip(diff, previous, current);
  });

  it('keeps current order and appends deleted sections in previous order', () => {
    const previous = draft([
      section('旧水印\n', 'internal_review_watermark', '旧节一'),
      section('正文', 'service_overview', '旧标题'),
      section('旧范围', 'deliverable_scope_boundary', '旧节二'),
    ]);
    const current = draft([
      section('\n新输入', 'required_inputs_checklist', '新增节'),
      section('正文', 'service_overview', '新标题'),
    ]);
    const diffs = computeSectionDiffs(previous, current);

    expect(diffs.map(({ sectionKey, heading }) => [sectionKey, heading])).toEqual([
      ['required_inputs_checklist', '新增节'],
      ['service_overview', '新标题'],
      ['internal_review_watermark', '旧节一'],
      ['deliverable_scope_boundary', '旧节二'],
    ]);
    expect(diffs.map((diff) => diff.changed)).toEqual([true, false, true, true]);
    expect(diffs.map((diff) => project(diff, 'added')))
      .toEqual([[], ['正文'], ['旧水印', ''], ['旧范围']]);
    expect(diffs.map((diff) => project(diff, 'removed')))
      .toEqual([['', '新输入'], ['正文'], [], []]);
    expect(diffs.map(({ previousText, currentText }) => [previousText, currentText]))
      .toEqual([['', '\n新输入'], ['正文', '正文'], ['旧水印\n', ''], ['旧范围', '']]);
  });

  it('records added and deleted empty sections without body rows', () => {
    const empty = draft([]);
    const present = draft([section('')]);
    const expected = [{
      sectionKey: 'service_overview',
      heading: 'service_overview',
      changed: true,
      previousText: '',
      currentText: '',
      lines: [],
    }];

    expect(computeSectionDiffs(empty, present)).toEqual(expected);
    expect(computeSectionDiffs(present, empty)).toEqual(expected);
    expect(compare('', '').lines).toEqual([]);
  });

  it('round-trips all short input pairs and keeps the maximum ordered matches', () => {
    let rows = [[]] as string[][];
    const bodies = new Set<string>(['']);
    for (let length = 1; length <= 3; length += 1) {
      rows = rows.flatMap((row) => ['', '甲', '乙'].map((line) => [...row, line]));
      for (const row of rows) bodies.add(row.join('\n'));
    }

    for (const previous of bodies) {
      for (const current of bodies) {
        const diff = compare(previous, current);
        expectRoundTrip(diff, previous, current);
        const oldRows = previous ? previous.split('\n') : [];
        const newRows = current ? current.split('\n') : [];
        expect(diff.lines.filter((line) => line.kind === 'unchanged')).toHaveLength(
          longestCommonSubsequence(oldRows, newRows),
        );
      }
    }
  });

  it('compares large disjoint and near-identical inputs', () => {
    const oldRows = Array.from({ length: 24_000 }, (_, index) => `old-${index}`);
    const newRows = oldRows.map((_, index) => `new-${index}`);
    const previous = oldRows.join('\n');
    const current = newRows.join('\n');
    const disjoint = compare(previous, current);

    expect(disjoint.lines).toHaveLength(oldRows.length + newRows.length);
    expect(disjoint.lines.every((line) => line.kind !== 'unchanged')).toBe(true);
    expectRoundTrip(disjoint, previous, current);

    const revisedRows = [...oldRows];
    revisedRows[12_000] = '修订';
    const revised = revisedRows.join('\n');
    const diff = compare(previous, revised);
    expect(diff.lines.filter((line) => line.kind !== 'unchanged')).toEqual([
      { kind: 'removed', text: 'old-12000' },
      { kind: 'added', text: '修订' },
    ]);
    expectRoundTrip(diff, previous, revised);
  });

  it('keeps ordered matches in a large rotation with different first and last lines', () => {
    const rows = Array.from({ length: 8_000 }, (_, index) => `line-${index}`);
    const previous = rows.join('\n');
    const current = [...rows.slice(1), rows[0]].join('\n');
    const diff = compare(previous, current);

    expect(diff.lines.filter((line) => line.kind !== 'unchanged')).toEqual([
      { kind: 'removed', text: 'line-0' },
      { kind: 'added', text: 'line-0' },
    ]);
    expectRoundTrip(diff, previous, current);
  });
});
