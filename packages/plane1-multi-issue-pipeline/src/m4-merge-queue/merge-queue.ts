import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { assertNotProtectedBranch, assertSafeRepoSlug, assertValidBranchName }
  from '../../../plane1-git-worktree/src/validation';
import { terminateProcessGroup } from '../../../plane1-runtime-guard/src/process-group-supervisor';
import { SerialBucketMutex } from '../../../plane1-runtime-guard/src/serial-bucket-mutex';
import { sha256 } from '../approval-receipt';
import type { HumanApprovalVerifier } from '../approval-receipt';
import type { EnqueueMergeCandidateInput, HumanApprovalReceipt, MergeGateLog, MergeQueueItem } from '../client-types';
import { git, gitCommonDir, gitPaths, gitResult, LockfileIntegrityGuard } from '../m3-executor/lockfile-guard';
import { assertCandidateBranch, repositoryWriteMutex } from '../m3-executor/parallel-pool';
import type { GateCommand, RepositoryProvider } from '../types';
import { createWhiteboxProofCard } from './whitebox-proof';

const mainRef = 'refs/heads/main';
const guardId = 'lockfile-integrity';
const repoMergeMutex = new SerialBucketMutex();
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export interface MergeQueueOptions {
  resolveRepository: RepositoryProvider;
  approvalVerifier: HumanApprovalVerifier;
  evidenceDirectory: string;
  gateCommands: readonly GateCommand[] | ((repoSlug: string) => readonly GateCommand[] | Promise<readonly GateCommand[]>);
}

export type VerifiedMergeCandidate = EnqueueMergeCandidateInput & { candidateSha: string };

interface Evidence {
  directory: string;
  relativePath: string;
}

async function runGate(gate: GateCommand, cwd: string, evidence: Evidence): Promise<MergeGateLog> {
  const filename = `${gate.gateId}.log`;
  const path = join(evidence.directory, filename);
  const file = await open(path, 'wx', 0o600);
  let exitCode: number | null;
  try {
    await file.writeFile(`${JSON.stringify([gate.command, ...(gate.args ?? [])])}\n`);
    exitCode = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(gate.command, [...(gate.args ?? [])], {
        cwd, shell: false, detached: true, env: { ...process.env, ...gate.env, CI: 'true' },
        stdio: ['ignore', file.fd, file.fd],
      });
      let timedOut = false;
      let termination: Promise<unknown> | undefined;
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) {
          termination = terminateProcessGroup(child.pid, {
            reason: 'gate timeout', gracePeriodMs: 150, maxTotalSlaMs: 4_000,
          });
          void termination.catch(() => {});
        }
      }, gate.timeoutMs ?? 120_000);
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        const cleanup = termination ?? (child.pid
          ? terminateProcessGroup(child.pid, { reason: 'gate cleanup', gracePeriodMs: 150, maxTotalSlaMs: 4_000 })
          : Promise.resolve());
        void cleanup.then(() => resolve(timedOut ? null : code), reject);
      });
    });
  } catch (error) {
    await file.writeFile(`\n${message(error)}\n`);
    exitCode = null;
  } finally {
    await file.close();
  }
  if (exitCode === null) await writeFile(path, '\nGate terminated or could not run.\n', { flag: 'a' });
  return { gateId: gate.gateId, exitCode, logFile: `${evidence.relativePath}/${filename}`,
    sha256: sha256(await readFile(path)) };
}

export class MergeQueue {
  readonly concurrency = 1;
  private readonly items = new Map<string, MergeQueueItem>();
  private readonly operations = new SerialBucketMutex();

  constructor(private readonly options: MergeQueueOptions) {}

  list(): readonly MergeQueueItem[] {
    return [...this.items.values()].map((item) => structuredClone(item));
  }

  async enqueue(candidate: VerifiedMergeCandidate): Promise<MergeQueueItem> {
    const { runId, unitId, candidateSha } = candidate;
    const repoSlug = assertSafeRepoSlug(candidate.repoSlug).toLowerCase();
    const branchName = assertValidBranchName(candidate.branchName);
    assertNotProtectedBranch(branchName);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(candidateSha)) throw new Error('Invalid candidate commit SHA');
    return this.serial(async () => {
      for (const item of this.items.values()) {
        if (item.repoSlug === repoSlug && item.runId === runId && item.unitId === unitId) return structuredClone(item);
      }
      const { repoPath } = await this.options.resolveRepository(repoSlug);
      await assertCandidateBranch(repoPath, branchName, candidateSha);
      const item: MergeQueueItem = {
        queueItemId: `merge-${randomUUID()}`, repoSlug, branchName, runId, unitId, candidateSha, status: 'queued',
      };
      this.items.set(item.queueItemId, item);
      return structuredClone(item);
    });
  }

  async processNext(): Promise<MergeQueueItem | null> {
    return this.serial(() => this.processNextUnlocked());
  }

  async reject(queueItemId: string, reason: string): Promise<MergeQueueItem> {
    return this.serial(async () => {
      const item = this.find(queueItemId);
      if (item.status !== 'queued' && item.status !== 'ready_for_human_merge') {
        throw new Error(`Cannot reject candidate in state ${item.status}`);
      }
      item.status = 'rejected_by_human';
      item.reason = reason;
      return structuredClone(item);
    });
  }

  async approveAndMerge(queueItemId: string, receipt: HumanApprovalReceipt | null | undefined): Promise<MergeQueueItem> {
    return this.serial(async () => {
      const item = this.find(queueItemId);
      const proof = item.proof;
      if (item.status !== 'ready_for_human_merge' || !proof) {
        throw new Error(`Cannot merge candidate in state ${item.status}`);
      }
      const { repoPath } = await this.options.resolveRepository(item.repoSlug);
      const gitDir = await gitCommonDir(repoPath);
      const operation = await repoMergeMutex.acquire({ bucketKey: gitDir, holderId: queueItemId, mode: 'queue' });
      try {
        const lock = await repositoryWriteMutex.acquire({ bucketKey: gitDir, holderId: queueItemId, mode: 'queue' });
        try {
          const current = (await git(repoPath, ['rev-parse', '--verify', mainRef])).trim();
          if (current !== proof.rebasedOntoMainSha) {
            item.status = 'queued';
            item.reason = 'Main advanced. Rebase and review a new proof.';
            delete item.proof;
            delete item.rebasedHeadSha;
            delete item.rebasedOntoMainSha;
            delete item.gateLogs;
            delete item.rebaseLog;
            throw new Error(item.reason);
          }
          await assertCandidateBranch(repoPath, item.branchName, proof.candidateSha);
          const worktrees = gitPaths(await git(repoPath, ['worktree', 'list', '--porcelain', '-z']));
          if (worktrees.includes(`branch ${mainRef}`)) {
            throw new Error('Use a bare or detached coordinator repository with main unchecked out');
          }
          await git(repoPath, ['merge-base', '--is-ancestor', current, proof.rebasedHeadSha]);
          await this.options.approvalVerifier.require(receipt, {
            action: 'merge_queue_execute', targetId: queueItemId, payloadSha256: proof.proofDigestSha256,
          });
          await git(repoPath, ['update-ref', '-m', `MIP approval ${queueItemId}`, mainRef, proof.rebasedHeadSha, current]);
          item.status = 'merged';
          item.mergedMainSha = proof.rebasedHeadSha;
        } finally {
          lock.release();
        }
      } finally {
        operation.release();
      }
      await this.processNextUnlocked(item.repoSlug);
      return structuredClone(item);
    });
  }

  private async serial<T>(work: () => Promise<T>): Promise<T> {
    const lease = await this.operations.acquire({ bucketKey: 'merge-queue', holderId: randomUUID(), mode: 'queue' });
    try {
      return await work();
    } finally {
      lease.release();
    }
  }

  private find(id: string): MergeQueueItem {
    const item = this.items.get(id);
    if (!item) throw new Error('Unknown merge queue item');
    return item;
  }

  private async processNextUnlocked(repoSlug?: string): Promise<MergeQueueItem | null> {
    const blocked = new Set([...this.items.values()].filter((item) =>
      item.status === 'ready_for_human_merge').map((item) => item.repoSlug));
    const item = [...this.items.values()].find((candidate) =>
      candidate.status === 'queued' && !blocked.has(candidate.repoSlug) && (!repoSlug || candidate.repoSlug === repoSlug));
    return item ? this.process(item) : null;
  }

  private async audit(evidence: Evidence, gateId: string, text: string, exitCode: number | null): Promise<MergeGateLog> {
    const filename = `${gateId}.log`;
    await writeFile(join(evidence.directory, filename), text, { flag: 'wx', mode: 0o600 });
    return { gateId, exitCode, logFile: `${evidence.relativePath}/${filename}`, sha256: sha256(text) };
  }

  private async process(item: MergeQueueItem): Promise<MergeQueueItem> {
    delete item.reason;
    item.status = 'rebasing';
    let cleanup: (() => Promise<void>) | undefined;
    let evidence: Evidence | undefined;
    let operation: Awaited<ReturnType<SerialBucketMutex['acquire']>> | undefined;
    try {
      const repo = await this.options.resolveRepository(item.repoSlug);
      const root = await realpath(repo.repoPath);
      const gitDir = await gitCommonDir(root);
      operation = await repoMergeMutex.acquire({ bucketKey: gitDir, holderId: item.queueItemId, mode: 'queue' });
      const mainSha = (await git(root, ['rev-parse', '--verify', mainRef])).trim();
      item.rebasedOntoMainSha = mainSha;
      await assertCandidateBranch(root, item.branchName, item.candidateSha);
      const fork = (await git(root, ['merge-base', mainSha, item.candidateSha])).trim();
      if (fork === item.candidateSha) throw new Error('Candidate adds no commits to main');

      const auditRoot = this.options.evidenceDirectory;
      await mkdir(auditRoot, { recursive: true, mode: 0o700 });
      const directory = await mkdtemp(join(auditRoot, `${item.queueItemId}-`));
      evidence = { directory, relativePath: relative(auditRoot, directory) };

      await mkdir(repo.worktreeRoot, { recursive: true });
      const parent = await realpath(repo.worktreeRoot);
      const fromRepo = relative(root, parent);
      if (fromRepo === '' || (!isAbsolute(fromRepo) && fromRepo !== '..' && !fromRepo.startsWith('../'))) {
        throw new Error('Merge worktree root must be outside the primary repository');
      }
      const scratch = await mkdtemp(join(parent, 'mip-merge-'));
      const cwd = join(scratch, 'worktree');
      let attached = false;
      cleanup = async () => {
        const lock = await repositoryWriteMutex.acquire({ bucketKey: gitDir, holderId: item.queueItemId, mode: 'queue' });
        try {
          if (attached) await git(root, ['worktree', 'remove', '--force', cwd]);
          await rm(scratch, { recursive: true, force: true });
        } finally {
          lock.release();
        }
      };
      const addLock = await repositoryWriteMutex.acquire({ bucketKey: gitDir, holderId: item.queueItemId, mode: 'queue' });
      try {
        await git(root, ['worktree', 'add', '--detach', cwd, mainSha]);
        attached = true;
      } finally {
        addLock.release();
      }
      const guard = await LockfileIntegrityGuard.capture(cwd, mainSha);
      await git(cwd, ['checkout', '--detach', item.candidateSha]);
      const rebase = await gitResult(cwd, ['-c', 'rerere.enabled=false', '-c', 'rebase.autoSquash=false',
        '-c', 'commit.gpgsign=false', '-c', 'user.name=MIP', '-c', 'user.email=mip@example.invalid',
        'rebase', '--no-fork-point', '--no-autostash', '--no-update-refs', '--no-rebase-merges',
        '--onto', mainSha, fork]);
      let rebaseOutput = rebase.stdout + rebase.stderr;
      if (rebase.exitCode !== 0) {
        const conflicts = gitPaths(await git(cwd, ['diff', '--name-only', '--diff-filter=U', '-z'])).sort();
        const abort = await gitResult(cwd, ['rebase', '--abort']);
        rebaseOutput += `\nrebase --abort exit: ${abort.exitCode}\n${abort.stdout}${abort.stderr}`;
        item.rebaseLog = await this.audit(evidence, 'rebase', rebaseOutput, rebase.exitCode);
        if (conflicts.length && abort.exitCode === 0) {
          item.conflictFiles = conflicts;
          item.status = 'rejected_text_conflict';
        } else {
          throw new Error('Git rebase failed outside normal text conflict recovery');
        }
      } else {
        item.rebaseLog = await this.audit(evidence, 'rebase', rebaseOutput, 0);
        item.rebasedHeadSha = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
        if (item.rebasedHeadSha === mainSha) throw new Error('Rebase produced no candidate change');
        item.status = 'running_gates';
        await this.checkGates(item, cwd, evidence, guard, mainSha, item.rebasedHeadSha);
        if (item.proof) {
          await git(root, ['update-ref', `refs/mip/proofs/${item.queueItemId}`, item.rebasedHeadSha]);
        }
      }
    } catch (error) {
      item.status = 'rejected_semantic_conflict';
      item.failedGateId ??= 'pipeline-infrastructure';
      item.reason = message(error);
      delete item.proof;
    } finally {
      try {
        await cleanup?.();
      } catch (error) {
        item.status = 'rejected_semantic_conflict';
        item.failedGateId ??= 'worktree-cleanup';
        item.reason = [item.reason, message(error)].filter(Boolean).join('\n');
        delete item.proof;
      }
      if (evidence) {
        try {
          await writeFile(join(evidence.directory, 'result.json'), JSON.stringify(item, null, 2) + '\n',
            { flag: 'wx', mode: 0o600 });
        } catch (error) {
          item.status = 'rejected_semantic_conflict';
          item.failedGateId ??= 'evidence-write';
          item.reason = message(error);
          delete item.proof;
        }
      }
      operation?.release();
    }
    return structuredClone(item);
  }

  private async checkGates(item: MergeQueueItem, cwd: string, evidence: Evidence, guard: LockfileIntegrityGuard,
    mainSha: string, headSha: string): Promise<void> {
    try {
      await guard.verify();
    } catch (error) {
      item.gateLogs = [await this.audit(evidence, guardId, message(error) + '\n', 1)];
      item.failedGateId = guardId;
      item.reason = message(error);
      item.status = 'rejected_semantic_conflict';
      return;
    }
    const commands = structuredClone(typeof this.options.gateCommands === 'function'
      ? await this.options.gateCommands(item.repoSlug) : this.options.gateCommands);
    const ids = new Set(['rebase', guardId]);
    if (!commands.length) throw new Error('At least one repository gate is required');
    for (const gate of commands) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(gate.gateId) || ids.has(gate.gateId) || !gate.command ||
        (gate.timeoutMs !== undefined && (!Number.isSafeInteger(gate.timeoutMs) || gate.timeoutMs < 1))) {
        throw new Error('Invalid or duplicate merge gate configuration');
      }
      ids.add(gate.gateId);
    }
    const logs: MergeGateLog[] = [];
    const guardFailures: string[] = [];
    for (const gate of commands) {
      logs.push(await runGate(gate, cwd, evidence));
      try {
        if ((await git(cwd, ['rev-parse', 'HEAD'])).trim() !== headSha ||
          (await git(cwd, ['status', '--porcelain', '--untracked-files=all'])).length) {
          throw new Error(`Gate ${gate.gateId} changed the candidate worktree`);
        }
      } catch (error) {
        guardFailures.push(message(error));
      }
    }
    let files: string[] = [];
    try {
      files = await guard.verify();
    } catch (error) {
      guardFailures.push(message(error));
    }
    const guardLog = guardFailures.length ? guardFailures.join('\n') + '\n' : 'Lockfile and protected paths verified.\n';
    logs.push(await this.audit(evidence, guardId, guardLog, guardFailures.length ? 1 : 0));
    item.gateLogs = logs;
    const failed = logs.find((log) => log.exitCode !== 0);
    if (failed) {
      item.failedGateId = failed.gateId;
      item.reason = `Gate ${failed.gateId} failed`;
      item.status = 'rejected_semantic_conflict';
      return;
    }
    item.proof = createWhiteboxProofCard({ item, mainSha, headSha, changedFiles: files, gateLogs: logs });
    item.status = 'ready_for_human_merge';
  }
}
