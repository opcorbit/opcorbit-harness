import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { scanSecrets } from './secret-redactor.js';

type TidyErrorCode =
  | 'INVALID_CLOCK'
  | 'PATH_OUTSIDE_ROOT'
  | 'MEMORY_FILE_MISSING'
  | 'SENSITIVE_CONTENT_DETECTED'
  | 'INVALID_OPTIONS';

export class MemoryTidyUpError extends Error {
  readonly code: TidyErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: TidyErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'MemoryTidyUpError';
    this.code = code;
    this.details = details;
  }
}

export interface MemoryTidyUpOptions {
  now?: Date | string | number;
  maxEntries?: number;
  dryRun?: boolean;
  beforeRenameHook?: (tempFilePath: string, targetFilePath: string) => void;
}

export interface MemoryTidyUpDiff {
  beforeSha256: string;
  afterSha256: string;
  beforeBytes: number;
  afterBytes: number;
  changed: boolean;
  totalEntriesBefore: number;
  totalEntriesAfter: number;
  deduplicatedCount: number;
  expiredRemovedCount: number;
  overflowPrunedCount: number;
  coreProtectedCount: number;
  coreProtectedOverflowCount: number;
  preservedInvalidExpiryCount: number;
}

export interface MemoryArchiveSnapshot {
  relativePath: string;
  sha256: string;
  bytes: number;
  createdAt: string;
}

export interface MemoryTidyUpResult {
  homeDirRel: string;
  executedAt: string;
  dryRun: boolean;
  archive: MemoryArchiveSnapshot | null;
  diff: MemoryTidyUpDiff;
  tidiedContent: string;
}

interface ParsedEntry {
  kind: 'entry';
  lines: string[];
  order: number;
  key: string;
  isExplicitCore: boolean;
  isCoreProtected: boolean;
  expiryState: 'none' | 'valid' | 'invalid';
  expiresEndMs: number | null;
  leadingDateMs: number | null;
}

type MarkdownBlock = { kind: 'verbatim'; lines: string[] } | ParsedEntry;

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const CORE_TAG_RE = /\[(?:CORE|PIN)\]|<!--\s*core\s*-->/i;
const EXPIRES_TAG_RE = /(?:\[|\(|<!--)?\s*\bexpires\s*:\s*([^\s\])>]+)\s*(?:\]|\)|-->)?/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LEADING_DATE_RE = /^\[?(\d{4}-\d{2}-\d{2})\]?(?:\s*[-:|—]\s*|\s+)/;

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function assertNonSymlinkContained(rootReal: string, targetAbs: string, kind: 'dir' | 'file', allowMissing = false): string | null {
  const st = fs.lstatSync(targetAbs, { throwIfNoEntry: false });
  if (!st) {
    if (allowMissing) return null;
    throw new MemoryTidyUpError(kind === 'file' ? 'MEMORY_FILE_MISSING' : 'PATH_OUTSIDE_ROOT', `Missing ${kind}: ${path.basename(targetAbs)}`);
  }
  if (st.isSymbolicLink() || (kind === 'dir' && !st.isDirectory())) {
    throw new MemoryTidyUpError('PATH_OUTSIDE_ROOT', `Invalid or symlink ${kind}: ${path.basename(targetAbs)}`);
  }
  if (kind === 'file' && !st.isFile()) {
    throw new MemoryTidyUpError('MEMORY_FILE_MISSING', `Expected file: ${path.basename(targetAbs)}`);
  }
  const real = fs.realpathSync(targetAbs);
  const rel = path.relative(rootReal, real);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new MemoryTidyUpError('PATH_OUTSIDE_ROOT', 'Resolved path escapes bots root boundary.');
  }
  return real;
}

function parseSafeRelSegments(relPath: string): string[] {
  if (!relPath?.trim() || relPath.includes('\0') || path.isAbsolute(relPath) || /^[A-Za-z]:[\\/]/.test(relPath) || relPath.startsWith('\\\\')) {
    throw new MemoryTidyUpError('PATH_OUTSIDE_ROOT', `Invalid homeDirRel: ${relPath}`);
  }
  const segs = relPath.replace(/\\/g, '/').replace(/\/+$/, '').split('/');
  if (segs.length === 0 || segs.some((s) => s === '' || s === '.' || s === '..')) {
    throw new MemoryTidyUpError('PATH_OUTSIDE_ROOT', `Unsafe path segment in homeDirRel: ${relPath}`);
  }
  return segs;
}

function parseStrictUtcDate(raw: string, endOfDay: boolean): number | null {
  const m = ISO_DATE_RE.exec(raw);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = endOfDay ? Date.UTC(y, mo - 1, d, 23, 59, 59, 999) : Date.UTC(y, mo - 1, d, 0, 0, 0, 0);
  const v = new Date(ms);
  return mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && v.getUTCFullYear() === y && v.getUTCMonth() + 1 === mo && v.getUTCDate() === d
    ? ms
    : null;
}

function writeExclusiveFsyncFile(filePath: string, content: string): void {
  const fd = fs.openSync(filePath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncDirSafe(dirPath: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== 'EINVAL' && code !== 'EISDIR' && code !== 'EBADF' && code !== 'EPERM' && code !== 'EROFS') throw err;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function isClosingFence(line: string, fence: string): boolean {
  const m = /^\s*(`{3,}|~{3,})[ \t]*$/.exec(line);
  return Boolean(m && m[1]?.[0] === fence[0] && (m[1]?.length ?? 0) >= fence.length);
}

function buildEntry(lines: string[], order: number): ParsedEntry {
  const text = lines.join('\n');
  const isExplicitCore = CORE_TAG_RE.test(text);
  const exp = EXPIRES_TAG_RE.exec(text);
  const expiresEndMs = exp ? parseStrictUtcDate((exp[1] ?? '').replace(/[,;.]+$/, ''), true) : null;
  const expiryState: 'none' | 'valid' | 'invalid' = !exp ? 'none' : expiresEndMs !== null ? 'valid' : 'invalid';
  const body0 = (lines[0] ?? '').replace(/^[-*]\s+/, '').replace(new RegExp(CORE_TAG_RE.source, 'gi'), '').trim();
  const lead = LEADING_DATE_RE.exec(body0);
  const key = [
    body0.replace(LEADING_DATE_RE, '').replace(/\s+/g, ' ').trim().toLowerCase(),
    ...lines.slice(1).map((l) => l.replace(/\s+/g, ' ').trim().toLowerCase()),
  ].join('\n');
  return {
    kind: 'entry',
    lines,
    order,
    key,
    isExplicitCore,
    isCoreProtected: isExplicitCore || expiryState !== 'valid',
    expiryState,
    expiresEndMs,
    leadingDateMs: lead ? parseStrictUtcDate(lead[1] ?? '', false) : null,
  };
}

function parseMarkdownBlocks(raw: string): { blocks: MarkdownBlock[]; hadTrailingNewline: boolean } {
  const hadTrailingNewline = raw.endsWith('\n');
  const norm = raw.replace(/\r\n/g, '\n');
  if (norm === '') return { blocks: [], hadTrailingNewline: false };
  const lines = (hadTrailingNewline ? norm.slice(0, -1) : norm).split('\n');
  const blocks: MarkdownBlock[] = [];
  let order = 0;

  for (let i = 0; i < lines.length; ) {
    const line = lines[i] ?? '';
    const fence = FENCE_OPEN_RE.exec(line)?.[1];
    if (fence) {
      const buf = [line];
      for (i++; i < lines.length; i++) {
        const cur = lines[i] ?? '';
        buf.push(cur);
        if (isClosingFence(cur, fence)) { i++; break; }
      }
      blocks.push({ kind: 'verbatim', lines: buf });
    } else if (/^[-*] +/.test(line)) {
      const buf = [line];
      let innerFence: string | null = null;
      for (i++; i < lines.length; i++) {
        const next = lines[i] ?? '';
        if (innerFence) {
          buf.push(next);
          if (isClosingFence(next, innerFence)) innerFence = null;
        } else if (/^[ \t]+\S/.test(next)) {
          buf.push(next);
          innerFence = /^[ \t]+(`{3,}|~{3,})/.exec(next)?.[1] ?? null;
        } else break;
      }
      blocks.push(buildEntry(buf, order++));
    } else {
      blocks.push({ kind: 'verbatim', lines: [line] });
      i++;
    }
  }
  return { blocks, hadTrailingNewline };
}

function shouldReplaceDuplicate(prev: ParsedEntry, next: ParsedEntry, nowMs: number): boolean {
  if (next.isExplicitCore !== prev.isExplicitCore) return next.isExplicitCore;
  const prevExp = !prev.isExplicitCore && prev.expiresEndMs !== null && nowMs > prev.expiresEndMs;
  const nextExp = !next.isExplicitCore && next.expiresEndMs !== null && nowMs > next.expiresEndMs;
  if (nextExp !== prevExp) return !nextExp;
  if (prev.leadingDateMs !== null && next.leadingDateMs !== null && next.leadingDateMs !== prev.leadingDateMs) {
    return next.leadingDateMs > prev.leadingDateMs;
  }
  if (prev.expiresEndMs !== null && next.expiresEndMs !== null && next.expiresEndMs !== prev.expiresEndMs) {
    return next.expiresEndMs > prev.expiresEndMs;
  }
  return true;
}

function ensureNonSymlinkDir(rootReal: string, dirAbs: string): string {
  if (!fs.lstatSync(dirAbs, { throwIfNoEntry: false })) fs.mkdirSync(dirAbs);
  return assertNonSymlinkContained(rootReal, dirAbs, 'dir')!;
}

export class MemoryTidyUpService {
  private readonly botsRootAbs: string;

  constructor(botsRootDir: string) {
    this.botsRootAbs = path.resolve(botsRootDir);
  }

  tidyUpBotMemory(homeDirRel: string, options: MemoryTidyUpOptions = {}): MemoryTidyUpResult {
    const now = options.now === undefined ? new Date() : options.now instanceof Date ? new Date(options.now.getTime()) : new Date(options.now);
    if (Number.isNaN(now.getTime())) throw new MemoryTidyUpError('INVALID_CLOCK', 'Invalid clock timestamp.');
    if (options.maxEntries !== undefined && (!Number.isInteger(options.maxEntries) || options.maxEntries < 1)) {
      throw new MemoryTidyUpError('INVALID_OPTIONS', 'maxEntries must be a positive integer.');
    }

    const rootStat = fs.lstatSync(this.botsRootAbs, { throwIfNoEntry: false });
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new MemoryTidyUpError('PATH_OUTSIDE_ROOT', 'Bots root directory is missing or forbidden symlink.');
    }
    const botsRootReal = fs.realpathSync(this.botsRootAbs);
    const segments = parseSafeRelSegments(homeDirRel);
    let botDirReal = botsRootReal;
    for (const seg of segments) botDirReal = assertNonSymlinkContained(botsRootReal, path.join(botDirReal, seg), 'dir')!;
    const memoryAbs = assertNonSymlinkContained(botsRootReal, path.join(botDirReal, 'MEMORY.md'), 'file')!;
    const memoryDirCandidate = path.join(botDirReal, 'memory');
    const memoryDirReal = assertNonSymlinkContained(botsRootReal, memoryDirCandidate, 'dir', true);
    if (memoryDirReal) assertNonSymlinkContained(botsRootReal, path.join(memoryDirReal, 'archive'), 'dir', true);

    const rawContent = fs.readFileSync(memoryAbs, 'utf8');
    const rawScan = scanSecrets(rawContent);
    if (rawScan.hasSecrets) {
      throw new MemoryTidyUpError('SENSITIVE_CONTENT_DETECTED', 'Sensitive secret detected in MEMORY.md.', { total: rawScan.total, byRule: rawScan.byRule });
    }

    const { blocks, hadTrailingNewline } = parseMarkdownBlocks(rawContent);
    const entries = blocks.filter((b): b is ParsedEntry => b.kind === 'entry');
    const kept = new Map<string, ParsedEntry>();
    const dropped = new Set<number>();
    const nowMs = now.getTime();
    let deduplicatedCount = 0;

    for (const entry of entries) {
      const existing = kept.get(entry.key);
      if (!existing) kept.set(entry.key, entry);
      else {
        deduplicatedCount++;
        if (shouldReplaceDuplicate(existing, entry, nowMs)) {
          dropped.add(existing.order);
          kept.set(entry.key, entry);
        } else dropped.add(entry.order);
      }
    }

    let expiredRemovedCount = 0;
    let preservedInvalidExpiryCount = 0;
    const surviving: ParsedEntry[] = [];
    for (const entry of entries) {
      if (dropped.has(entry.order)) continue;
      if (entry.expiryState === 'invalid') preservedInvalidExpiryCount++;
      if (!entry.isExplicitCore && entry.expiryState === 'valid' && entry.expiresEndMs !== null && nowMs > entry.expiresEndMs) {
        dropped.add(entry.order);
        expiredRemovedCount++;
      } else surviving.push(entry);
    }

    const coreProtected = surviving.filter((e) => e.isCoreProtected);
    const prunable = surviving.filter((e) => !e.isCoreProtected);
    const coreProtectedOverflowCount = options.maxEntries !== undefined ? Math.max(0, coreProtected.length - options.maxEntries) : 0;
    let overflowPrunedCount = 0;
    if (options.maxEntries !== undefined) {
      const allowed = Math.max(0, options.maxEntries - coreProtected.length);
      if (prunable.length > allowed) {
        const oldest = [...prunable].sort(
          (a, b) =>
            (a.leadingDateMs ?? a.expiresEndMs ?? Number.MAX_SAFE_INTEGER) - (b.leadingDateMs ?? b.expiresEndMs ?? Number.MAX_SAFE_INTEGER) ||
            (a.expiresEndMs ?? Number.MAX_SAFE_INTEGER) - (b.expiresEndMs ?? Number.MAX_SAFE_INTEGER) ||
            a.order - b.order,
        );
        for (const item of oldest.slice(0, prunable.length - allowed)) dropped.add(item.order);
        overflowPrunedCount = prunable.length - allowed;
      }
    }

    const rendered = blocks.flatMap((b) => (b.kind === 'entry' && dropped.has(b.order) ? [] : b.lines));
    const tidiedContent = rendered.length === 0 ? '' : rendered.join('\n') + (hadTrailingNewline ? '\n' : '');
    const afterScan = scanSecrets(tidiedContent);
    if (afterScan.hasSecrets) {
      throw new MemoryTidyUpError('SENSITIVE_CONTENT_DETECTED', 'Sensitive secret detected in tidied output.', { total: afterScan.total, byRule: afterScan.byRule });
    }

    const beforeSha256 = sha256Hex(rawContent);
    const afterSha256 = sha256Hex(tidiedContent);
    const changed = rawContent !== tidiedContent;
    const executedAt = now.toISOString();
    const dryRun = options.dryRun === true;
    let archive: MemoryArchiveSnapshot | null = null;

    if (!dryRun && changed) {
      const verifiedArchiveDir = ensureNonSymlinkDir(botsRootReal, path.join(ensureNonSymlinkDir(botsRootReal, memoryDirCandidate), 'archive'));
      const ts = executedAt.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
      const archiveName = `${ts}-${beforeSha256.slice(0, 8)}-${crypto.randomBytes(2).toString('hex')}.md`;
      writeExclusiveFsyncFile(path.join(verifiedArchiveDir, archiveName), rawContent);
      fsyncDirSafe(verifiedArchiveDir);
      archive = { relativePath: `memory/archive/${archiveName}`, sha256: beforeSha256, bytes: Buffer.byteLength(rawContent, 'utf8'), createdAt: executedAt };

      const tmpAbs = path.join(botDirReal, `.MEMORY.md.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`);
      let tmpCreated = false;
      try {
        writeExclusiveFsyncFile(tmpAbs, tidiedContent);
        tmpCreated = true;
        options.beforeRenameHook?.(tmpAbs, memoryAbs);
        fs.renameSync(tmpAbs, memoryAbs);
        tmpCreated = false;
        fsyncDirSafe(botDirReal);
      } finally {
        if (tmpCreated) {
          try { fs.unlinkSync(tmpAbs); } catch { /* ignore */ }
        }
      }
    }

    return {
      homeDirRel: segments.join('/'),
      executedAt,
      dryRun,
      archive,
      tidiedContent,
      diff: {
        beforeSha256,
        afterSha256,
        beforeBytes: Buffer.byteLength(rawContent, 'utf8'),
        afterBytes: Buffer.byteLength(tidiedContent, 'utf8'),
        changed,
        totalEntriesBefore: entries.length,
        totalEntriesAfter: surviving.length - overflowPrunedCount,
        deduplicatedCount,
        expiredRemovedCount,
        overflowPrunedCount,
        coreProtectedCount: coreProtected.length,
        coreProtectedOverflowCount,
        preservedInvalidExpiryCount,
      },
    };
  }
}
