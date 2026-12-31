import fs from 'node:fs';
import path from 'node:path';

export type IsolationCategory =
  | 'plane1_package'
  | 'byos_cli_driver'
  | 'personal_quota_collector'
  | 'browser_ops'
  | 'worktree_view'
  | 'plane1_reverse_import'
  | 'desktop_boundary'
  | 'non_plane1_package_dir'
  | 'symlink_escape'
  | 'custom';

export interface ForbiddenImportRule {
  id: string;
  category: IsolationCategory;
  description: string;
  /** Matches against normalized raw module specifiers or package.json dependency names/values */
  specifierPatterns: readonly RegExp[];
  /** Matches against normalized resolved filesystem paths (POSIX forward slashes) */
  resolvedPathPatterns: readonly RegExp[];
}

export interface BoundaryStructuralViolation {
  file: string;
  line: number;
  column: number;
  specifier: string;
  ruleId: string;
  category: IsolationCategory;
  reason: string;
  formatted: string;
}

export const DEFAULT_FORBIDDEN_RULES: readonly ForbiddenImportRule[] = [
  {
    id: 'R4-01-PLANE1-PKG',
    category: 'plane1_package',
    description: 'Plane 2 commercial build must not reference any @opcorbit/plane1-* or packages/plane1-* module.',
    specifierPatterns: [
      /^@opcorbit\/plane1(?:[-/]|$)/i,
      /(?:^|\/)packages\/plane1-[^/]+(?:\/|$)/i,
      /(?:^|\/)plane1-[a-z0-9._-]+(?:\/|$)/i,
      /^__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__$/,
    ],
    resolvedPathPatterns: [
      /(?:^|\/)packages\/plane1-[^/]+(?:\/|$)/i,
      /(?:^|\/)plane1-[a-z0-9._-]+(?:\/|$)/i,
    ],
  },
  {
    id: 'R4-01-BYOS-DRIVER',
    category: 'byos_cli_driver',
    description: 'Plane 2 commercial build must not reference local BYOS CLI drivers (agy, codex, grok, delegation).',
    specifierPatterns: [
      /(?:^|\/)delegation\/(?:agy|codex|grok|common)(?:[./-]|$)/i,
      /(?:^|\/)(?:byos[-_]?(?:cli[-_]?)?drivers?|agy[-_]?driver|codex[-_]?driver|grok[-_]?driver|grok-singlehop)(?:[./-]|$)/i,
      /(?:^|\/)start-byos-local(?:\.[a-z]+)?$/i,
      /^@opcorbit\/byos(?:[-/]|$)/i,
    ],
    resolvedPathPatterns: [
      /(?:^|\/)src\/delegation\/(?:agy|codex|grok|common)(?:[./-]|$)/i,
      /(?:^|\/)(?:byos[-_]?(?:cli[-_]?)?drivers?|agy[-_]?driver|codex[-_]?driver|grok[-_]?driver|grok-singlehop)(?:[./-]|$)/i,
      /(?:^|\/)scripts\/start-byos-local(?:\.[a-z]+)?$/i,
    ],
  },
  {
    id: 'R4-01-PERSONAL-QUOTA',
    category: 'personal_quota_collector',
    description: 'Plane 2 commercial build must not reference personal subscription quota collectors.',
    specifierPatterns: [
      /(?:^|\/)(?:personal[-_]?quota|subscription[-_]?quota|quota[-_]?collector|byos[-_]?quota)(?:[./_-]|$)/i,
      /^@opcorbit\/(?:personal-quota|quota-collector)(?:[-/]|$)/i,
    ],
    resolvedPathPatterns: [
      /(?:^|\/)(?:personal[-_]?quota|subscription[-_]?quota|quota[-_]?collector|byos[-_]?quota)(?:[./_-]|$)/i,
    ],
  },
  {
    id: 'R4-01-BROWSER-OPS',
    category: 'browser_ops',
    description: 'Plane 2 commercial build must not reference Plane 1 Browser Ops automation modules.',
    specifierPatterns: [
      /(?:^|\/)(?:browser[-_]?ops|cdp[-_]?ops|playwright[-_]?ops)(?:[./_-]|$)/i,
      /^@opcorbit\/browser-ops(?:[-/]|$)/i,
    ],
    resolvedPathPatterns: [
      /(?:^|\/)(?:browser[-_]?ops|cdp[-_]?ops|playwright[-_]?ops)(?:[./_-]|$)/i,
    ],
  },
  {
    id: 'R4-01-WORKTREE-VIEW',
    category: 'worktree_view',
    description: 'Plane 2 commercial build must not reference developer Worktree views or worktree managers.',
    specifierPatterns: [
      /(?:^|\/)(?:worktree[-_]?view|dev[-_]?worktree|worktree[-_]?manager|git[-_]?worktree[-_]?ops)(?:[./_-]|$)/i,
      /^@opcorbit\/worktree(?:[-/]|$)/i,
    ],
    resolvedPathPatterns: [
      /(?:^|\/)(?:worktree[-_]?view|dev[-_]?worktree|worktree[-_]?manager|git[-_]?worktree[-_]?ops)(?:[./_-]|$)/i,
    ],
  },
];

/**
 * R4-01 Direction 2: Isolated `packages/plane1-*` packages must NEVER reverse-import
 * `app/**`, `features/**`, or `apps/**` (including relative paths, path aliases, or dynamic imports).
 */
export const PLANE1_REVERSE_IMPORT_RULES: readonly ForbiddenImportRule[] = [
  {
    id: 'R4-01-DIR2-PLANE1-NO-APP-FEATURES-APPS',
    category: 'plane1_reverse_import',
    description:
      'packages/plane1-* must not import app/**, features/**, or apps/** (R4-01 Direction 2).',
    specifierPatterns: [
      /^@features(?:\/|$)/i,
      /(?:^|\/)(?:app|features|apps)(?:\/|$)/i,
      /^__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__$/,
    ],
    resolvedPathPatterns: [
      /^(?:app|features|apps)(?:\/|$)/i,
      /(?:^|\/)(?:app|features|apps)(?:\/|$)/i,
    ],
  },
];

/**
 * R4-01 Direction 3: Non-`apps/desktop/**` code must NEVER import `@tauri-apps/*`
 * or `apps/desktop/**`.
 */
export const NON_DESKTOP_BOUNDARY_RULES: readonly ForbiddenImportRule[] = [
  {
    id: 'R4-01-DIR3-NO-TAURI-OR-DESKTOP',
    category: 'desktop_boundary',
    description:
      'Non-apps/desktop/** modules must not import @tauri-apps/* or apps/desktop/** (R4-01 Direction 3).',
    specifierPatterns: [
      /^@tauri-apps(?:\/|$)/i,
      /(?:^|\/)apps\/desktop(?:\/|$)/i,
      /^__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__$/,
    ],
    resolvedPathPatterns: [
      /^apps\/desktop(?:\/|$)/i,
      /(?:^|\/)apps\/desktop(?:\/|$)/i,
    ],
  },
];

export const DIRECTION1_FORBIDDEN_SYMLINK_TARGETS: readonly RegExp[] = [
  /(?:^|\/)packages\/plane1-[^/]+(?:\/|$)/i,
  /(?:^|\/)apps\/desktop(?:\/|$)/i,
];

export const DIRECTION2_FORBIDDEN_SYMLINK_TARGETS: readonly RegExp[] = [
  /^(?:app|features|apps)(?:\/|$)/i,
  /(?:^|\/)(?:app|features|apps)(?:\/|$)/i,
];

export const DIRECTION3_FORBIDDEN_SYMLINK_TARGETS: readonly RegExp[] = [
  /^apps\/desktop(?:\/|$)/i,
  /(?:^|\/)apps\/desktop(?:\/|$)/i,
];

const SYMLINK_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'build',
  'out',
  'coverage',
  '.turbo',
]);

export function normalizeToPosix(inputPath: string): string {
  return inputPath.replace(/\\/g, '/');
}

export function matchForbiddenRule(
  specifier: string,
  resolvedPath: string | null,
  rules: readonly ForbiddenImportRule[] = DEFAULT_FORBIDDEN_RULES,
): ForbiddenImportRule | null {
  const normalizedSpec = normalizeToPosix(specifier.trim());
  const normalizedResolved = resolvedPath ? normalizeToPosix(resolvedPath) : null;

  for (const rule of rules) {
    if (rule.specifierPatterns.some((pattern) => pattern.test(normalizedSpec))) {
      return rule;
    }
    if (
      normalizedResolved !== null &&
      rule.resolvedPathPatterns.some((pattern) => pattern.test(normalizedResolved))
    ) {
      return rule;
    }
  }

  return null;
}

/**
 * R4-01 Direction 1 Extension (AGENTS.md:9):
 * Enumerates `packages/` and forbids any subdirectory or symlink not prefixed with `plane1-`.
 */
export function checkPackagesDirectoryNaming(
  rootDir: string,
): BoundaryStructuralViolation[] {
  const resolvedRoot = path.resolve(rootDir);
  const packagesDir = path.join(resolvedRoot, 'packages');
  if (!fs.existsSync(packagesDir)) {
    return [];
  }

  const stat = fs.lstatSync(packagesDir);
  if (!stat.isDirectory()) {
    return [];
  }

  const violations: BoundaryStructuralViolation[] = [];
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (!/^plane1-[a-z0-9._-]+$/i.test(entry.name)) {
      const relPath = normalizeToPosix(path.join('packages', entry.name));
      violations.push({
        file: relPath,
        line: 1,
        column: 1,
        specifier: relPath,
        ruleId: 'R4-01-DIR1-PACKAGES-PREFIX',
        category: 'non_plane1_package_dir',
        reason: `Unauthorized directory under packages/: "${entry.name}" (only R4-01 isolated packages/plane1-* allowed per AGENTS.md)`,
        formatted: `${relPath}:1 -> ${relPath} [R4-01-DIR1-PACKAGES-PREFIX] (non_plane1_package_dir)`,
      });
    }
  }

  violations.sort((a, b) => a.file.localeCompare(b.file));
  return violations;
}

/**
 * Bidirectional symlink escape guard across R4-01 boundaries.
 * Walks scan targets without blindly traversing symlinks; rejects any symlink
 * resolving outside `rootDir` or into a forbidden boundary directory.
 */
export function checkSymlinkBoundaryEscapes(
  rootDir: string,
  scanTargets: readonly string[],
  forbiddenTargetPatterns: readonly RegExp[],
  ruleId: string,
  reasonPrefix: string,
): BoundaryStructuralViolation[] {
  const resolvedRoot = fs.existsSync(rootDir)
    ? fs.realpathSync(path.resolve(rootDir))
    : path.resolve(rootDir);
  const violations: BoundaryStructuralViolation[] = [];
  const seen = new Set<string>();

  const inspectLink = (absLinkPath: string): void => {
    const relLink = normalizeToPosix(path.relative(resolvedRoot, absLinkPath));
    const rawTarget = fs.readlinkSync(absLinkPath, 'utf8');
    const lexicalTarget = path.resolve(path.dirname(absLinkPath), rawTarget);
    let realTarget = lexicalTarget;
    try {
      realTarget = fs.realpathSync(absLinkPath);
    } catch {
      // Dangling symlink: evaluate lexical target so forbidden targets are still caught.
    }

    const relReal = normalizeToPosix(path.relative(resolvedRoot, realTarget));
    const relLexical = normalizeToPosix(path.relative(resolvedRoot, lexicalTarget));
    const escapesRoot =
      relReal === '..' ||
      relReal.startsWith('../') ||
      path.isAbsolute(relReal);
    const hitsForbidden = forbiddenTargetPatterns.some(
      (pat) => pat.test(relReal) || pat.test(relLexical) || pat.test(normalizeToPosix(rawTarget)),
    );

    if (escapesRoot || hitsForbidden) {
      const targetDisplay = escapesRoot ? normalizeToPosix(realTarget) : relReal;
      const key = `${relLink}:${targetDisplay}:${ruleId}`;
      if (seen.has(key)) return;
      seen.add(key);
      violations.push({
        file: relLink,
        line: 1,
        column: 1,
        specifier: `${relLink} -> ${targetDisplay}`,
        ruleId,
        category: 'symlink_escape',
        reason: escapesRoot
          ? `${reasonPrefix}: symlink escapes repository root (${targetDisplay})`
          : `${reasonPrefix}: symlink targets forbidden boundary (${targetDisplay})`,
        formatted: `${relLink}:1 -> ${targetDisplay} [${ruleId}] (symlink_escape)`,
      });
    }
  };

  const walk = (absTarget: string): void => {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(absTarget);
    } catch {
      return;
    }

    if (stat.isSymbolicLink()) {
      inspectLink(absTarget);
      return;
    }

    if (!stat.isDirectory()) {
      return;
    }

    for (const entry of fs.readdirSync(absTarget, { withFileTypes: true })) {
      if (SYMLINK_SKIP_DIRS.has(entry.name)) continue;
      const childPath = path.join(absTarget, entry.name);
      if (entry.isSymbolicLink()) {
        inspectLink(childPath);
      } else if (entry.isDirectory()) {
        walk(childPath);
      }
    }
  };

  for (const target of scanTargets) {
    const abs = path.isAbsolute(target)
      ? path.resolve(target)
      : path.resolve(resolvedRoot, target);
    walk(abs);
  }

  violations.sort((a, b) => a.file.localeCompare(b.file));
  return violations;
}
