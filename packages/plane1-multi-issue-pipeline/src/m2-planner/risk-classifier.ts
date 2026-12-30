import type { BacklogIssue, RiskTier } from '../client-types';
import { conflictDomain, foldRepoPath, inDir, isSharedPrimitivePath, repoPathReferences } from './conflict-domain';

export const STAGE01_FORBIDDEN_PATHS = [
  'app/api/plane1/[...path]/route.plane1.ts',
  'app/cockpit/CockpitClientHost.tsx',
  'app/cockpit/page.plane1.tsx',
  'packages/plane1-cockpit-runtime/scripts/start-host.ts',
  'packages/plane1-cockpit-runtime/src/client-types.ts',
  'packages/plane1-cockpit-runtime/src/host-app.tsx',
  'packages/plane1-cockpit-runtime/src/http-cockpit-adapter.ts',
  'packages/plane1-cockpit-runtime/src/ip01-host-audit.ts',
  'packages/plane1-cockpit-runtime/src/ip01-isolation.ts',
  'packages/plane1-cockpit-runtime/src/server.ts',
  'packages/plane1-cockpit-runtime/tests/ip01-s01-isolation.test.ts',
  'packages/plane1-cockpit-runtime/tests/ip01-web-01-handshake-audit.test.ts',
  'tests/e2e/web/ip01-web-01-cold-open.spec.ts',
  'contracts/identity.ts',
] as const;

const stage01 = new Set(STAGE01_FORBIDDEN_PATHS.map((path) => path.toLowerCase()));
const redDirectories = [
  'src/policy', 'src/control-plane', 'app/api/v1/session', 'packages/plane1-isolation-and-bots/src/isolation',
  'src/ai/metering', 'app/api/v1/billing-audit', 'app/api/v1/metering', 'db/migrations', 'db/schema', 'contracts',
  '.github/workflows', '.github/actions', 'app/(auth)', 'app/api/plane1',
];
const redExact = new Set([
  'src/http/auth-context.ts', 'drizzle.config.ts', 'packages/plane1-cockpit-runtime/src/confirm-ticket.ts',
  'packages/plane1-multi-issue-pipeline/src/approval-receipt.ts',
]);
const redPrefixes = ['scripts/verify-commercial-isolation', 'scripts/commercial-nft-adapter',
  'src/domain/reconciliation/billing'];

export function isStage01ForbiddenPath(raw: string): boolean {
  const path = foldRepoPath(raw);
  return path === null || stage01.has(path);
}

export function isRedTierPath(raw: string): boolean {
  const path = foldRepoPath(raw);
  return path === null || stage01.has(path) || redExact.has(path) ||
    redDirectories.some((directory) => inDir(path, directory)) ||
    redPrefixes.some((prefix) => path.startsWith(prefix));
}

const redKeywords = [
  /\b(?:security|auth|rbac|c01|revocation)\b|鉴权|权限|安全边界/i,
  /\b(?:wallet|billing|ledger|payment)\b|账务|钱包|计费/i,
  /\b(?:db-migration|migration|alter\s+table|schema\s+change)\b|数据库迁移/i,
  /\b(?:breaking-change|breaking-api)\b|破坏性变更/i,
];

export interface IssueRisk {
  riskTier: RiskTier;
  reasons: readonly string[];
  conflictDomains: readonly string[];
  sharedPrimitive: boolean;
}

export function classifyIssueRisk(issue: BacklogIssue): IssueRisk {
  const rawPaths = issue.paths ?? [];
  const paths = rawPaths.map(foldRepoPath).filter((path): path is string => path !== null);
  const unknown = issue.domainUnknown === true || paths.length === 0 || paths.length !== rawPaths.length;
  const sharedPrimitive = paths.some(isSharedPrimitivePath);
  const modules = [...new Set(paths.map(conflictDomain))].sort();
  const conflictDomains = unknown ? ['*'] : modules;
  const mentionedPaths = repoPathReferences(`${issue.title}\n${issue.body ?? ''}`)
    .map(foldRepoPath).filter((path): path is string => path !== null);
  const reasons = [...new Set([...paths, ...mentionedPaths].filter(isRedTierPath))].sort()
    .map((path) => `red path: ${path}`);
  if (rawPaths.some((path) => foldRepoPath(path) === null)) reasons.push('unsafe repository path');
  const text = [issue.title, issue.body ?? '', ...issue.labels].join('\n');
  for (const [index, reason] of ['security boundary', 'billing or metering', 'database migration', 'breaking API'].entries()) {
    if (redKeywords[index]?.test(text)) reasons.push(reason);
  }
  if (reasons.length) return { riskTier: 'red', reasons, conflictDomains, sharedPrimitive };
  if (sharedPrimitive) reasons.push('shared primitive or manifest');
  if (unknown) reasons.push('unknown domain');
  if (modules.length >= 2) reasons.push('cross-module change');
  return { riskTier: reasons.length ? 'yellow' : 'green', reasons, conflictDomains, sharedPrimitive };
}
