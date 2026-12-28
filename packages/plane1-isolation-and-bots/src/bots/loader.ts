import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  STANDARD_BOT_TEMPLATES,
  STANDARD_BOT_TEMPLATE_MAP,
  type BotEffortLevel,
  type StandardBotSlug,
} from './templates.js';

export class BotPathTraversalError extends Error {
  readonly code = 'BOT_PATH_TRAVERSAL';
  readonly attemptedPath: string;

  constructor(attemptedPath: string, detail: string) {
    super(`Blocked path traversal attempt (${attemptedPath}): ${detail}`);
    this.name = 'BotPathTraversalError';
    this.attemptedPath = attemptedPath;
  }
}

export class BotWorkspaceValidationError extends Error {
  readonly code = 'BOT_WORKSPACE_INVALID';

  constructor(message: string) {
    super(message);
    this.name = 'BotWorkspaceValidationError';
  }
}

export interface BotSensitiveWarning {
  file: string;
  ruleId: string;
  line: number;
  detail: string;
}

export interface BotFileDigest {
  relativePath: string;
  sha256: string;
  bytes: number;
}

export interface BotSkillEntry {
  skillName: string;
  relativePath: string;
  sha256: string;
  bytes: number;
}

export interface BotEngineConfig {
  id: string;
  slug: string;
  displayName: string;
  defaultAgent: string;
  defaultModel: string;
  defaultEffort: BotEffortLevel;
}

export interface LoadedBotWorkspace {
  id: string;
  slug: string;
  displayName: string;
  homeDirRel: string;
  defaultAgent: string;
  defaultModel: string;
  defaultEffort: BotEffortLevel;
  soulSha256: string;
  memorySha256: string;
  workspaceSha256: string;
  memoryFiles: BotFileDigest[];
  skills: BotSkillEntry[];
  warnings: BotSensitiveWarning[];
  loadedAt: string;
}

export interface BotWorkspaceSpec {
  slug: string;
  homeDirRel: string;
  id?: string;
  displayName?: string;
  defaultAgent?: string;
  defaultModel?: string;
  defaultEffort?: BotEffortLevel;
}

export interface LoadBotOptions {
  /** Reject workspace if any sensitive pattern warning is found */
  failOnSensitiveWarning?: boolean;
}

const VALID_EFFORTS = new Set<BotEffortLevel>(['low', 'medium', 'high', 'xhigh']);

const SENSITIVE_PATTERNS: ReadonlyArray<{ id: string; regex: RegExp; detail: string }> = [
  {
    id: 'PERSONAL_HOME_PATH',
    regex: /(?:\/Users\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\)/,
    detail: 'Detected absolute personal home directory path.',
  },
  {
    id: 'PRIVATE_KEY_HEADER',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    detail: 'Detected PEM private key header.',
  },
  {
    id: 'PRIVATE_LAN_IP',
    regex: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/,
    detail: 'Detected private RFC1918 LAN IP address.',
  },
  {
    id: 'NON_EXAMPLE_EMAIL',
    regex: /\b[A-Za-z0-9._%+-]+@(?!example\.com\b|example\.org\b|opcorbit\.com\b|localhost\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/i,
    detail: 'Detected potentially real non-example email address.',
  },
  {
    id: 'TOKEN_ASSIGNMENT',
    regex: /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key)\s*[:=]\s*['"]?[A-Za-z0-9_-]{20,}['"]?/i,
    detail: 'Detected potential hardcoded credential or token assignment.',
  },
];

function sha256Hex(content: Buffer | string): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function normalizePosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function isPathWithinRoot(rootRealPath: string, candidateRealPath: string): boolean {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertSafeRelativeSubpath(rawRelPath: string): string {
  if (!rawRelPath || rawRelPath.trim() === '') {
    throw new BotPathTraversalError(rawRelPath, 'Relative path cannot be empty.');
  }
  if (rawRelPath.includes('\0')) {
    throw new BotPathTraversalError(rawRelPath, 'Null bytes are forbidden.');
  }
  if (path.isAbsolute(rawRelPath) || /^[A-Za-z]:[\\/]/.test(rawRelPath) || rawRelPath.startsWith('\\\\')) {
    throw new BotPathTraversalError(rawRelPath, 'Absolute paths are forbidden.');
  }
  const normalized = normalizePosix(rawRelPath);
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '..')) {
    throw new BotPathTraversalError(rawRelPath, 'Parent directory traversal ("..") is forbidden.');
  }
  return normalized.replace(/\/+$/, '');
}

function resolveContainedPath(rootDir: string, relativePath: string, requireExists = true): string {
  assertSafeRelativeSubpath(relativePath);
  const rootAbs = path.resolve(rootDir);
  if (!fs.existsSync(rootAbs)) {
    throw new BotWorkspaceValidationError(`Bots root directory does not exist: ${rootAbs}`);
  }
  const rootReal = fs.realpathSync(rootAbs);
  const candidateAbs = path.resolve(rootReal, relativePath);

  if (!isPathWithinRoot(rootReal, candidateAbs)) {
    throw new BotPathTraversalError(relativePath, 'Resolved path escapes root boundary.');
  }

  if (requireExists) {
    if (!fs.existsSync(candidateAbs)) {
      throw new BotWorkspaceValidationError(`Required path missing: ${relativePath}`);
    }
    const candidateReal = fs.realpathSync(candidateAbs);
    if (!isPathWithinRoot(rootReal, candidateReal)) {
      throw new BotPathTraversalError(
        relativePath,
        'Symlink target resolves outside allowed bot root boundary.',
      );
    }
    return candidateReal;
  }

  return candidateAbs;
}

function scanSensitiveContent(relativeFile: string, text: string): BotSensitiveWarning[] {
  const warnings: BotSensitiveWarning[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i] ?? '';
    for (const rule of SENSITIVE_PATTERNS) {
      if (rule.regex.test(lineText)) {
        warnings.push({
          file: relativeFile,
          ruleId: rule.id,
          line: i + 1,
          detail: rule.detail,
        });
      }
    }
  }
  return warnings;
}

function readContainedFile(botRootReal: string, relFile: string): { text: string; bytes: number; sha256: string } {
  const absReal = resolveContainedPath(botRootReal, relFile, true);
  const stat = fs.statSync(absReal);
  if (!stat.isFile()) {
    throw new BotWorkspaceValidationError(`Expected regular file at ${relFile}`);
  }
  const buf = fs.readFileSync(absReal);
  return {
    text: buf.toString('utf8'),
    bytes: buf.byteLength,
    sha256: sha256Hex(buf),
  };
}

export class BotWorkspaceLoader {
  private readonly botsRootDir: string;

  constructor(botsRootDir: string) {
    this.botsRootDir = path.resolve(botsRootDir);
  }

  loadBot(spec: BotWorkspaceSpec, options: LoadBotOptions = {}): LoadedBotWorkspace {
    const safeHomeDirRel = assertSafeRelativeSubpath(spec.homeDirRel);
    const botHomeReal = resolveContainedPath(this.botsRootDir, safeHomeDirRel, true);
    if (!fs.statSync(botHomeReal).isDirectory()) {
      throw new BotWorkspaceValidationError(`Bot home is not a directory: ${safeHomeDirRel}`);
    }

    const template = STANDARD_BOT_TEMPLATE_MAP.get(spec.slug as StandardBotSlug);

    // Optional bot.config.json
    let fileConfig: Partial<BotEngineConfig> = {};
    const configCandidate = path.join(botHomeReal, 'bot.config.json');
    const warnings: BotSensitiveWarning[] = [];

    if (fs.existsSync(configCandidate)) {
      const cfg = readContainedFile(botHomeReal, 'bot.config.json');
      warnings.push(...scanSensitiveContent(`${safeHomeDirRel}/bot.config.json`, cfg.text));
      const parsed = JSON.parse(cfg.text) as Record<string, unknown>;
      fileConfig = {
        id: typeof parsed.id === 'string' ? parsed.id : undefined,
        slug: typeof parsed.slug === 'string' ? parsed.slug : undefined,
        displayName: typeof parsed.displayName === 'string' ? parsed.displayName : undefined,
        defaultAgent: typeof parsed.defaultAgent === 'string' ? parsed.defaultAgent : undefined,
        defaultModel: typeof parsed.defaultModel === 'string' ? parsed.defaultModel : undefined,
        defaultEffort:
          typeof parsed.defaultEffort === 'string' && VALID_EFFORTS.has(parsed.defaultEffort as BotEffortLevel)
            ? (parsed.defaultEffort as BotEffortLevel)
            : undefined,
      };
    }

    // Required SOUL.md & MEMORY.md
    const soul = readContainedFile(botHomeReal, 'SOUL.md');
    warnings.push(...scanSensitiveContent(`${safeHomeDirRel}/SOUL.md`, soul.text));

    const memory = readContainedFile(botHomeReal, 'MEMORY.md');
    warnings.push(...scanSensitiveContent(`${safeHomeDirRel}/MEMORY.md`, memory.text));

    // Optional memory/*.md
    const memoryFiles: BotFileDigest[] = [];
    const memoryDirCandidate = path.join(botHomeReal, 'memory');
    if (fs.existsSync(memoryDirCandidate)) {
      const memoryDirReal = resolveContainedPath(botHomeReal, 'memory', true);
      if (fs.statSync(memoryDirReal).isDirectory()) {
        const entries = fs.readdirSync(memoryDirReal).sort();
        for (const entryName of entries) {
          if (!entryName.endsWith('.md')) continue;
          const relPath = `memory/${entryName}`;
          const content = readContainedFile(botHomeReal, relPath);
          warnings.push(...scanSensitiveContent(`${safeHomeDirRel}/${relPath}`, content.text));
          memoryFiles.push({
            relativePath: relPath,
            sha256: content.sha256,
            bytes: content.bytes,
          });
        }
      }
    }

    // Optional skills/*/SKILL.md
    const skills: BotSkillEntry[] = [];
    const skillsDirCandidate = path.join(botHomeReal, 'skills');
    if (fs.existsSync(skillsDirCandidate)) {
      const skillsDirReal = resolveContainedPath(botHomeReal, 'skills', true);
      if (fs.statSync(skillsDirReal).isDirectory()) {
        const skillDirs = fs.readdirSync(skillsDirReal).sort();
        for (const skillName of skillDirs) {
          const skillDirPath = resolveContainedPath(botHomeReal, `skills/${skillName}`, true);
          if (!fs.statSync(skillDirPath).isDirectory()) continue;
          const skillMdRel = `skills/${skillName}/SKILL.md`;
          if (!fs.existsSync(path.join(botHomeReal, skillMdRel))) continue;
          const skillContent = readContainedFile(botHomeReal, skillMdRel);
          warnings.push(...scanSensitiveContent(`${safeHomeDirRel}/${skillMdRel}`, skillContent.text));
          skills.push({
            skillName,
            relativePath: skillMdRel,
            sha256: skillContent.sha256,
            bytes: skillContent.bytes,
          });
        }
      }
    }

    if (options.failOnSensitiveWarning && warnings.length > 0) {
      throw new BotWorkspaceValidationError(
        `Bot "${spec.slug}" failed sensitive content check (${warnings.length} warning(s)): ${warnings[0]?.ruleId} at ${warnings[0]?.file}:${warnings[0]?.line}`,
      );
    }

    const id = spec.id ?? fileConfig.id ?? template?.id ?? `bot_${spec.slug}`;
    const displayName = spec.displayName ?? fileConfig.displayName ?? template?.displayName ?? spec.slug;
    const defaultAgent = spec.defaultAgent ?? fileConfig.defaultAgent ?? template?.defaultAgent ?? 'generic-agent';
    const defaultModel = spec.defaultModel ?? fileConfig.defaultModel ?? template?.defaultModel ?? 'frontier-reasoning';
    const defaultEffort = spec.defaultEffort ?? fileConfig.defaultEffort ?? template?.defaultEffort ?? 'high';

    const combinedManifest = JSON.stringify({
      id,
      slug: spec.slug,
      homeDirRel: safeHomeDirRel,
      soulSha256: soul.sha256,
      memorySha256: memory.sha256,
      memoryFiles: memoryFiles.map((f) => [f.relativePath, f.sha256]),
      skills: skills.map((s) => [s.relativePath, s.sha256]),
    });

    return {
      id,
      slug: spec.slug,
      displayName,
      homeDirRel: safeHomeDirRel,
      defaultAgent,
      defaultModel,
      defaultEffort,
      soulSha256: soul.sha256,
      memorySha256: memory.sha256,
      workspaceSha256: sha256Hex(combinedManifest),
      memoryFiles,
      skills,
      warnings,
      loadedAt: new Date().toISOString(),
    };
  }

  loadFleet(specs: readonly BotWorkspaceSpec[], options: LoadBotOptions = {}): LoadedBotWorkspace[] {
    const seenSlugs = new Set<string>();
    const results: LoadedBotWorkspace[] = [];
    for (const spec of specs) {
      if (seenSlugs.has(spec.slug)) {
        throw new BotWorkspaceValidationError(`Duplicate bot slug in fleet spec: ${spec.slug}`);
      }
      seenSlugs.add(spec.slug);
      results.push(this.loadBot(spec, options));
    }
    return results;
  }

  loadStandardFleet(options: LoadBotOptions = {}): LoadedBotWorkspace[] {
    return this.loadFleet(
      STANDARD_BOT_TEMPLATES.map((tpl) => ({
        id: tpl.id,
        slug: tpl.slug,
        displayName: tpl.displayName,
        homeDirRel: tpl.homeDirRel,
        defaultAgent: tpl.defaultAgent,
        defaultModel: tpl.defaultModel,
        defaultEffort: tpl.defaultEffort,
      })),
      options,
    );
  }
}

/**
 * Materializes the 5 sanitized default bot workspaces (`cos`, `researcher`, `intake`,
 * `engineer`, `release`) inside `targetRootDir` for bootstrapping or deterministic tests.
 */
export function scaffoldDefaultBotFleet(targetRootDir: string): void {
  const rootAbs = path.resolve(targetRootDir);
  fs.mkdirSync(rootAbs, { recursive: true });

  for (const tpl of STANDARD_BOT_TEMPLATES) {
    const botDir = path.join(rootAbs, tpl.homeDirRel);
    fs.mkdirSync(path.join(botDir, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(botDir, 'SOUL.md'), tpl.defaultSoulMarkdown + '\n', 'utf8');
    fs.writeFileSync(path.join(botDir, 'MEMORY.md'), tpl.defaultMemoryMarkdown + '\n', 'utf8');
    fs.writeFileSync(
      path.join(botDir, 'memory', '2026-12-28-bootstrap.md'),
      `# Bootstrap Note (${tpl.slug})\n\nInitialized clean sanitized workspace for ${tpl.displayName}.\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(botDir, 'bot.config.json'),
      JSON.stringify(
        {
          id: tpl.id,
          slug: tpl.slug,
          displayName: tpl.displayName,
          defaultAgent: tpl.defaultAgent,
          defaultModel: tpl.defaultModel,
          defaultEffort: tpl.defaultEffort,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    for (const skill of tpl.defaultSkills) {
      const skillDir = path.join(botDir, 'skills', skill.name);
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skill.skillMarkdown, 'utf8');
    }
  }
}
