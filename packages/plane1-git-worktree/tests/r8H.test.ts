import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractAnchorFromDiff, parseUnifiedDiff } from '../src/index';

type Snapshot = Readonly<Record<string, string>>;
type Side = 'old' | 'new';

function gitDiff(before: Snapshot, after: Snapshot, quotePath = true): string {
  const cwd = mkdtempSync(join(tmpdir(), 'r8h-diff-'));
  const git = (args: string[], input?: string) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd,
      encoding: 'utf8',
      input,
      env: {
        PATH: process.env.PATH,
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ALLOW_PROTOCOL: '',
      },
    });

  try {
    git(['init', '--quiet', '--template=']);
    const stage = (snapshot: Snapshot) => {
      git(['read-tree', '--empty']);
      const entries = Object.entries(snapshot).map(([filePath, content]) => {
        const object = git(['hash-object', '-w', '--stdin'], content).trim();
        return '100644 ' + object + '\t' + filePath + '\0';
      });
      git(['update-index', '-z', '--index-info'], entries.join(''));
    };
    stage(before);
    const beforeTree = git(['write-tree']).trim();
    stage(after);
    return git([
      '-c', 'core.quotePath=' + String(quotePath),
      'diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv',
      '--src-prefix=a/', '--dst-prefix=b/', '--unified=2',
      '--diff-algorithm=myers', '--no-indent-heuristic', '--find-renames',
      beforeTree, '--',
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function toFile(lines: readonly string[]): string {
  return lines.join('\n') + '\n';
}

const shared = Array.from({ length: 20 }, (_, idx) => 'unchanged policy ' + (idx + 1));
const updated = shared.map((line, idx) => {
  if (idx === 3) return 'activate review';
  if (idx === 15) return 'retain evidence';
  return line;
});
const plainPath = 'rules/review notes.md';

function rangeFixture() {
  const files = parseUnifiedDiff(gitDiff(
    { [plainPath]: toFile(shared) },
    { [plainPath]: toFile(updated) },
  ));
  expect(files[0]?.hunks).toHaveLength(2);
  return files;
}

describe('R8H baseline controls', () => {
  it('preserves ASCII paths containing spaces and the exact single and inclusive range snippets', () => {
    const files = rangeFixture();
    expect(files[0]).toMatchObject({
      filePath: plainPath, oldPath: plainPath, newPath: plainPath, status: 'modified',
    });
    const location = { filePath: plainPath, side: 'new', lineNumber: 4, contextLines: 0 } as const;
    const single = extractAnchorFromDiff(files, location);
    expect(single?.snippet).toBe('>    4 | +activate review');
    expect(single?.line).toEqual({
      kind: 'add', content: 'activate review', oldLineNumber: null, newLineNumber: 4,
    });
    expect(extractAnchorFromDiff(files, { ...location, endLineNumber: null })).toEqual(single);
    expect(extractAnchorFromDiff(files, { ...location, endLineNumber: 4 })).toEqual(single);
    expect(extractAnchorFromDiff(files, { ...location, endLineNumber: 6 })?.snippet).toBe([
      '>    4 | +activate review',
      '>    5 |  unchanged policy 5',
      '>    6 |  unchanged policy 6',
    ].join('\n'));
    expect(extractAnchorFromDiff(files, { ...location, lineNumber: 10 })).toBeNull();
    expect(extractAnchorFromDiff(files, { ...location, filePath: 'missing.md' })).toBeNull();
  });
});

describe('R8H regressions', () => {
  it('decodes real quotePath=true UTF-8 and anchors by the exact Chinese path', () => {
    const filePath = '资料/中文 复审𠮷🙂.md';
    const patch = gitDiff({ [filePath]: 'pending\n' }, { [filePath]: 'approved\n' });
    expect(patch).toMatch(/^\+\+\+ "b\/.*\\[0-3][0-7]{2}/m);
    const files = parseUnifiedDiff(patch);
    expect(files[0]).toMatchObject({
      filePath, oldPath: filePath, newPath: filePath, status: 'modified', language: 'markdown',
    });
    const anchor = extractAnchorFromDiff(files, { filePath, side: 'new', lineNumber: 1, contextLines: 0 });
    expect(anchor?.snippet).toBe('>    1 | +approved');
  });

  it('decodes Git C escapes once, distinguishing controls from literal backslashes', () => {
    const filePath = '资料/字面 \\t\\n\\344\\270\\255 "控"\t\n\r\x07\b\v\f.md';
    const before = { [filePath]: 'before\n' };
    const after = { [filePath]: 'after\n' };
    // Git still quotes controls, backslashes and double quotes with quotePath=false.
    for (const quotePath of [true, false]) {
      const patch = gitDiff(before, after, quotePath);
      expect(patch).toContain('\\a\\b\\v\\f');
      const files = parseUnifiedDiff(patch);
      expect(files[0]).toMatchObject({ filePath, oldPath: filePath, newPath: filePath });
      expect(extractAnchorFromDiff(files, { filePath, side: 'old', lineNumber: 1, contextLines: 0 })
        ?.snippet).toBe('>    1 | -before');
    }
  });

  it('preserves both names in renames with changes and anchors on either side', () => {
    const oldPath = '旧资料/规则 \\n.md';
    const newPath = '新目录/审核 "规则".md';
    const patch = gitDiff({ [oldPath]: toFile(shared) }, { [newPath]: toFile(updated) });
    expect(patch).toMatch(/^rename from "/m);
    expect(patch).toMatch(/^rename to "/m);
    const files = parseUnifiedDiff(patch);
    expect(files[0]).toMatchObject({ filePath: newPath, oldPath, newPath, status: 'renamed' });
    expect(extractAnchorFromDiff(files, { filePath: oldPath, side: 'old', lineNumber: 4, contextLines: 0 })
      ?.snippet).toBe('>    4 | -unchanged policy 4');
    expect(extractAnchorFromDiff(files, { filePath: newPath, side: 'new', lineNumber: 4, contextLines: 0 })
      ?.snippet).toBe('>    4 | +activate review');
  });

  it('preserves mixed quoting, boundary spaces and paths found only in file headers', () => {
    const content = toFile(shared);
    const rawPath = ' a/old b/notes.md ';
    const quotedPath = 'a/新 规则.md';
    for (const [oldPath, newPath] of [[rawPath, quotedPath], [quotedPath, rawPath]] as const) {
      const patch = gitDiff({ [oldPath]: content }, { [newPath]: content });
      expect(patch).not.toMatch(/^--- /m);
      const files = parseUnifiedDiff(patch);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatchObject({ filePath: newPath, oldPath, newPath, status: 'renamed', hunks: [] });
    }

    const rawHeaderPath = ' assets/old b/blob ';
    const quotedHeaderPath = '资产/图片 "实际".dat';
    const files = parseUnifiedDiff(gitDiff(
      { [rawHeaderPath]: 'one\0', [quotedHeaderPath]: 'two\0' },
      { [rawHeaderPath]: 'three\0', [quotedHeaderPath]: 'four\0' },
    ));
    expect(files).toHaveLength(2);
    for (const filePath of [rawHeaderPath, quotedHeaderPath]) {
      expect(files.find(file => file.filePath === filePath)).toMatchObject({
        filePath, oldPath: filePath, newPath: filePath, status: 'modified', isBinary: true, hunks: [],
      });
    }

    const spacedFile = ' notes/review.md ';
    const [added] = parseUnifiedDiff(gitDiff({}, { [spacedFile]: 'added\n' }));
    expect(added).toMatchObject({ filePath: spacedFile, oldPath: null, newPath: spacedFile, status: 'added' });
    const [deleted] = parseUnifiedDiff(gitDiff({ [spacedFile]: 'deleted\n' }, {}));
    expect(deleted).toMatchObject({ filePath: spacedFile, oldPath: spacedFile, newPath: null, status: 'deleted' });
  });

  it('returns null for a missing end on the selected side', () => {
    const files = rangeFixture();
    expect(extractAnchorFromDiff(files, {
      filePath: plainPath, side: 'new', lineNumber: 4, endLineNumber: 10,
    })).toBeNull();
    const sideOnly = parseUnifiedDiff(gitDiff({ [plainPath]: 'first\nsecond\n' }, { [plainPath]: 'merged\n' }));
    expect(extractAnchorFromDiff(sideOnly, {
      filePath: plainPath, side: 'new', lineNumber: 1, endLineNumber: 2,
    })).toBeNull();
  });

  it('returns null for a reversed range even when both endpoints exist', () => {
    expect(extractAnchorFromDiff(rangeFixture(), {
      filePath: plainPath, side: 'old', lineNumber: 5, endLineNumber: 4,
    })).toBeNull();
  });

  it('returns null when both endpoints exist in separate hunks', () => {
    expect(extractAnchorFromDiff(rangeFixture(), {
      filePath: plainPath, side: 'new', lineNumber: 4, endLineNumber: 16,
    })).toBeNull();
  });
});

type FixtureRow = {
  mark: ' ' | '-' | '+';
  text: string;
  old: number | null;
  new: number | null;
};

function matrixFixture(first: readonly [number, number], second: readonly [number, number]) {
  const before: string[] = [];
  const after: string[] = [];

  // Build the expected displayed rows from the planned edits and the two file
  // snapshots. The oracle never reads the emitted patch or parsed diff.
  const region = (name: string, [deletes, adds]: readonly [number, number]) => {
    const rows: FixtureRow[] = [];
    const context = (position: string) => {
      for (const action of ['check', 'confirm']) {
        const text = action + ' ' + position + ' ' + name;
        rows.push({ mark: ' ', text, old: before.push(text), new: after.push(text) });
      }
    };
    context('before');
    for (let n = 1; n <= deletes; n++) {
      const text = 'retire ' + name + ' policy ' + n;
      rows.push({ mark: '-', text, old: before.push(text), new: null });
    }
    for (let n = 1; n <= adds; n++) {
      const text = 'publish ' + name + ' revision ' + n;
      rows.push({ mark: '+', text, old: null, new: after.push(text) });
    }
    context('after');
    return rows;
  };

  const firstRows = region('intake', first);
  const gap = Array.from({ length: 5 }, (_, n) => 'unmodified handoff stage ' + n);
  before.push(...gap);
  after.push(...gap);
  const secondRows = region('release', second);
  return { before: toFile(before), after: toFile(after), hunks: [firstRows, secondRows] };
}

describe('R8H matrix', () => {
  it('checks distinct real Git selections against the independent edit plan', () => {
    const shapes = [
      matrixFixture([6, 7], [6, 5]),
      matrixFixture([4, 6], [8, 4]),
      matrixFixture([8, 5], [5, 7]),
    ];
    const semantics = new Set<string>();
    // Keep exercising every case on the original parser even if failures repeat.
    const mismatches: string[] = [];
    let mismatchCount = 0;
    let caseCount = 0;

    for (const fixture of shapes) {
      const files = parseUnifiedDiff(gitDiff(
        { [plainPath]: fixture.before }, { [plainPath]: fixture.after },
      ));
      expect(files[0]?.hunks).toHaveLength(fixture.hunks.length);
      for (const side of ['old', 'new'] satisfies Side[]) {
        const endCandidates = Array.from(
          { length: fixture[side === 'old' ? 'before' : 'after'].split('\n').length + 1 },
          (_, index) => index + 1,
        );
        for (const rows of fixture.hunks) {
          for (const [startIndex, startRow] of rows.entries()) {
            const start = startRow[side];
            if (start === null) continue;
            for (const end of endCandidates) {
              const endIndex = rows.findIndex(row => row[side] === end);
              const valid = endIndex >= startIndex;
              const radius = valid ? (start + end) % 3 : 0;
              const expectedWindow = valid ? rows.slice(
                Math.max(0, startIndex - radius),
                endIndex + radius + 1,
              ) : null;
              const expectedSnippet = expectedWindow?.map((row) => {
                const index = rows.indexOf(row);
                const pointer = index >= startIndex && index <= endIndex ? '>' : ' ';
                const number = row[side] ?? row[side === 'old' ? 'new' : 'old'];
                return pointer + ' ' + String(number).padStart(4, ' ') + ' | ' + row.mark + row.text;
              }).join('\n');

              semantics.add(JSON.stringify([fixture.before, fixture.after, side, start, end, radius]));
              caseCount++;
              const actual = extractAnchorFromDiff(files, {
                filePath: plainPath, side, lineNumber: start, endLineNumber: end, contextLines: radius,
              });
              const agrees = valid
                ? actual?.snippet === expectedSnippet && actual?.line.content === startRow.text &&
                  actual.line.oldLineNumber === startRow.old && actual.line.newLineNumber === startRow.new
                : actual === null;
              if (!agrees) {
                mismatchCount++;
                if (mismatches.length < 6) {
                  mismatches.push(JSON.stringify({
                    side, start, end, radius, expected: expectedSnippet ?? null, actual: actual?.snippet ?? null,
                  }));
                }
              }
            }
          }
        }
      }
    }

    expect(semantics.size).toBe(caseCount);
    expect(caseCount).toBeGreaterThanOrEqual(1024);
    console.log('R8H_CASES=' + caseCount);
    expect(mismatchCount, mismatches.join('\n')).toBe(0);
  });
});
