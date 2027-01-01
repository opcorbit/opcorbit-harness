import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets, scanSecrets, type SecretRuleId, type SecretScanResult } from './secret-redactor.js';

export type BotImportSourceKind = 'openclaw' | 'hermes' | 'orca' | 'local_draft';

export type BotImportErrorCode =
  | 'INVALID_SOURCE_DIR'
  | 'SOURCE_NOT_FOUND'
  | 'INVALID_OPTIONS'
  | 'INVALID_BOT_SLUG'
  | 'UNREDACTED_SECRET_DETECTED'
  | 'PLAN_SECURITY_CHECK_FAILED'
  | 'INVALID_PLAN'
  | 'PATH_OUTSIDE_ROOT'
  | 'DUPLICATE_TARGET_PATH'
  | 'TARGET_ALREADY_EXISTS';

export class BotImportError extends Error {
  readonly code: BotImportErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: BotImportErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'BotImportError';
    this.code = code;
    this.details = details;
  }
}

export interface BotImportEntry {
  relativePath: string;
  sourceBytes: number;
  sanitizedBytes: number;
  sourceSha256: string;
  sanitizedSha256: string;
  redactionCount: number;
  byRuleCounts: Partial<Record<SecretRuleId, number>>;
  sanitizedContent: string;
}

export interface BotImportSecurityReceipt {
  totalFilesScanned: number;
  totalSecretsRedacted: number;
  byRuleCounts: Partial<Record<SecretRuleId, number>>;
  skippedSymlinks: string[];
  skippedSpecialFiles: string[];
  skippedOversizedFiles: string[];
  skippedBinaryFiles: string[];
  truncatedByFileLimit: boolean;
  plaintextLeakCheckPassed: boolean;
}

export interface BotImportPlan {
  botSlug: string;
  sourceKind: BotImportSourceKind;
  detectedSourceKind: BotImportSourceKind;
  plannedAt: string;
  entries: BotImportEntry[];
  receipt: BotImportSecurityReceipt;
}

export interface BotImportScanOptions {
  botSlug?: string;
  sourceHint?: BotImportSourceKind;
  maxFiles?: number;
  maxFileBytes?: number;
  now?: Date | string | number;
}

export interface BotImportApplyOptions {
  overwrite?: boolean;
  now?: Date | string | number;
}

export interface BotImportApplyResult {
  botSlug: string;
  sourceKind: BotImportSourceKind;
  targetBotDirRel: string;
  appliedAt: string;
  writtenFiles: string[];
  overwrittenFiles: string[];
  totalBytesWritten: number;
  receipt: BotImportSecurityReceipt;
}

const DEFAULT_MAX_FILES = 200;
const DEFAULT_MAX_FILE_BYTES = 1_048_576;
const MAX_DIR_DEPTH = 32;
const BOT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VALID_SOURCE_KINDS = new Set<string>(['openclaw', 'hermes', 'orca', 'local_draft']);
const SAFE_EXT_RE = /^(\.[A-Za-z0-9]{1,8})$/;
const EMBEDDED_PREFIX_BOUNDARY_RE = new RegExp(
  `([A-Za-z0-9_-])[-_.](?=(?:${['sk[-_]', 'gh[pousr]_', 'github_pat_', `${'AI'}za`, `${'AK'}IA`, 'xox[baprs]-', 'eyJ'].join('|')}))`,
  'g',
);

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function foldPathKey(relPosix: string): string {
  return relPosix.normalize('NFC').toLowerCase();
}

function makeTempFileName(): string {
  return `.import.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
}

function resolveClock(now: unknown): Date {
  if (now === undefined) return new Date();
  if (!(now instanceof Date) && typeof now !== 'string' && typeof now !== 'number') {
    throw new BotImportError('INVALID_OPTIONS', 'Clock timestamp must be a Date, string, or finite number.');
  }
  if (typeof now === 'number' && !Number.isFinite(now)) {
    throw new BotImportError('INVALID_OPTIONS', 'Clock timestamp must be a finite number.');
  }
  const parsed = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  if (Number.isNaN(parsed.getTime())) throw new BotImportError('INVALID_OPTIONS', 'Invalid clock timestamp.');
  return parsed;
}

function isPathWithinRoot(rootReal: string, candidateReal: string): boolean {
  const rel = path.relative(rootReal, candidateReal);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function extractSafeExtension(segment: string): string {
  const dotIdx = segment.lastIndexOf('.');
  if (dotIdx <= 0) return '';
  const ext = segment.slice(dotIdx);
  return SAFE_EXT_RE.test(ext) ? ext : '';
}

function scanPathSegmentForSecrets(segment: string): SecretScanResult {
  const direct = scanSecrets(segment);
  if (direct.hasSecrets) return direct;

  const candidates = new Set<string>();
  const lastDot = segment.lastIndexOf('.');
  if (lastDot > 0) candidates.add(segment.slice(0, lastDot));
  const firstDot = segment.indexOf('.');
  if (firstDot > 0) candidates.add(segment.slice(0, firstDot));

  const expandedDirect = segment.replace(EMBEDDED_PREFIX_BOUNDARY_RE, '$1 ');
  if (expandedDirect !== segment) candidates.add(expandedDirect);

  for (const base of [...candidates]) {
    const exp = base.replace(EMBEDDED_PREFIX_BOUNDARY_RE, '$1 ');
    if (exp !== base) candidates.add(exp);
  }

  for (const candidate of candidates) {
    const scan = scanSecrets(candidate);
    if (scan.hasSecrets) return scan;
  }
  return direct;
}

function sanitizePathSegmentForSecrets(
  segment: string,
  cache: Map<string, string>,
  recordHit: (scan: SecretScanResult) => void,
): string {
  const cached = cache.get(segment);
  if (cached !== undefined) return cached;

  const scan = scanPathSegmentForSecrets(segment);
  if (!scan.hasSecrets) {
    cache.set(segment, segment);
    return segment;
  }

  recordHit(scan);
  const safeExt = extractSafeExtension(segment);
  const replacement = `redacted-${sha256Hex(segment).slice(0, 10)}${safeExt}`;
  cache.set(segment, replacement);
  return replacement;
}

function sanitizeRelativePathForSecrets(
  relPosix: string,
  cache: Map<string, string>,
  recordHit: (scan: SecretScanResult) => void,
): string {
  const joined = relPosix
    .split('/')
    .map((seg) => sanitizePathSegmentForSecrets(seg, cache, recordHit))
    .join('/');
  const fullScan = scanSecrets(joined);
  if (fullScan.hasSecrets) {
    recordHit(fullScan);
    return `redacted-${sha256Hex(relPosix).slice(0, 10)}`;
  }
  return joined;
}

function disambiguateRelativePath(
  relPosix: string,
  origRelPosix: string,
  usedFoldedPaths: ReadonlySet<string>,
  blockedFoldedPrefixes: ReadonlySet<string> = new Set<string>(),
): string {
  const isBlocked = (p: string): boolean => {
    const folded = foldPathKey(p);
    return usedFoldedPaths.has(folded) || blockedFoldedPrefixes.has(folded);
  };
  if (!isBlocked(relPosix)) return relPosix;
  const slashIdx = relPosix.lastIndexOf('/');
  const dir = slashIdx >= 0 ? relPosix.slice(0, slashIdx + 1) : '';
  const base = slashIdx >= 0 ? relPosix.slice(slashIdx + 1) : relPosix;
  const ext = extractSafeExtension(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const tag = sha256Hex(origRelPosix).slice(0, 6);
  let candidate = `${dir}${stem}-${tag}${ext}`;
  let suffix = 1;
  while (isBlocked(candidate)) {
    candidate = `${dir}${stem}-${tag}-${suffix++}${ext}`;
  }
  return candidate;
}

function deriveBotSlug(dirPath: string, recordHit: (scan: SecretScanResult) => void): string {
  const rawBase = path.basename(dirPath);
  const baseScan = scanPathSegmentForSecrets(rawBase);
  if (baseScan.hasSecrets) {
    recordHit(baseScan);
    return `imported-bot-${sha256Hex(rawBase).slice(0, 8)}`;
  }
  const base = rawBase.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+|[-_]+$/g, '');
  const candidate = (base || 'imported-bot').slice(0, 64);
  const slugScan = scanPathSegmentForSecrets(candidate);
  if (slugScan.hasSecrets) {
    recordHit(slugScan);
    return `imported-bot-${sha256Hex(rawBase).slice(0, 8)}`;
  }
  return BOT_SLUG_RE.test(candidate) ? candidate : `bot-${sha256Hex(dirPath).slice(0, 12)}`;
}

function detectSourceKind(markers: ReadonlySet<string>): BotImportSourceKind {
  if (markers.has('openclaw.json') || markers.has('openclaw.yaml') || markers.has('.openclaw')) return 'openclaw';
  if (markers.has('hermes.json') || markers.has('hermes.yaml') || markers.has('.hermes')) return 'hermes';
  if (markers.has('SOUL.md') && (markers.has('MEMORY.md') || markers.has('bot.config.json'))) return 'orca';
  return 'local_draft';
}

function readFdBounded(fd: number, maxBytes: number): { buffer: Buffer; oversized: boolean } {
  const chunks: Buffer[] = [];
  let total = 0;
  const chunkBuf = Buffer.allocUnsafe(Math.min(65_536, maxBytes + 1));
  while (true) {
    const bytesRead = fs.readSync(fd, chunkBuf, 0, Math.min(chunkBuf.length, maxBytes + 1 - total), null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) return { buffer: Buffer.alloc(0), oversized: true };
    chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
  }
  return { buffer: Buffer.concat(chunks, total), oversized: false };
}

function parseStrictRelativePath(rawRelPath: unknown): string[] {
  if (
    typeof rawRelPath !== 'string' ||
    rawRelPath.trim().length === 0 ||
    rawRelPath.includes('\0') ||
    rawRelPath.includes('\\') ||
    path.isAbsolute(rawRelPath) ||
    /^[A-Za-z]:/.test(rawRelPath) ||
    rawRelPath.startsWith('/') ||
    rawRelPath.endsWith('/')
  ) {
    throw new BotImportError('PATH_OUTSIDE_ROOT', `Unsafe import entry relativePath: ${String(rawRelPath)}`);
  }
  const segments = rawRelPath.split('/');
  if (segments.length === 0 || segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new BotImportError('PATH_OUTSIDE_ROOT', `Forbidden path segment in relativePath: ${rawRelPath}`);
  }
  return segments;
}

function assertNonSymlinkContainedDir(rootReal: string, dirAbs: string, allowMissing = false): string | null {
  const st = fs.lstatSync(dirAbs, { throwIfNoEntry: false });
  if (!st) {
    if (allowMissing) return null;
    throw new BotImportError('PATH_OUTSIDE_ROOT', `Missing target directory: ${path.basename(dirAbs)}`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new BotImportError('PATH_OUTSIDE_ROOT', `Target directory is a symlink or non-directory: ${path.basename(dirAbs)}`);
  }
  const real = fs.realpathSync(dirAbs);
  if (!isPathWithinRoot(rootReal, real)) throw new BotImportError('PATH_OUTSIDE_ROOT', 'Resolved directory escapes target bots root boundary.');
  return real;
}

function ensureNonSymlinkDir(rootReal: string, dirAbs: string, createdDirs?: string[]): string {
  if (!fs.lstatSync(dirAbs, { throwIfNoEntry: false })) {
    fs.mkdirSync(dirAbs);
    createdDirs?.push(dirAbs);
    fsyncDirSafe(path.dirname(dirAbs));
  }
  return assertNonSymlinkContainedDir(rootReal, dirAbs, false)!;
}

function writeExclusiveFsyncFile(filePath: string, content: string | Buffer, mode = 0o600): void {
  const fd = fs.openSync(filePath, 'wx', mode);
  let closed = false;
  try {
    if (typeof content === 'string') fs.writeFileSync(fd, content, 'utf8');
    else fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    closed = true;
  } catch (err) {
    if (!closed) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
    throw err;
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

function readExistingRegularFileNoFollow(fileAbs: string): { content: Buffer; mode: number } {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(fileAbs, openFlags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new BotImportError('PATH_OUTSIDE_ROOT', `Existing target is not a regular file: ${path.basename(fileAbs)}`);
    }
    return { content: fs.readFileSync(fd), mode: st.mode & 0o777 };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

export class BotImportService {
  scanAndPlan(sourceDir: string, options: BotImportScanOptions = {}): BotImportPlan {
    if (typeof sourceDir !== 'string' || sourceDir.trim().length === 0 || sourceDir.includes('\0')) {
      throw new BotImportError('INVALID_SOURCE_DIR', 'sourceDir must be a non-empty path without NUL bytes.');
    }
    const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
    const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    if (!Number.isInteger(maxFiles) || maxFiles < 1) throw new BotImportError('INVALID_OPTIONS', 'maxFiles must be a positive integer.');
    if (!Number.isInteger(maxFileBytes) || maxFileBytes < 1) throw new BotImportError('INVALID_OPTIONS', 'maxFileBytes must be a positive integer.');
    if (options.sourceHint !== undefined && !VALID_SOURCE_KINDS.has(options.sourceHint)) {
      throw new BotImportError('INVALID_OPTIONS', `Invalid sourceHint: ${String(options.sourceHint)}`);
    }
    const plannedAt = resolveClock(options.now).toISOString();

    const sourceAbs = path.resolve(sourceDir);
    const rootStat = fs.lstatSync(sourceAbs, { throwIfNoEntry: false });
    if (!rootStat) throw new BotImportError('SOURCE_NOT_FOUND', `Source directory does not exist: ${sourceAbs}`);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new BotImportError('INVALID_SOURCE_DIR', 'Source root must be a real non-symlink directory.');
    }
    const sourceRootReal = fs.realpathSync(sourceAbs);

    const byRuleCounts: Partial<Record<SecretRuleId, number>> = {};
    let totalSecretsRedacted = 0;
    const recordSecretHit = (scan: SecretScanResult): void => {
      totalSecretsRedacted += scan.total;
      for (const [ruleId, count] of Object.entries(scan.byRule)) {
        const key = ruleId as SecretRuleId;
        byRuleCounts[key] = (byRuleCounts[key] ?? 0) + (count ?? 0);
      }
    };

    let botSlug: string;
    if (options.botSlug !== undefined) {
      if (typeof options.botSlug !== 'string') throw new BotImportError('INVALID_BOT_SLUG', 'botSlug must be a string.');
      const slugScan = scanPathSegmentForSecrets(options.botSlug);
      if (slugScan.hasSecrets) {
        throw new BotImportError('UNREDACTED_SECRET_DETECTED', 'Explicit botSlug contains an unredacted secret.', {
          total: slugScan.total,
          byRule: slugScan.byRule,
        });
      }
      if (!BOT_SLUG_RE.test(options.botSlug)) throw new BotImportError('INVALID_BOT_SLUG', `Invalid botSlug: ${options.botSlug}`);
      botSlug = options.botSlug;
    } else {
      botSlug = deriveBotSlug(sourceRootReal, recordSecretHit);
      if (!BOT_SLUG_RE.test(botSlug)) throw new BotImportError('INVALID_BOT_SLUG', `Invalid derived botSlug: ${botSlug}`);
    }

    const topLevelMarkers = new Set<string>();
    for (const rootEntryName of fs.readdirSync(sourceRootReal).sort(compareCodeUnits)) {
      const st = fs.lstatSync(path.join(sourceRootReal, rootEntryName), { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && (st.isFile() || st.isDirectory())) topLevelMarkers.add(rootEntryName);
    }

    const visitedDirs = new Set<string>([sourceRootReal]);
    const segmentSanitizeCache = new Map<string, string>();
    const usedFoldedEntryPaths = new Set<string>();
    const entries: BotImportEntry[] = [];
    const entryOrigPaths: string[] = [];
    const skippedSymlinks: string[] = [];
    const skippedSpecialFiles: string[] = [];
    const skippedOversizedFiles: string[] = [];
    const skippedBinaryFiles: string[] = [];
    let truncatedByFileLimit = false;
    let totalEntriesVisited = 0;
    const maxEntriesVisited = Math.max(maxFiles * 10, 2_000);
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

    const recordSkipped = (bucket: string[], relPosix: string): void => {
      bucket.push(sanitizeRelativePathForSecrets(relPosix, segmentSanitizeCache, recordSecretHit));
    };

    const walk = (dirReal: string, relPrefix: string, depth: number): void => {
      if (depth > MAX_DIR_DEPTH) { truncatedByFileLimit = true; return; }
      for (const name of fs.readdirSync(dirReal).sort(compareCodeUnits)) {
        if (truncatedByFileLimit) return;
        if (++totalEntriesVisited > maxEntriesVisited) { truncatedByFileLimit = true; return; }
        const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
        if (name.includes('\\') || name.includes('\0')) { recordSkipped(skippedSpecialFiles, relPosix); continue; }

        const entryAbs = path.join(dirReal, name);
        const st = fs.lstatSync(entryAbs, { throwIfNoEntry: false });
        if (!st) continue;
        if (st.isSymbolicLink()) { recordSkipped(skippedSymlinks, relPosix); continue; }

        if (st.isDirectory()) {
          const childReal = fs.realpathSync(entryAbs);
          if (!isPathWithinRoot(sourceRootReal, childReal)) { recordSkipped(skippedSymlinks, relPosix); continue; }
          if (visitedDirs.has(childReal)) continue;
          visitedDirs.add(childReal);
          walk(childReal, relPosix, depth + 1);
          continue;
        }
        if (!st.isFile()) { recordSkipped(skippedSpecialFiles, relPosix); continue; }
        if (entries.length >= maxFiles) { truncatedByFileLimit = true; return; }

        let fd: number | null = null;
        try {
          fd = fs.openSync(entryAbs, openFlags);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (code === 'ELOOP') { recordSkipped(skippedSymlinks, relPosix); continue; }
          if (code === 'ENXIO') { recordSkipped(skippedSpecialFiles, relPosix); continue; }
          throw err;
        }

        let fileBuf: Buffer | null = null;
        try {
          const fst = fs.fstatSync(fd);
          if (!fst.isFile()) { recordSkipped(skippedSpecialFiles, relPosix); continue; }
          if (fst.size > maxFileBytes) { recordSkipped(skippedOversizedFiles, relPosix); continue; }
          if (!isPathWithinRoot(sourceRootReal, fs.realpathSync(entryAbs))) { recordSkipped(skippedSymlinks, relPosix); continue; }
          const readRes = readFdBounded(fd, maxFileBytes);
          if (readRes.oversized) { recordSkipped(skippedOversizedFiles, relPosix); continue; }
          fileBuf = readRes.buffer;
        } finally {
          if (fd !== null) {
            try { fs.closeSync(fd); } catch { /* ignore */ }
          }
        }

        if (fileBuf.includes(0)) { recordSkipped(skippedBinaryFiles, relPosix); continue; }

        const sanitizedRelBase = sanitizeRelativePathForSecrets(relPosix, segmentSanitizeCache, recordSecretHit);
        const safeRelativePath = disambiguateRelativePath(sanitizedRelBase, relPosix, usedFoldedEntryPaths);
        usedFoldedEntryPaths.add(foldPathKey(safeRelativePath));

        const rawText = fileBuf.toString('utf8');
        const redaction = redactSecrets(rawText);
        const verification = scanSecrets(redaction.redactedText);
        if (verification.total > 0) {
          throw new BotImportError('UNREDACTED_SECRET_DETECTED', `Post-redaction verification failed for "${safeRelativePath}".`, {
            relativePath: safeRelativePath,
            total: verification.total,
            byRule: verification.byRule,
          });
        }

        totalSecretsRedacted += redaction.totalRedactions;
        for (const [ruleId, count] of Object.entries(redaction.byRule)) {
          const key = ruleId as SecretRuleId;
          byRuleCounts[key] = (byRuleCounts[key] ?? 0) + (count ?? 0);
        }
        entryOrigPaths.push(relPosix);
        entries.push({
          relativePath: safeRelativePath,
          sourceBytes: fileBuf.byteLength,
          sanitizedBytes: Buffer.byteLength(redaction.redactedText, 'utf8'),
          sourceSha256: sha256Hex(rawText),
          sanitizedSha256: sha256Hex(redaction.redactedText),
          redactionCount: redaction.totalRedactions,
          byRuleCounts: { ...redaction.byRule },
          sanitizedContent: redaction.redactedText,
        });
      }
    };

    walk(sourceRootReal, '', 0);

    // Post-walk pass: disambiguate any file whose folded path collides with another entry's folded directory prefix
    const allFoldedDirPrefixes = new Set<string>();
    for (const entry of entries) {
      const segs = entry.relativePath.split('/');
      let prefix = '';
      for (let i = 0; i < segs.length - 1; i++) {
        prefix = prefix ? `${prefix}/${segs[i]!}` : segs[i]!;
        allFoldedDirPrefixes.add(foldPathKey(prefix));
      }
    }
    const finalUsedFoldedPaths = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const origPath = entryOrigPaths[i] ?? entry.relativePath;
      const disambiguated = disambiguateRelativePath(
        entry.relativePath,
        origPath,
        finalUsedFoldedPaths,
        allFoldedDirPrefixes,
      );
      entry.relativePath = disambiguated;
      finalUsedFoldedPaths.add(foldPathKey(disambiguated));
    }

    const detectedSourceKind = detectSourceKind(topLevelMarkers);

    return {
      botSlug,
      sourceKind: options.sourceHint ?? detectedSourceKind,
      detectedSourceKind,
      plannedAt,
      entries,
      receipt: {
        totalFilesScanned: entries.length,
        totalSecretsRedacted,
        byRuleCounts,
        skippedSymlinks,
        skippedSpecialFiles,
        skippedOversizedFiles,
        skippedBinaryFiles,
        truncatedByFileLimit,
        plaintextLeakCheckPassed: true,
      },
    };
  }

  applyPlan(plan: BotImportPlan, targetBotsRootDir: string, options: BotImportApplyOptions = {}): BotImportApplyResult {
    // Phase 1: Full pre-flight validation with ZERO disk writes
    const appliedAt = resolveClock(options.now).toISOString();
    const overwrite = options.overwrite === true;

    if (typeof targetBotsRootDir !== 'string' || targetBotsRootDir.trim().length === 0 || targetBotsRootDir.includes('\0')) {
      throw new BotImportError('PATH_OUTSIDE_ROOT', 'targetBotsRootDir must be a non-empty path without NUL bytes.');
    }
    const destRootAbs = path.resolve(targetBotsRootDir);
    const destRootStat = fs.lstatSync(destRootAbs, { throwIfNoEntry: false });
    if (!destRootStat || destRootStat.isSymbolicLink() || !destRootStat.isDirectory()) {
      throw new BotImportError('PATH_OUTSIDE_ROOT', 'targetBotsRootDir must be an existing non-symlink directory.');
    }
    const destRootReal = fs.realpathSync(destRootAbs);

    if (
      !plan ||
      typeof plan !== 'object' ||
      !Array.isArray(plan.entries) ||
      !plan.receipt ||
      typeof plan.receipt !== 'object' ||
      !Array.isArray(plan.receipt.skippedSymlinks) ||
      !Array.isArray(plan.receipt.skippedSpecialFiles) ||
      !Array.isArray(plan.receipt.skippedOversizedFiles) ||
      !Array.isArray(plan.receipt.skippedBinaryFiles)
    ) {
      throw new BotImportError('INVALID_PLAN', 'Import plan or receipt arrays are malformed.');
    }
    if (typeof plan.botSlug !== 'string') {
      throw new BotImportError('INVALID_BOT_SLUG', `Invalid botSlug in plan: ${String(plan.botSlug)}`);
    }
    const slugSecretScan = scanPathSegmentForSecrets(plan.botSlug);
    if (slugSecretScan.hasSecrets) {
      throw new BotImportError('UNREDACTED_SECRET_DETECTED', 'Plan botSlug failed pre-write secret scan.', {
        total: slugSecretScan.total,
        byRule: slugSecretScan.byRule,
      });
    }
    if (!BOT_SLUG_RE.test(plan.botSlug)) {
      throw new BotImportError('INVALID_BOT_SLUG', `Invalid botSlug in plan: ${plan.botSlug}`);
    }
    if (!VALID_SOURCE_KINDS.has(plan.sourceKind)) throw new BotImportError('INVALID_PLAN', `Invalid sourceKind: ${String(plan.sourceKind)}`);
    if (plan.receipt.plaintextLeakCheckPassed !== true) {
      throw new BotImportError('PLAN_SECURITY_CHECK_FAILED', 'Plan has not passed plaintext leak verification.');
    }
    for (const skippedList of [
      plan.receipt.skippedSymlinks,
      plan.receipt.skippedSpecialFiles,
      plan.receipt.skippedOversizedFiles,
      plan.receipt.skippedBinaryFiles,
    ]) {
      for (const skippedPath of skippedList) {
        if (typeof skippedPath !== 'string') throw new BotImportError('INVALID_PLAN', 'Receipt skipped path entries must be strings.');
        const fullSkipScan = scanSecrets(skippedPath);
        if (fullSkipScan.hasSecrets) {
          throw new BotImportError('UNREDACTED_SECRET_DETECTED', 'Plan receipt skipped path failed pre-write secret scan.', {
            total: fullSkipScan.total,
            byRule: fullSkipScan.byRule,
          });
        }
        for (const seg of skippedPath.split('/')) {
          const skipScan = scanPathSegmentForSecrets(seg);
          if (skipScan.hasSecrets) {
            throw new BotImportError('UNREDACTED_SECRET_DETECTED', 'Plan receipt skipped path segment failed pre-write secret scan.', {
              total: skipScan.total,
              byRule: skipScan.byRule,
            });
          }
        }
      }
    }

    const destBotDirAbs = path.join(destRootReal, plan.botSlug);
    if (!isPathWithinRoot(destRootReal, destBotDirAbs)) throw new BotImportError('PATH_OUTSIDE_ROOT', 'Destination bot directory escapes root.');
    const destBotDirExisted = assertNonSymlinkContainedDir(destRootReal, destBotDirAbs, true) !== null;

    const validatedOps: Array<{ relativePath: string; segments: string[]; content: string; existed: boolean }> = [];
    const seenFoldedPaths = new Set<string>();
    const requiredFoldedDirPrefixes = new Set<string>();

    for (const entry of plan.entries) {
      if (!entry || typeof entry !== 'object' || typeof entry.sanitizedContent !== 'string') {
        throw new BotImportError('INVALID_PLAN', 'Plan entry is missing sanitizedContent.');
      }
      const segments = parseStrictRelativePath(entry.relativePath);
      const normalizedRel = segments.join('/');

      const fullPathScan = scanSecrets(normalizedRel);
      if (fullPathScan.hasSecrets) {
        throw new BotImportError('UNREDACTED_SECRET_DETECTED', 'Plan entry relativePath failed pre-write secret scan.', {
          total: fullPathScan.total,
          byRule: fullPathScan.byRule,
        });
      }
      for (const seg of segments) {
        const segScan = scanPathSegmentForSecrets(seg);
        if (segScan.hasSecrets) {
          throw new BotImportError('UNREDACTED_SECRET_DETECTED', 'Plan entry path segment failed pre-write secret scan.', {
            total: segScan.total,
            byRule: segScan.byRule,
          });
        }
      }

      const foldedRel = foldPathKey(normalizedRel);
      if (seenFoldedPaths.has(foldedRel)) {
        throw new BotImportError('DUPLICATE_TARGET_PATH', `Duplicate or case/NFC colliding relativePath: ${normalizedRel}`);
      }
      seenFoldedPaths.add(foldedRel);

      let prefix = '';
      for (let i = 0; i < segments.length - 1; i++) {
        prefix = prefix ? `${prefix}/${segments[i]!}` : segments[i]!;
        requiredFoldedDirPrefixes.add(foldPathKey(prefix));
      }

      const targetAbs = path.resolve(destBotDirAbs, ...segments);
      if (!isPathWithinRoot(destRootReal, targetAbs) || !isPathWithinRoot(destBotDirAbs, targetAbs)) {
        throw new BotImportError('PATH_OUTSIDE_ROOT', `Entry escapes destination bot directory: ${normalizedRel}`);
      }

      let curDir = destBotDirAbs;
      for (let i = 0; i < segments.length - 1; i++) {
        curDir = path.join(curDir, segments[i]!);
        assertNonSymlinkContainedDir(destRootReal, curDir, true);
      }

      const targetSt = fs.lstatSync(targetAbs, { throwIfNoEntry: false });
      let existed = false;
      if (targetSt) {
        if (targetSt.isSymbolicLink() || !targetSt.isFile()) {
          throw new BotImportError('PATH_OUTSIDE_ROOT', `Refusing to write to symlink or non-file target: ${normalizedRel}`);
        }
        if (!isPathWithinRoot(destRootReal, fs.realpathSync(targetAbs))) {
          throw new BotImportError('PATH_OUTSIDE_ROOT', `Target escapes root boundary: ${normalizedRel}`);
        }
        if (!overwrite) throw new BotImportError('TARGET_ALREADY_EXISTS', `Target file already exists: ${normalizedRel}`);
        existed = true;
      }

      const rescan = scanSecrets(entry.sanitizedContent);
      if (rescan.total > 0) {
        throw new BotImportError('UNREDACTED_SECRET_DETECTED', `Unredacted secret detected in applyPlan for "${normalizedRel}".`, {
          relativePath: normalizedRel,
          total: rescan.total,
          byRule: rescan.byRule,
        });
      }
      validatedOps.push({ relativePath: normalizedRel, segments, content: entry.sanitizedContent, existed });
    }

    for (const foldedRel of seenFoldedPaths) {
      if (requiredFoldedDirPrefixes.has(foldedRel)) {
        throw new BotImportError('DUPLICATE_TARGET_PATH', `Path conflicts with directory prefix: ${foldedRel}`);
      }
    }

    // Phase 2: Transactional atomic disk writes (only after 100% Phase 1 pass)
    const writtenFiles: string[] = [];
    const overwrittenFiles: string[] = [];
    let totalBytesWritten = 0;

    if (!destBotDirExisted) {
      // Fresh bot import: stage everything in a sibling directory and commit with a single atomic rename.
      const stagingDirAbs = path.join(
        destRootReal,
        `.import-staging.${plan.botSlug}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`,
      );
      fs.mkdirSync(stagingDirAbs, { mode: 0o700 });
      let committedFreshDir = false;
      try {
        const stagingRootReal = assertNonSymlinkContainedDir(destRootReal, stagingDirAbs, false)!;
        for (const op of validatedOps) {
          let curDir = stagingRootReal;
          for (let i = 0; i < op.segments.length - 1; i++) {
            curDir = ensureNonSymlinkDir(stagingRootReal, path.join(curDir, op.segments[i]!));
          }
          const finalStagedAbs = path.join(curDir, op.segments[op.segments.length - 1]!);
          const tmpAbs = path.join(curDir, makeTempFileName());
          let tmpCreated = false;
          try {
            writeExclusiveFsyncFile(tmpAbs, op.content);
            tmpCreated = true;
            fs.renameSync(tmpAbs, finalStagedAbs);
            tmpCreated = false;
            fsyncDirSafe(curDir);
          } finally {
            if (tmpCreated) {
              try { fs.unlinkSync(tmpAbs); } catch { /* ignore */ }
            }
          }
          writtenFiles.push(op.relativePath);
          totalBytesWritten += Buffer.byteLength(op.content, 'utf8');
        }
        fsyncDirSafe(stagingRootReal);
        if (fs.lstatSync(destBotDirAbs, { throwIfNoEntry: false })) {
          throw new BotImportError('TARGET_ALREADY_EXISTS', `Destination bot directory appeared concurrently: ${plan.botSlug}`);
        }
        fs.renameSync(stagingRootReal, destBotDirAbs);
        committedFreshDir = true;
        fsyncDirSafe(destRootReal);
      } catch (err) {
        if (committedFreshDir) {
          try { fs.rmSync(destBotDirAbs, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        try { fs.rmSync(stagingDirAbs, { recursive: true, force: true }); } catch { /* ignore */ }
        throw err;
      }
    } else {
      // Incremental / overwrite import into existing bot directory with full reverse rollback on any failure.
      const destBotDirReal = assertNonSymlinkContainedDir(destRootReal, destBotDirAbs, false)!;
      const createdDirs: string[] = [];
      const createdFiles: string[] = [];
      const replacedBackups: Array<{ targetAbs: string; parentDir: string; content: Buffer; mode: number }> = [];

      try {
        for (const op of validatedOps) {
          let curDir = destBotDirReal;
          for (let i = 0; i < op.segments.length - 1; i++) {
            curDir = ensureNonSymlinkDir(destRootReal, path.join(curDir, op.segments[i]!), createdDirs);
          }
          const finalTargetAbs = path.join(curDir, op.segments[op.segments.length - 1]!);
          const liveSt = fs.lstatSync(finalTargetAbs, { throwIfNoEntry: false });
          if (liveSt && (liveSt.isSymbolicLink() || !liveSt.isFile())) {
            throw new BotImportError('PATH_OUTSIDE_ROOT', `Target mutated into symlink or non-file before write: ${op.relativePath}`);
          }

          let backup = liveSt ? readExistingRegularFileNoFollow(finalTargetAbs) : null;
          const tmpAbs = path.join(curDir, makeTempFileName());
          let tmpCreated = false;
          try {
            writeExclusiveFsyncFile(tmpAbs, op.content);
            tmpCreated = true;
            const preRenameSt = fs.lstatSync(finalTargetAbs, { throwIfNoEntry: false });
            if (preRenameSt) {
              if (preRenameSt.isSymbolicLink() || !preRenameSt.isFile()) {
                throw new BotImportError('PATH_OUTSIDE_ROOT', `Target became symlink or non-file before rename: ${op.relativePath}`);
              }
              if (!overwrite) throw new BotImportError('TARGET_ALREADY_EXISTS', `Target appeared concurrently before rename: ${op.relativePath}`);
              if (backup === null) {
                backup = readExistingRegularFileNoFollow(finalTargetAbs);
              }
            }
            fs.renameSync(tmpAbs, finalTargetAbs);
            tmpCreated = false;
            if (backup) replacedBackups.push({ targetAbs: finalTargetAbs, parentDir: curDir, content: backup.content, mode: backup.mode });
            else createdFiles.push(finalTargetAbs);
            fsyncDirSafe(curDir);
          } finally {
            if (tmpCreated) {
              try { fs.unlinkSync(tmpAbs); } catch { /* ignore */ }
            }
          }

          writtenFiles.push(op.relativePath);
          if (op.existed || backup !== null) overwrittenFiles.push(op.relativePath);
          totalBytesWritten += Buffer.byteLength(op.content, 'utf8');
        }
        fsyncDirSafe(destBotDirReal);
      } catch (err) {
        for (let i = createdFiles.length - 1; i >= 0; i--) {
          try { fs.unlinkSync(createdFiles[i]!); } catch { /* ignore */ }
        }
        for (let i = replacedBackups.length - 1; i >= 0; i--) {
          const bk = replacedBackups[i]!;
          const restoreTmp = path.join(bk.parentDir, makeTempFileName());
          try {
            try {
              writeExclusiveFsyncFile(restoreTmp, bk.content, bk.mode);
            } catch {
              fs.writeFileSync(restoreTmp, bk.content, { flag: 'wx', mode: bk.mode });
            }
            fs.renameSync(restoreTmp, bk.targetAbs);
            try { fsyncDirSafe(bk.parentDir); } catch { /* ignore */ }
          } catch {
            try { fs.unlinkSync(restoreTmp); } catch { /* ignore */ }
          }
        }
        for (let i = createdDirs.length - 1; i >= 0; i--) {
          try { fs.rmdirSync(createdDirs[i]!); } catch { /* ignore */ }
        }
        throw err;
      }
    }

    return {
      botSlug: plan.botSlug,
      sourceKind: plan.sourceKind,
      targetBotDirRel: plan.botSlug,
      appliedAt,
      writtenFiles,
      overwrittenFiles,
      totalBytesWritten,
      receipt: {
        ...plan.receipt,
        byRuleCounts: { ...plan.receipt.byRuleCounts },
        skippedSymlinks: [...plan.receipt.skippedSymlinks],
        skippedSpecialFiles: [...plan.receipt.skippedSpecialFiles],
        skippedOversizedFiles: [...plan.receipt.skippedOversizedFiles],
        skippedBinaryFiles: [...plan.receipt.skippedBinaryFiles],
      },
    };
  }
}
