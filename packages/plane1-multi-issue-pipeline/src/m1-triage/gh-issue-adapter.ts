import { SafeExecFileRunner } from '../../../plane1-git-worktree/src/process';
import { assertSafeRepoSlug } from '../../../plane1-git-worktree/src/validation';
import type { HumanApprovalVerifier } from '../approval-receipt';
import type { BacklogIssue, BacklogSnapshot } from '../client-types';
import { repoPathReferences } from '../m2-planner/conflict-domain';
import { claimTriageWriteAuthorization } from './triage-engine';
import type { TriageApplyExecutor } from './triage-engine';

interface Connection<T> {
  nodes: T[];
  pageInfo: { endCursor: string | null; hasNextPage: boolean };
}

interface GitHubIssue {
  number: number;
  title: string;
  body: string;
  updatedAt: string;
  author: { __typename: string } | null;
  labels: Connection<{ name: string }>;
  closedByPullRequestsReferences: {
    nodes: readonly (NonNullable<BacklogIssue['linkedPullRequests']>[number] | null)[];
    pageInfo: { hasNextPage: boolean };
  };
}

const backlogQuery = `query($owner: String!, $repo: String!, $after: String) {
  repository(owner: $owner, name: $repo) {
    issues(first: 50, after: $after, states: OPEN) {
      pageInfo { endCursor hasNextPage }
      nodes {
        number title body updatedAt author { __typename }
        labels(first: 100) { nodes { name } pageInfo { hasNextPage } }
        closedByPullRequestsReferences(first: 50) { nodes { number state } pageInfo { hasNextPage } }
      }
    }
  }
}`;

function declaredPaths(body: string): string[] {
  const references: string[] = [];
  let inFileList = false;
  for (const line of body.split(/\r?\n/)) {
    const heading = /^\s*(?:paths?|affected files)\s*:\s*(.*)$/i.exec(line);
    if (heading) {
      inFileList = true;
      references.push(heading[1] ?? '');
      continue;
    }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(line);
    if (inFileList && item) references.push(item[1] ?? '');
    else if (line.trim()) inFileList = false;
  }
  for (const code of body.matchAll(/`([^`\r\n]+)`/g)) references.push(code[1] ?? '');
  return [...new Set(references.flatMap(repoPathReferences))];
}

export class GhIssueAdapter {
  constructor(private readonly runner = new SafeExecFileRunner()) {}

  private async gh(args: readonly string[]): Promise<string> {
    const result = await this.runner.run('gh', args, { env: { GH_PROMPT_DISABLED: '1' } });
    if (result.exitCode !== 0) throw new Error(`GitHub CLI failed: ${result.stderr || result.errorCode}`);
    return result.stdout;
  }

  async fetchOpenBacklog(repoSlug: string): Promise<BacklogSnapshot> {
    const [owner, repo] = assertSafeRepoSlug(repoSlug).split('/');
    const issues: BacklogIssue[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const args = ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${backlogQuery}`,
        '-f', `owner=${owner}`, '-f', `repo=${repo}`];
      if (cursor) args.push('-f', `after=${cursor}`);
      const response: { errors?: unknown[]; data?: { repository?: { issues: Connection<GitHubIssue> } } } =
        JSON.parse(await this.gh(args));
      const page = response.data?.repository?.issues;
      if (response.errors?.length || !page) throw new Error('GitHub backlog query failed');
      for (const issue of page.nodes) {
        if (issue.labels.pageInfo.hasNextPage) throw new Error(`Issue #${issue.number} has an incomplete label set`);
        const closingReferences = issue.closedByPullRequestsReferences;
        if (closingReferences?.pageInfo?.hasNextPage !== false || !Array.isArray(closingReferences.nodes)) {
          throw new Error(`Issue #${issue.number} has an incomplete linked pull request set`);
        }
        issues.push({
          number: issue.number, title: issue.title, body: issue.body, updatedAt: issue.updatedAt,
          labels: issue.labels.nodes.map(({ name }) => name), authorIsBot: issue.author?.__typename === 'Bot',
          linkedPullRequests: closingReferences.nodes.filter((pr) => pr !== null), paths: declaredPaths(issue.body),
        });
      }
      cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      if (page.pageInfo.hasNextPage && (!cursor || seenCursors.has(cursor))) {
        throw new Error('GitHub backlog pagination did not advance');
      }
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    return { repoSlug, issues, fetchedAt: new Date().toISOString() };
  }

  mutationExecutor(verifier: HumanApprovalVerifier): TriageApplyExecutor {
    return {
      verifier,
      execute: async (proposal) => {
        claimTriageWriteAuthorization(proposal);
        const repo = `github.com/${assertSafeRepoSlug(proposal.repoSlug)}`;
        let executed = 0;
        for (const mutation of proposal.proposedMutations) {
          const target = String(mutation.issueNumber);
          const args = mutation.kind === 'close_issue'
            ? ['issue', 'close', target, '--repo', repo, '--reason', 'not planned']
            : ['issue', 'edit', target, '--repo', repo, '--add-label', mutation.label];
          await this.gh(args);
          executed += 1;
        }
        return executed;
      },
    };
  }
}
