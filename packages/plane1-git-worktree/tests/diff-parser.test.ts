import { describe, expect, it } from 'vitest';
import {
  buildUntrackedFileDiff,
  detectShikiLanguage,
  extractAnchorFromDiff,
  parseUnifiedDiff,
} from '../src/index';

describe('diff-parser', () => {
  it('detects Shiki languages from file extensions and special filenames', () => {
    expect(detectShikiLanguage('src/engine.ts')).toBe('typescript');
    expect(detectShikiLanguage('components/DiffPane.tsx')).toBe('tsx');
    expect(detectShikiLanguage('sql/001_plane1_git_worktree.sql')).toBe('sql');
    expect(detectShikiLanguage('scripts/check.py')).toBe('python');
    expect(detectShikiLanguage('native/core.rs')).toBe('rust');
    expect(detectShikiLanguage('deploy/Dockerfile')).toBe('dockerfile');
    expect(detectShikiLanguage('Makefile')).toBe('makefile');
    expect(detectShikiLanguage('notes/README.unknownext')).toBe('text');
  });

  it('parses multi-hunk unified diffs, renames, deletions, binary files, and no-newline markers', () => {
    const sampleDiff = [
      'diff --git a/src/calc.ts b/src/calc.ts',
      'index 1111111..2222222 100644',
      '--- a/src/calc.ts',
      '+++ b/src/calc.ts',
      '@@ -1,4 +1,5 @@ export function add',
      ' export function add(a: number, b: number): number {',
      '-  return a + b;',
      '+  if (!Number.isFinite(a) || !Number.isFinite(b)) {',
      '+    throw new RangeError("finite numbers required");',
      '+  }',
      '+  return a + b;',
      ' }',
      '@@ -12,2 +13,2 @@ export function mul',
      '-export const factor = 2;',
      '+export const factor = 3;',
      '\\ No newline at end of file',
      'diff --git a/old/name.md b/docs/new-name.md',
      'similarity index 95%',
      'rename from old/name.md',
      'rename to docs/new-name.md',
      '--- a/old/name.md',
      '+++ b/docs/new-name.md',
      '@@ -1 +1 @@',
      '-Old Title',
      '+New Title',
      'diff --git a/assets/logo.png b/assets/logo.png',
      'new file mode 100644',
      'Binary files /dev/null and b/assets/logo.png differ',
      'diff --git a/legacy.js b/legacy.js',
      'deleted file mode 100644',
      '--- a/legacy.js',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-const oldFlag = true;',
      '-module.exports = oldFlag;',
      '',
    ].join('\n');

    const files = parseUnifiedDiff(sampleDiff);
    expect(files).toHaveLength(4);

    const calc = files[0]!;
    expect(calc.filePath).toBe('src/calc.ts');
    expect(calc.status).toBe('modified');
    expect(calc.language).toBe('typescript');
    expect(calc.additions).toBe(5);
    expect(calc.deletions).toBe(2);
    expect(calc.hunks).toHaveLength(2);

    const firstHunk = calc.hunks[0]!;
    expect(firstHunk.sectionHeading).toBe('export function add');
    expect(firstHunk.lines[0]).toEqual({
      kind: 'context',
      content: 'export function add(a: number, b: number): number {',
      oldLineNumber: 1,
      newLineNumber: 1,
    });
    expect(firstHunk.lines[1]).toEqual({
      kind: 'delete',
      content: '  return a + b;',
      oldLineNumber: 2,
      newLineNumber: null,
    });
    expect(firstHunk.lines[2]).toEqual({
      kind: 'add',
      content: '  if (!Number.isFinite(a) || !Number.isFinite(b)) {',
      oldLineNumber: null,
      newLineNumber: 2,
    });

    const secondHunk = calc.hunks[1]!;
    expect(secondHunk.lines[1]?.noNewlineAtEndOfFile).toBe(true);

    const renamed = files[1]!;
    expect(renamed.status).toBe('renamed');
    expect(renamed.oldPath).toBe('old/name.md');
    expect(renamed.newPath).toBe('docs/new-name.md');
    expect(renamed.language).toBe('markdown');

    const binary = files[2]!;
    expect(binary.isBinary).toBe(true);
    expect(binary.status).toBe('added');

    const deleted = files[3]!;
    expect(deleted.status).toBe('deleted');
    expect(deleted.newPath).toBeNull();
    expect(deleted.deletions).toBe(2);
    expect(deleted.language).toBe('javascript');

    const anchor = extractAnchorFromDiff(files, {
      filePath: 'src/calc.ts',
      side: 'new',
      lineNumber: 3,
      contextLines: 1,
    });
    expect(anchor).not.toBeNull();
    expect(anchor?.hunk.header).toContain('@@ -1,4 +1,5 @@');
    expect(anchor?.snippet).toContain('throw new RangeError');
  });

  it('builds synthetic untracked diff previews for text, empty, and binary buffers', () => {
    const textDiff = buildUntrackedFileDiff(
      'src/new-helper.ts',
      Buffer.from('export const a = 1;\nexport const b = 2;\n', 'utf8'),
    );
    expect(textDiff.status).toBe('untracked');
    expect(textDiff.isUntracked).toBe(true);
    expect(textDiff.language).toBe('typescript');
    expect(textDiff.additions).toBe(2);
    expect(textDiff.hunks).toHaveLength(1);
    expect(textDiff.hunks[0]?.lines[1]?.newLineNumber).toBe(2);

    const emptyDiff = buildUntrackedFileDiff('empty.txt', Buffer.alloc(0));
    expect(emptyDiff.hunks).toHaveLength(0);
    expect(emptyDiff.additions).toBe(0);

    const binDiff = buildUntrackedFileDiff(
      'blob.bin',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    );
    expect(binDiff.isBinary).toBe(true);
    expect(binDiff.hunks).toHaveLength(0);
  });
});
