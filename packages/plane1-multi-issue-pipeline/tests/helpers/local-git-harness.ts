import { randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { QuotaVelocityGuard } from '../../../plane1-runtime-guard/src/quota-velocity-guard';
import type { QuotaBucketReading } from '../../../plane1-runtime-guard/src/types';
import { createMipPipelineService, FileBackedConsumedNonceStore, HumanApprovalVerifier, signHumanApprovalReceipt }
  from '../../src';
import type { ApprovalAction, BacklogIssue, GateCommand, HumanApprovalReceipt, PipelineRunSnapshot,
  PipelineService, PipelineServiceDeps, ReviewCandidate, ReviewWipProvider, WorkerCommand } from '../../src';
import { git, gitPaths, gitResult } from '../../src/m3-executor/lockfile-guard';

const require = createRequire(import.meta.url);
export const tsGate: GateCommand = {
  gateId: 'typecheck', command: process.execPath, args: [require.resolve('typescript/bin/tsc'), '--noEmit'],
};
export const nowIso = '2026-12-30T12:00:00.000Z';
export const tsconfig = JSON.stringify({
  compilerOptions: { strict: true, target: 'ES2022', module: 'commonjs', skipLibCheck: true, types: [] },
  include: ['src/**/*.ts'],
});
const terminal = new Set(['completed', 'failed', 'aborted']);

export function issue(number: number, paths: readonly string[], options: Partial<BacklogIssue> = {}): BacklogIssue {
  return { number, title: `Fix issue ${number}`, updatedAt: nowIso, labels: [], paths, ...options };
}

export async function writeFiles(cwd: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const filename = join(cwd, path);
    await mkdir(dirname(filename), { recursive: true });
    await writeFile(filename, content);
  }
}

export async function poll<T>(observe: () => T | Promise<T>, accept: (value: T) => boolean,
  timeout = 12_000): Promise<T> {
  const end = performance.now() + timeout;
  do {
    const value = await observe();
    if (accept(value)) return value;
    await delay(25);
  } while (performance.now() < end);
  throw new Error(`Timed out. Last observation: ${JSON.stringify(await observe())}`);
}

export async function waitRun(service: PipelineService, runId: string): Promise<PipelineRunSnapshot> {
  const state = await poll(() => service.getRun(runId), (run) => run !== null && terminal.has(run.status));
  if (!state) throw new Error('Missing run');
  return state;
}

export async function sourceTreeChangedPaths(cwd: string): Promise<string[]> {
  const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
  let base = 'HEAD';
  for (const ref of ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/heads/main', '@{upstream}']) {
    const exists = await gitResult(root, ['rev-parse', '--verify', '--quiet', ref]);
    if (exists.exitCode !== 0) continue;
    base = (await git(root, ['merge-base', 'HEAD', ref])).trim();
    break;
  }
  const diffs = await Promise.all([
    git(root, ['diff', '--name-only', '--no-renames', '-z', base, '--']),
    git(root, ['diff', '--cached', '--name-only', '--no-renames', '-z', base, '--']),
    git(root, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  return [...new Set(diffs.flatMap(gitPaths))].sort();
}

export class LocalReviewWip implements ReviewWipProvider {
  readonly opened: Array<Pick<ReviewCandidate, 'branchName' | 'candidateSha'> & { id: string }> = [];
  private readonly pending = new Set<string>();
  private nextId = 0;

  constructor(private readonly limit = true) {}

  getPendingReviewCount(): number {
    return this.limit ? this.pending.size : 0;
  }

  async publishCandidate(candidate: ReviewCandidate): Promise<string> {
    candidate.signal.throwIfAborted();
    const id = `local-review-${++this.nextId}`;
    const actual = (await git(candidate.worktreePath, ['rev-parse', 'HEAD'])).trim();
    if (actual !== candidate.candidateSha) throw new Error('Review branch did not point to guarded commit');
    this.opened.push({ id, branchName: candidate.branchName, candidateSha: actual });
    this.pending.add(id);
    return id;
  }

  release(): void {
    const id = this.pending.values().next().value;
    if (!id) throw new Error('No pending review');
    this.pending.delete(id);
  }
}

export function fileWorker(files: Record<string, string>): WorkerCommand {
  return {
    command: process.execPath,
    args: ['-e', `
      const fs = require('node:fs');
      const path = require('node:path');
      for (const [file, content] of Object.entries(JSON.parse(process.argv[1]))) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      }
    `, JSON.stringify(files)],
  };
}

export async function localGitHarness(files: Record<string, string> = {}, artifactLabel?: string) {
  const root = await mkdtemp(join(tmpdir(), 'ooh-mip-test-'));
  const repoPath = join(root, 'remote.git');
  const seed = join(root, 'seed');
  const worktreeRoot = join(root, 'worktrees');
  const evidenceDirectory = join(root, 'evidence');
  const repoSlug = `fixtures/mip-${randomUUID()}`;
  const key = randomBytes(32);
  const nonces = join(root, 'nonces');
  const verifier = new HumanApprovalVerifier(key, new FileBackedConsumedNonceStore(nonces));
  const quotaGuard = new QuotaVelocityGuard();
  const reviews = new LocalReviewWip(false);
  const readings = (usedPercent: number, now: number, expected: number): QuotaBucketReading => ({
    bucketId: 'codex-5h', providerFamily: 'codex', sourceCli: 'codex', window: '5h',
    usedPercent, remainingPercent: 100 - usedPercent, windowDurationMs: 18_000_000,
    resetAt: new Date(now + (1 - expected / 100) * 18_000_000).toISOString(), collectedAt: new Date(now).toISOString(),
  });
  await git(root, ['init', '--bare', '--initial-branch=main', repoPath]);
  await git(root, ['init', '--initial-branch=main', seed]);
  await git(seed, ['config', 'user.name', 'Fixture']);
  await git(seed, ['config', 'user.email', 'fixture@example.invalid']);
  await writeFiles(seed, {
    'package.json': '{"name":"mip-local-fixture","private":true}\n',
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n", 'tsconfig.json': tsconfig,
    'src/base.ts': 'export const base = 1;\n', ...files,
  });
  await git(seed, ['add', '--all']);
  await git(seed, ['commit', '-m', 'Fixture baseline']);
  await git(seed, ['push', repoPath, 'main']);
  const baseline = (await git(repoPath, ['rev-parse', 'refs/heads/main'])).trim();
  const resolveRepository = () => ({ repoPath, worktreeRoot });
  const issueSets = new Map<PipelineService, readonly BacklogIssue[]>();
  const harness = {
    root, repoPath, worktreeRoot, evidenceDirectory, repoSlug, baseline, verifier, reviews, quotaGuard, resolveRepository,
    newVerifier: () => new HumanApprovalVerifier(key, new FileBackedConsumedNonceStore(nonces)),
    quotaReading: readings,
    receipt(action: ApprovalAction, targetId: string, payloadSha256: string,
      overrides: Partial<HumanApprovalReceipt> = {}): HumanApprovalReceipt {
      const now = Date.now();
      return signHumanApprovalReceipt(key, {
        v: 1, protocol: 'mip_appr.v1', receiptId: randomUUID(), action, targetId, payloadSha256,
        approvedBy: 'local-fixture-reviewer', nonce: randomUUID(), issuedAtMs: now - 100,
        expiresAtMs: now + 59_000, ...overrides,
      });
    },
    service(execution: Partial<PipelineServiceDeps['execution']> = {},
      overrides: Partial<Omit<PipelineServiceDeps, 'execution'>> = {}): PipelineService {
      const service: PipelineService = createMipPipelineService({
        verifier,
        fetchOpenBacklog: async () => ({ repoSlug, issues: issueSets.get(service) ?? [] }),
        triageExecutor: async (proposal) => proposal.proposedMutations.length,
        mergeQueue: { evidenceDirectory, gateCommands: [tsGate] },
        ...overrides,
        execution: {
          stateDirectory: join(root, 'state'), resolveRepository, resolveWorkerCommand: () => fileWorker({
            'src/base.ts': 'export const base = 2;\n',
          }),
          quotaGuard, quotaFamily: 'codex', reviewWipProvider: reviews, pollIntervalMs: 25, ...execution,
        },
      });
      return service;
    },
    async plan(service: PipelineService, issues: readonly BacklogIssue[]) {
      issueSets.set(service, issues);
      const proposal = await service.runTriage({ repoSlug, nowIso });
      return service.buildPlan({ proposalId: proposal.proposalId });
    },
    async mainSha(): Promise<string> {
      return (await git(repoPath, ['rev-parse', 'refs/heads/main'])).trim();
    },
    async checkRef(ref: string, logName?: string) {
      const cwd = await mkdtemp(join(root, 'ref-check-'));
      await git(repoPath, ['worktree', 'add', '--detach', cwd, ref]);
      try {
        const result = await new (await import('../../../plane1-git-worktree/src/process')).SafeExecFileRunner()
          .run(tsGate.command, tsGate.args ?? [], { cwd });
        if (logName) await writeFile(join(evidenceDirectory, `${logName}.log`),
          `exit=${result.exitCode}\n${result.stdout}${result.stderr}`);
        return result;
      } finally {
        await git(repoPath, ['worktree', 'remove', '--force', cwd]);
      }
    },
    async branch(name: string, changes: Record<string, string>): Promise<string> {
      const cwd = join(root, `branch-${randomUUID()}`);
      await git(repoPath, ['worktree', 'add', '-b', name, cwd, baseline]);
      try {
        await writeFiles(cwd, changes);
        await git(cwd, ['add', '--all']);
        await git(cwd, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', name]);
        return (await git(cwd, ['rev-parse', 'HEAD'])).trim();
      } finally {
        await git(repoPath, ['worktree', 'remove', '--force', cwd]);
      }
    },
    async worktrees(): Promise<string> {
      return git(repoPath, ['worktree', 'list', '--porcelain']);
    },
    async mainLockfile(): Promise<string> {
      return git(repoPath, ['show', 'refs/heads/main:pnpm-lock.yaml']);
    },
    async close(): Promise<void> {
      const output = process.env.MIP_EVIDENCE_DIR;
      try {
        if (output && artifactLabel) {
          await mkdir(output, { recursive: true });
          await cp(evidenceDirectory, join(output, artifactLabel), { recursive: true });
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    async readLog(path: string): Promise<string> {
      return readFile(join(evidenceDirectory, path), 'utf8');
    },
  };
  await mkdir(evidenceDirectory, { recursive: true });
  if ((await gitResult(repoPath, ['rev-parse', '--is-bare-repository'])).stdout.trim() !== 'true') {
    throw new Error('Fixture repository is not bare');
  }
  return harness;
}

export type LocalGitHarness = Awaited<ReturnType<typeof localGitHarness>>;
