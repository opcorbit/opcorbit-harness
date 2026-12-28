export type IsolationCategory =
  | 'plane1_package'
  | 'byos_cli_driver'
  | 'personal_quota_collector'
  | 'browser_ops'
  | 'worktree_view'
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
