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

const unresolvedModuleLoadRule: ForbiddenImportRule = {
  id: 'R4-01-UNRESOLVED-MODULE-LOAD',
  category: 'plane1_package',
  description: 'Module loaders within this boundary must have statically identifiable targets.',
  specifierPatterns: [/^__UNRESOLVED_MODULE_LOAD__$/],
  resolvedPathPatterns: [],
};

export const DEFAULT_FORBIDDEN_RULES: readonly ForbiddenImportRule[] = [
  unresolvedModuleLoadRule,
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
 * repository-root `app/**`, `features/**`, or `apps/**` (including relative paths,
 * path aliases, or dynamic imports), while allowing package-local subdirectories
 * such as `./features/list` that resolve inside `packages/plane1-*`.
 */
export const PLANE1_REVERSE_IMPORT_RULES: readonly ForbiddenImportRule[] = [
  unresolvedModuleLoadRule,
  {
    id: 'R4-01-DIR2-PLANE1-NO-APP-FEATURES-APPS',
    category: 'plane1_reverse_import',
    description:
      'packages/plane1-* must not import repo-root app/**, features/**, or apps/** (R4-01 Direction 2).',
    specifierPatterns: [
      /^@(?:features|app|apps)(?:\/|$)/i,
      /^(?:app|features|apps)(?:\/|$)/i,
      /^__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__$/,
    ],
    resolvedPathPatterns: [
      /^(?:app|features|apps)(?:\/|$)/i,
    ],
  },
];

/**
 * R4-01 Direction 3: Non-`apps/desktop/**` code must NEVER import `@tauri-apps/*`,
 * `apps/desktop/**`, or unresolved dynamic `createRequire(...)` expressions that could
 * resolve desktop modules at runtime (N-P2-01 + Bugbot 5109881742).
 * Pre-existing local bootstrap loaders (`scripts/start-byos-local.mjs`, `scripts/start-serving.mjs`)
 * are explicitly tracked as exact `{ file, specifier, ruleId }` audit tuples below.
 */
export const NON_DESKTOP_BOUNDARY_RULES: readonly ForbiddenImportRule[] = [
  unresolvedModuleLoadRule,
  {
    id: 'R4-01-DIR3-NO-TAURI-OR-DESKTOP',
    category: 'desktop_boundary',
    description:
      'Non-apps/desktop/** modules must not import @tauri-apps/*, apps/desktop/**, or unresolved dynamic createRequire (R4-01 Direction 3).',
    specifierPatterns: [
      /^@tauri-apps(?:\/|$)/i,
      /(?:^|\/)apps\/desktop(?:\/|$)/i,
      /^__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__$/,
    ],
    resolvedPathPatterns: [
      /^apps\/desktop(?:\/|$)/i,
    ],
  },
];

export interface LegacyCrossLayerTestException {
  readonly profile: 'plane1-reverse' | 'non-desktop';
  readonly file: string;
  readonly specifier: string;
  readonly ruleId: string;
  readonly reason: string;
  readonly migrationOwner: string;
}

/**
 * Explicit exact-tuple `{ profile, file, specifier, ruleId }` audit exceptions for pre-existing
 * `origin/main@5a731c6f` cross-layer tests and dynamic local `createRequire` bootstrappers
 * outside Gate 1 PR write scope.
 * - Any NEW violation inside an exempted file fails immediately (`exit 1`).
 * - Any listed exception whose file is removed or whose violation no longer reproduces fails
 *   closed (`exit 2`) so stale exceptions can never linger.
 */
export const LEGACY_CROSS_LAYER_TEST_EXCEPTIONS: readonly LegacyCrossLayerTestException[] = [
  {
    profile: 'plane1-reverse',
    file: 'packages/plane1-multi-issue-pipeline/tests/client-types-parity.test.ts',
    specifier: '../../../app/cockpit/batch-issues/client-types.js',
    ruleId: 'R4-01-DIR2-PLANE1-NO-APP-FEATURES-APPS',
    reason:
      'Pre-existing origin/main@5a731c6f compile-time type-parity test comparing plane1-multi-issue-pipeline against app/cockpit/batch-issues/client-types.ts.',
    migrationOwner: 'Role I / plane1-multi-issue-pipeline parity test relocation',
  },
  {
    profile: 'non-desktop',
    file: 'tests/integration/w0-k1-cross-client-e2e.test.ts',
    specifier: '../../apps/desktop/src/lib/apiClient',
    ruleId: 'R4-01-DIR3-NO-TAURI-OR-DESKTOP',
    reason:
      'Pre-existing origin/main@5a731c6f cross-client E2E importing apps/desktop/src/lib/apiClient; scheduled for migration in W2-H5-Edge.',
    migrationOwner: 'W2-H5-Edge (work/cross-platform-v0.1/plan.md §5.2)',
  },
  {
    profile: 'non-desktop',
    file: 'tests/integration/w0-k1-cross-client-e2e.test.ts',
    specifier: '../../apps/desktop/src/lib/tauriBridge',
    ruleId: 'R4-01-DIR3-NO-TAURI-OR-DESKTOP',
    reason:
      'Pre-existing origin/main@5a731c6f cross-client E2E importing apps/desktop/src/lib/tauriBridge; scheduled for migration in W2-H5-Edge.',
    migrationOwner: 'W2-H5-Edge (work/cross-platform-v0.1/plan.md §5.2)',
  },
  {
    profile: 'non-desktop',
    file: 'scripts/start-byos-local.mjs',
    specifier: '__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__',
    ruleId: 'R4-01-DIR3-NO-TAURI-OR-DESKTOP',
    reason:
      'Pre-existing origin/main@5a731c6f local BYOS bootstrapper loading src/delegation/common/local-cli.ts via createRequire(import.meta.url)(path.join(ROOT_DIR, ...)); verified zero desktop dependency.',
    migrationOwner: 'Role I / scripts static loader refactor',
  },
  {
    profile: 'non-desktop',
    file: 'scripts/start-serving.mjs',
    specifier: '__UNRESOLVED_DYNAMIC_CREATE_REQUIRE__',
    ruleId: 'R4-01-DIR3-NO-TAURI-OR-DESKTOP',
    reason:
      'Pre-existing origin/main@5a731c6f local serving bootstrapper loading src/http/reverse-proxy.ts via createRequire(import.meta.url)(path.join(ROOT_DIR, ...)); verified zero desktop dependency.',
    migrationOwner: 'Role I / scripts static loader refactor',
  },
] as const;

/**
 * Repo-root anchored forbidden symlink targets per R4-01 direction.
 * Anchored to repository-root first segments so package-local symlinks (e.g.
 * `packages/plane1-a/src/link -> ./features`) never false-positive.
 */
export const DIRECTION1_FORBIDDEN_SYMLINK_TARGETS: readonly RegExp[] = [
  /^packages\/plane1-[^/]+(?:\/|$)/i,
  /^apps\/desktop(?:\/|$)/i,
];

export const DIRECTION2_FORBIDDEN_SYMLINK_TARGETS: readonly RegExp[] = [
  /^(?:app|features|apps)(?:\/|$)/i,
];

export const DIRECTION3_FORBIDDEN_SYMLINK_TARGETS: readonly RegExp[] = [
  /^apps\/desktop(?:\/|$)/i,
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

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * R4-01 Direction 1 Extension (AGENTS.md:9):
 * Enumerates `packages/` and forbids:
 * 1. Any symbolic link package root under `packages/` (even if named `plane1-*`, prevents boundary bypass).
 * 2. Any directory under `packages/` not prefixed with `plane1-`.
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
    const relPath = normalizeToPosix(path.join('packages', entry.name));
    if (entry.isSymbolicLink()) {
      violations.push({
        file: relPath,
        line: 1,
        column: 1,
        specifier: relPath,
        ruleId: 'R4-01-DIR1-PACKAGES-SYMLINK',
        category: 'symlink_escape',
        reason: `Symbolic link package root forbidden under packages/: "${entry.name}" (prevents R4-01 boundary bypass)`,
        formatted: `${relPath}:1 -> ${relPath} [R4-01-DIR1-PACKAGES-SYMLINK] (symlink_escape)`,
      });
      continue;
    }
    if (!entry.isDirectory()) continue;
    if (!/^plane1-[a-z0-9._-]+$/i.test(entry.name)) {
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

  violations.sort((a, b) => compareCodeUnits(a.file, b.file));
  return violations;
}

export interface SymlinkBoundaryScanOptions {
  /**
   * Repo-relative POSIX directory prefixes whose internal symlinks belong to the
   * target zone itself (e.g. `apps/desktop` under Direction 3) and should not be
   * flagged as boundary-crossing trampolines from outside zones.
   */
  readonly skipRelativePrefixes?: readonly string[];
}

/**
 * Bidirectional & repo-wide symlink escape guard across R4-01 boundaries.
 * Walks scan targets (including repo root for trampoline symlinks) without blindly
 * traversing symlinks; rejects any symlink resolving outside `rootDir` or into a
 * forbidden repo-root-anchored boundary directory.
 */
export function checkSymlinkBoundaryEscapes(
  rootDir: string,
  scanTargets: readonly string[],
  forbiddenTargetPatterns: readonly RegExp[],
  ruleId: string,
  reasonPrefix: string,
  options: SymlinkBoundaryScanOptions = {},
): BoundaryStructuralViolation[] {
  const resolvedRoot = fs.existsSync(rootDir)
    ? fs.realpathSync(path.resolve(rootDir))
    : path.resolve(rootDir);
  const skipPrefixes = (options.skipRelativePrefixes ?? []).map((p) =>
    normalizeToPosix(p).replace(/^\/+|\/+$/g, ''),
  );
  const violations: BoundaryStructuralViolation[] = [];
  const seen = new Set<string>();

  const isSkippedZone = (relPosix: string): boolean => {
    for (const prefix of skipPrefixes) {
      if (relPosix === prefix || relPosix.startsWith(`${prefix}/`)) {
        return true;
      }
    }
    return false;
  };

  const inspectLink = (absLinkPath: string): void => {
    const relLink = normalizeToPosix(path.relative(resolvedRoot, absLinkPath));
    if (isSkippedZone(relLink)) {
      return;
    }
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
    // Match strictly against repo-root-relative targets (never raw relative segments)
    // so package-local symlinks like `packages/plane1-a/src/link -> ./features` do not false-positive.
    const hitsForbidden = forbiddenTargetPatterns.some(
      (pat) => pat.test(relReal) || pat.test(relLexical),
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

    const relDir = normalizeToPosix(path.relative(resolvedRoot, absTarget));
    if (relDir && relDir !== '.' && isSkippedZone(relDir)) {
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

  violations.sort((a, b) => compareCodeUnits(a.file, b.file));
  return violations;
}
