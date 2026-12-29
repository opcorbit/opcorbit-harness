import path from 'node:path';
import type {
  DiffFile,
  DiffFileStatus,
  DiffHunk,
  DiffLine,
  DiffSide,
} from './types';

const EXTENSION_TO_SHIKI_LANG: Readonly<Record<string, string>> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'jsx',
  '.json': 'json',
  '.jsonc': 'jsonc',
  '.sql': 'sql',
  '.md': 'markdown',
  '.mdx': 'mdx',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'xml',
  '.svg': 'xml',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.toml': 'toml',
  '.ini': 'ini',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.swift': 'swift',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.java': 'java',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.cs': 'csharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.graphql': 'graphql',
  '.gql': 'graphql',
  '.prisma': 'prisma',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.proto': 'proto',
  '.tf': 'hcl',
};

const BASENAME_TO_SHIKI_LANG: Readonly<Record<string, string>> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  gnumakefile: 'makefile',
  '.gitignore': 'ignore',
  '.dockerignore': 'ignore',
  '.env.example': 'dotenv',
};

/**
 * Map a repository-relative file path to a Shiki syntax highlighting language ID.
 */
export function detectShikiLanguage(filePath: string): string {
  const base = path.posix.basename(filePath).toLowerCase();
  const byBase = BASENAME_TO_SHIKI_LANG[base];
  if (byBase) {
    return byBase;
  }
  const ext = path.posix.extname(base);
  if (ext && EXTENSION_TO_SHIKI_LANG[ext]) {
    return EXTENSION_TO_SHIKI_LANG[ext];
  }
  return 'text';
}

const GIT_PATH_ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '"': '"',
  '\\': '\\',
};

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) {
    return raw;
  }

  // Each octal escape encodes a byte. Decode a run together to preserve UTF-8
  // code points. The single replacement pass leaves escaped backslashes literal.
  return raw.slice(1, -1).replace(/(?:\\[0-3][0-7]{2})+|\\[abfnrtv"\\]/g, (escaped) => {
    if (escaped.length === 2) {
      return GIT_PATH_ESCAPES[escaped.slice(1)] ?? escaped;
    }
    const bytes = escaped.split('\\').slice(1).map((octal) => Number.parseInt(octal, 8));
    return Buffer.from(bytes).toString('utf8');
  });
}

function stripDiffPrefix(rawPath: string, expectedPrefix: 'a/' | 'b/'): string | null {
  const unquoted = unquoteGitPath(rawPath);
  if (unquoted === '/dev/null') {
    return null;
  }
  if (unquoted.startsWith(expectedPrefix)) {
    return unquoted.slice(expectedPrefix.length);
  }
  return unquoted;
}

function parseDiffGitHeader(line: string): { oldPath: string; newPath: string } | null {
  if (!line.startsWith('diff --git ')) {
    return null;
  }
  const rest = line.slice('diff --git '.length);

  // For a path with no rename, Git uses the same spelling on both sides.
  // An unquoted filename can itself contain the apparent " b/" separator.
  const middle = Math.floor(rest.length / 2);
  if (rest.startsWith('a/') && rest.slice(middle, middle + 3) === ' b/') {
    const oldPath = rest.slice(2, middle);
    const newPath = rest.slice(middle + 3);
    if (oldPath === newPath) {
      return { oldPath, newPath };
    }
  }

  // Git decides whether to quote each side independently.
  const match = rest.match(/^("(?:\\.|[^"\\])*"|a\/[^"]*) ("(?:\\.|[^"\\])*"|b\/[^"]*)$/);
  if (match?.[1] && match[2]) {
    return {
      oldPath: stripDiffPrefix(match[1], 'a/') ?? unquoteGitPath(match[1]),
      newPath: stripDiffPrefix(match[2], 'b/') ?? unquoteGitPath(match[2]),
    };
  }

  const parts = rest.split(' ');
  if (parts.length >= 2 && parts[0] && parts[1]) {
    return {
      oldPath: stripDiffPrefix(parts[0], 'a/') ?? parts[0],
      newPath: stripDiffPrefix(parts[1], 'b/') ?? parts[1],
    };
  }
  return null;
}

function parseFileMarkerPath(line: string, expectedPrefix: 'a/' | 'b/'): string | null {
  // Git terminates a space-containing unquoted path with a tab in ---/+++ fields.
  const pathField = line.slice(4).split('\t', 1)[0] ?? '';
  return stripDiffPrefix(pathField, expectedPrefix);
}

const HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s?(.*))?$/;

/**
 * Parse real `git diff --unified=3` output into strongly typed
 * `DiffFile[] -> DiffHunk[] -> DiffLine[]` structures with exact old/new line numbers.
 */
export function parseUnifiedDiff(rawDiff: string): DiffFile[] {
  const normalized = rawDiff.replace(/\r\n/g, '\n');
  if (normalized.trim().length === 0) {
    return [];
  }

  const lines = normalized.split('\n');
  // Remove trailing empty element produced by final newline
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const files: DiffFile[] = [];
  let currentFile: DiffFile | null = null;
  let currentHunk: DiffHunk | null = null;
  let oldLineCursor = 0;
  let newLineCursor = 0;

  const finalizeCurrentFile = () => {
    if (!currentFile) return;
    currentFile.filePath =
      currentFile.newPath ?? currentFile.oldPath ?? currentFile.filePath;
    currentFile.language = detectShikiLanguage(currentFile.filePath);
    files.push(currentFile);
    currentFile = null;
    currentHunk = null;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      finalizeCurrentFile();
      const parsedHeader = parseDiffGitHeader(line);
      const oldPath = parsedHeader?.oldPath ?? null;
      const newPath = parsedHeader?.newPath ?? null;
      const filePath = newPath ?? oldPath ?? '';
      currentFile = {
        filePath,
        oldPath,
        newPath,
        status: 'modified',
        language: detectShikiLanguage(filePath),
        isBinary: false,
        isUntracked: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      continue;
    }

    if (!currentFile) {
      continue;
    }

    // File-level metadata headers (prior to or outside hunks)
    if (currentHunk === null) {
      if (line.startsWith('new file mode ')) {
        currentFile.status = 'added';
        currentFile.oldPath = null;
        continue;
      }
      if (line.startsWith('deleted file mode ')) {
        currentFile.status = 'deleted';
        currentFile.newPath = null;
        continue;
      }
      if (line.startsWith('rename from ')) {
        currentFile.status = 'renamed';
        currentFile.oldPath = unquoteGitPath(line.slice('rename from '.length));
        continue;
      }
      if (line.startsWith('rename to ')) {
        currentFile.status = 'renamed';
        currentFile.newPath = unquoteGitPath(line.slice('rename to '.length));
        currentFile.filePath = currentFile.newPath;
        continue;
      }
      if (line.startsWith('copy from ')) {
        currentFile.status = 'copied';
        currentFile.oldPath = unquoteGitPath(line.slice('copy from '.length));
        continue;
      }
      if (line.startsWith('copy to ')) {
        currentFile.status = 'copied';
        currentFile.newPath = unquoteGitPath(line.slice('copy to '.length));
        currentFile.filePath = currentFile.newPath;
        continue;
      }
      if (
        line.startsWith('Binary files ') ||
        line === 'GIT binary patch'
      ) {
        currentFile.isBinary = true;
        continue;
      }
      if (line.startsWith('--- ')) {
        const parsedOld = parseFileMarkerPath(line, 'a/');
        currentFile.oldPath = parsedOld;
        if (parsedOld === null) {
          currentFile.status = 'added';
        }
        continue;
      }
      if (line.startsWith('+++ ')) {
        const parsedNew = parseFileMarkerPath(line, 'b/');
        currentFile.newPath = parsedNew;
        if (parsedNew === null) {
          currentFile.status = 'deleted';
        } else {
          currentFile.filePath = parsedNew;
        }
        continue;
      }
    }

    // Hunk header
    const hunkMatch = line.match(HUNK_HEADER_REGEX);
    if (hunkMatch && hunkMatch[1] && hunkMatch[3]) {
      const oldStart = Number.parseInt(hunkMatch[1], 10);
      const oldLines =
        hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3], 10);
      const newLines =
        hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      const headingRaw = hunkMatch[5]?.trim() ?? '';

      currentHunk = {
        header: line,
        oldStart,
        oldLines,
        newStart,
        newLines,
        sectionHeading: headingRaw.length > 0 ? headingRaw : null,
        lines: [],
      };
      currentFile.hunks.push(currentHunk);
      oldLineCursor = oldStart;
      newLineCursor = newStart;
      continue;
    }

    if (!currentHunk) {
      continue;
    }

    if (line.startsWith('\\ No newline at end of file')) {
      const prev = currentHunk.lines[currentHunk.lines.length - 1];
      if (prev) {
        prev.noNewlineAtEndOfFile = true;
      }
      continue;
    }

    const prefix = line[0];
    if (prefix === '+') {
      currentHunk.lines.push({
        kind: 'add',
        content: line.slice(1),
        oldLineNumber: null,
        newLineNumber: newLineCursor,
      });
      newLineCursor += 1;
      currentFile.additions += 1;
    } else if (prefix === '-') {
      currentHunk.lines.push({
        kind: 'delete',
        content: line.slice(1),
        oldLineNumber: oldLineCursor,
        newLineNumber: null,
      });
      oldLineCursor += 1;
      currentFile.deletions += 1;
    } else if (prefix === ' ') {
      currentHunk.lines.push({
        kind: 'context',
        content: line.slice(1),
        oldLineNumber: oldLineCursor,
        newLineNumber: newLineCursor,
      });
      oldLineCursor += 1;
      newLineCursor += 1;
    } else if (line === '') {
      // Defensive handling for empty context lines emitted without leading space
      currentHunk.lines.push({
        kind: 'context',
        content: '',
        oldLineNumber: oldLineCursor,
        newLineNumber: newLineCursor,
      });
      oldLineCursor += 1;
      newLineCursor += 1;
    }
  }

  finalizeCurrentFile();
  return files;
}

/**
 * Inspect the initial bytes of a buffer to detect binary payloads.
 */
export function isBinaryBuffer(buffer: Buffer): boolean {
  const checkLength = Math.min(buffer.length, 8192);
  for (let i = 0; i < checkLength; i++) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

/**
 * Construct a synthetic `DiffFile` preview for an untracked new file so
 * reviewers can inspect and attach inline comments to newly created files
 * identically to tracked diffs.
 */
export function buildUntrackedFileDiff(
  relPath: string,
  contentBuffer: Buffer,
  options: { maxBytes?: number; status?: DiffFileStatus } = {},
): DiffFile {
  const maxBytes = options.maxBytes ?? 512 * 1024;
  const status: DiffFileStatus = options.status ?? 'untracked';
  const language = detectShikiLanguage(relPath);

  if (contentBuffer.length > maxBytes || isBinaryBuffer(contentBuffer)) {
    return {
      filePath: relPath,
      oldPath: null,
      newPath: relPath,
      status,
      language,
      isBinary: true,
      isUntracked: true,
      additions: 0,
      deletions: 0,
      hunks: [],
    };
  }

  if (contentBuffer.length === 0) {
    return {
      filePath: relPath,
      oldPath: null,
      newPath: relPath,
      status,
      language,
      isBinary: false,
      isUntracked: true,
      additions: 0,
      deletions: 0,
      hunks: [],
    };
  }

  const text = contentBuffer.toString('utf8').replace(/\r\n/g, '\n');
  const endsWithNewline = text.endsWith('\n');
  const rawLines = text.split('\n');
  if (endsWithNewline) {
    rawLines.pop();
  }

  const diffLines: DiffLine[] = rawLines.map((content, idx) => ({
    kind: 'add',
    content,
    oldLineNumber: null,
    newLineNumber: idx + 1,
    ...(idx === rawLines.length - 1 && !endsWithNewline
      ? { noNewlineAtEndOfFile: true }
      : {}),
  }));

  const hunk: DiffHunk = {
    header: `@@ -0,0 +1,${diffLines.length} @@`,
    oldStart: 0,
    oldLines: 0,
    newStart: 1,
    newLines: diffLines.length,
    sectionHeading: null,
    lines: diffLines,
  };

  return {
    filePath: relPath,
    oldPath: null,
    newPath: relPath,
    status,
    language,
    isBinary: false,
    isUntracked: true,
    additions: diffLines.length,
    deletions: 0,
    hunks: [hunk],
  };
}

export interface ExtractedDiffAnchor {
  file: DiffFile;
  hunk: DiffHunk;
  line: DiffLine;
  snippet: string;
}

/**
 * Locate an exact `(filePath, side, lineNumber)` anchor inside parsed diffs
 * and format surrounding context lines for inline review or worker fix prompts.
 * A range requires ordered endpoints on the requested side of the same hunk.
 */
export function extractAnchorFromDiff(
  diffFiles: readonly DiffFile[],
  params: {
    filePath: string;
    side: DiffSide;
    lineNumber: number;
    endLineNumber?: number | null;
    contextLines?: number;
  },
): ExtractedDiffAnchor | null {
  const file = diffFiles.find(
    (f) =>
      f.filePath === params.filePath ||
      f.newPath === params.filePath ||
      f.oldPath === params.filePath,
  );
  if (!file) {
    return null;
  }

  const contextRadius = Math.max(0, params.contextLines ?? 3);
  const targetEnd = params.endLineNumber ?? params.lineNumber;

  if (targetEnd < params.lineNumber) {
    return null;
  }

  const lineNumberKey = params.side === 'old' ? 'oldLineNumber' : 'newLineNumber';
  for (const hunk of file.hunks) {
    const startIdx = hunk.lines.findIndex((line) => line[lineNumberKey] === params.lineNumber);
    if (startIdx === -1) {
      continue;
    }

    const endIdx = targetEnd === params.lineNumber
      ? startIdx
      : hunk.lines.findIndex((line) => line[lineNumberKey] === targetEnd);
    if (endIdx < startIdx) {
      return null;
    }

    const sliceStart = Math.max(0, startIdx - contextRadius);
    const sliceEnd = Math.min(hunk.lines.length - 1, endIdx + contextRadius);
    const formattedLines: string[] = [];

    for (let i = sliceStart; i <= sliceEnd; i++) {
      const current = hunk.lines[i];
      if (!current) continue;
      const marker =
        current.kind === 'add' ? '+' : current.kind === 'delete' ? '-' : ' ';
      const lineNo =
        params.side === 'old'
          ? (current.oldLineNumber ?? current.newLineNumber ?? 0)
          : (current.newLineNumber ?? current.oldLineNumber ?? 0);
      const pointer = i >= startIdx && i <= endIdx ? '>' : ' ';
      formattedLines.push(`${pointer} ${String(lineNo).padStart(4, ' ')} | ${marker}${current.content}`);
    }

    const targetLine = hunk.lines[startIdx];
    if (!targetLine) continue;

    return {
      file,
      hunk,
      line: targetLine,
      snippet: formattedLines.join('\n'),
    };
  }

  return null;
}
