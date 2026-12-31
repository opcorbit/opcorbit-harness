import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets, scanSecrets, type SecretRuleId } from './secret-redactor.js';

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

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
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
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function deriveBotSlug(dirPath: string): string {
  const base = path.basename(dirPath).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+|[-_]+$/g, '');
  const candidate = (base || 'imported-bot').slice(0, 64);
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

function ensureNonSymlinkDir(rootReal: string, dirAbs: string): string {
  if (!fs.lstatSync(dirAbs, { throwIfNoEntry: false })) {
    fs.mkdirSync(dirAbs);
    fsyncDirSafe(path.dirname(dirAbs));
  }
  return assertNonSymlinkContainedDir(rootReal, dirAbs, false)!;
}

function writeExclusiveFsyncFile(filePath: string, content: string): void {
  const fd = fs.openSync(filePath, 'wx', 0o600);
  let closed = false;
  try {
    fs.writeFileSync(fd, content, 'utf8');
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

    const botSlug = options.botSlug !== undefined ? options.botSlug : deriveBotSlug(sourceRootReal);
    if (typeof botSlug !== 'string' || !BOT_SLUG_RE.test(botSlug)) {
      throw new BotImportError('INVALID_BOT_SLUG', `Invalid botSlug: ${String(botSlug)}`);
    }

    const topLevelMarkers = new Set<string>();
    for (const rootEntryName of fs.readdirSync(sourceRootReal).sort(compareCodeUnits)) {
      const st = fs.lstatSync(path.join(sourceRootReal, rootEntryName), { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && (st.isFile() || st.isDirectory())) topLevelMarkers.add(rootEntryName);
    }

    const visitedDirs = new Set<string>([sourceRootReal]);
    const entries: BotImportEntry[] = [];
    const byRuleCounts: Partial<Record<SecretRuleId, number>> = {};
    const skippedSymlinks: string[] = [];
    const skippedSpecialFiles: string[] = [];
    const skippedOversizedFiles: string[] = [];
    const skippedBinaryFiles: string[] = [];
    let totalSecretsRedacted = 0;
    let truncatedByFileLimit = false;
    let totalEntriesVisited = 0;
    const maxEntriesVisited = Math.max(maxFiles * 10, 2_000);
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

    const walk = (dirReal: string, relPrefix: string, depth: number): void => {
      if (depth > MAX_DIR_DEPTH) { truncatedByFileLimit = true; return; }
      for (const name of fs.readdirSync(dirReal).sort(compareCodeUnits)) {
        if (truncatedByFileLimit) return;
        if (++totalEntriesVisited > maxEntriesVisited) { truncatedByFileLimit = true; return; }
        const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
        if (name.includes('\\') || name.includes('\0')) { skippedSpecialFiles.push(relPosix); continue; }

        const entryAbs = path.join(dirReal, name);
        const st = fs.lstatSync(entryAbs, { throwIfNoEntry: false });
        if (!st) continue;
        if (st.isSymbolicLink()) { skippedSymlinks.push(relPosix); continue; }

        if (st.isDirectory()) {
          const childReal = fs.realpathSync(entryAbs);
          if (!isPathWithinRoot(sourceRootReal, childReal)) { skippedSymlinks.push(relPosix); continue; }
          if (visitedDirs.has(childReal)) continue;
          visitedDirs.add(childReal);
          walk(childReal, relPosix, depth + 1);
          continue;
        }
        if (!st.isFile()) { skippedSpecialFiles.push(relPosix); continue; }
        if (entries.length >= maxFiles) { truncatedByFileLimit = true; return; }

        let fd: number | null = null;
        try {
          fd = fs.openSync(entryAbs, openFlags);
        } catch (err) {
          if ((err as NodeJS.ErrnoException | null)?.code === 'ELOOP') { skippedSymlinks.push(relPosix); continue; }
          throw err;
        }

        let fileBuf: Buffer | null = null;
        try {
          const fst = fs.fstatSync(fd);
          if (!fst.isFile()) { skippedSpecialFiles.push(relPosix); continue; }
          if (fst.size > maxFileBytes) { skippedOversizedFiles.push(relPosix); continue; }
          if (!isPathWithinRoot(sourceRootReal, fs.realpathSync(entryAbs))) { skippedSymlinks.push(relPosix); continue; }
          const readRes = readFdBounded(fd, maxFileBytes);
          if (readRes.oversized) { skippedOversizedFiles.push(relPosix); continue; }
          fileBuf = readRes.buffer;
        } finally {
          if (fd !== null) {
            try { fs.closeSync(fd); } catch { /* ignore */ }
          }
        }

        if (fileBuf.includes(0)) { skippedBinaryFiles.push(relPosix); continue; }

        const rawText = fileBuf.toString('utf8');
        const redaction = redactSecrets(rawText);
        const verification = scanSecrets(redaction.redactedText);
        if (verification.total > 0) {
          throw new BotImportError('UNREDACTED_SECRET_DETECTED', `Post-redaction verification failed for "${relPosix}".`, {
            relativePath: relPosix,
            total: verification.total,
            byRule: verification.byRule,
          });
        }

        totalSecretsRedacted += redaction.totalRedactions;
        for (const [ruleId, count] of Object.entries(redaction.byRule)) {
          const key = ruleId as SecretRuleId;
          byRuleCounts[key] = (byRuleCounts[key] ?? 0) + (count ?? 0);
        }
        entries.push({
          relativePath: relPosix,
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

    if (!plan || typeof plan !== 'object' || !Array.isArray(plan.entries) || !plan.receipt) {
      throw new BotImportError('INVALID_PLAN', 'Import plan is malformed.');
    }
    if (typeof plan.botSlug !== 'string' || !BOT_SLUG_RE.test(plan.botSlug)) {
      throw new BotImportError('INVALID_BOT_SLUG', `Invalid botSlug in plan: ${String(plan.botSlug)}`);
    }
    if (!VALID_SOURCE_KINDS.has(plan.sourceKind)) throw new BotImportError('INVALID_PLAN', `Invalid sourceKind: ${String(plan.sourceKind)}`);
    if (plan.receipt.plaintextLeakCheckPassed !== true) {
      throw new BotImportError('PLAN_SECURITY_CHECK_FAILED', 'Plan has not passed plaintext leak verification.');
    }

    const destBotDirAbs = path.join(destRootReal, plan.botSlug);
    if (!isPathWithinRoot(destRootReal, destBotDirAbs)) throw new BotImportError('PATH_OUTSIDE_ROOT', 'Destination bot directory escapes root.');
    assertNonSymlinkContainedDir(destRootReal, destBotDirAbs, true);

    const validatedOps: Array<{ relativePath: string; segments: string[]; content: string; existed: boolean }> = [];
    const seenRelPaths = new Set<string>();
    const requiredDirPrefixes = new Set<string>();

    for (const entry of plan.entries) {
      if (!entry || typeof entry !== 'object' || typeof entry.sanitizedContent !== 'string') {
        throw new BotImportError('INVALID_PLAN', 'Plan entry is missing sanitizedContent.');
      }
      const segments = parseStrictRelativePath(entry.relativePath);
      const normalizedRel = segments.join('/');
      if (seenRelPaths.has(normalizedRel)) throw new BotImportError('DUPLICATE_TARGET_PATH', `Duplicate relativePath: ${normalizedRel}`);
      seenRelPaths.add(normalizedRel);

      let prefix = '';
      for (let i = 0; i < segments.length - 1; i++) {
        prefix = prefix ? `${prefix}/${segments[i]!}` : segments[i]!;
        requiredDirPrefixes.add(prefix);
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

    for (const relPath of seenRelPaths) {
      if (requiredDirPrefixes.has(relPath)) throw new BotImportError('DUPLICATE_TARGET_PATH', `Path conflicts with directory prefix: ${relPath}`);
    }

    // Phase 2: Atomic disk writes (only after 100% Phase 1 pass)
    const destBotDirReal = ensureNonSymlinkDir(destRootReal, destBotDirAbs);
    const writtenFiles: string[] = [];
    const overwrittenFiles: string[] = [];
    let totalBytesWritten = 0;

    for (const op of validatedOps) {
      let curDir = destBotDirReal;
      for (let i = 0; i < op.segments.length - 1; i++) {
        curDir = ensureNonSymlinkDir(destRootReal, path.join(curDir, op.segments[i]!));
      }

      const finalTargetAbs = path.join(curDir, op.segments[op.segments.length - 1]!);
      const liveSt = fs.lstatSync(finalTargetAbs, { throwIfNoEntry: false });
      if (liveSt && (liveSt.isSymbolicLink() || !liveSt.isFile())) {
        throw new BotImportError('PATH_OUTSIDE_ROOT', `Target mutated into symlink or non-file before write: ${op.relativePath}`);
      }

      const tmpAbs = path.join(curDir, `.${path.basename(finalTargetAbs)}.import.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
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
        }
        fs.renameSync(tmpAbs, finalTargetAbs);
        tmpCreated = false;
        fsyncDirSafe(curDir);
      } finally {
        if (tmpCreated) {
          try { fs.unlinkSync(tmpAbs); } catch { /* ignore */ }
        }
      }

      writtenFiles.push(op.relativePath);
      if (op.existed) overwrittenFiles.push(op.relativePath);
      totalBytesWritten += Buffer.byteLength(op.content, 'utf8');
    }

    fsyncDirSafe(destBotDirReal);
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
