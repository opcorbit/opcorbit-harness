// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AnnotationsEngineeringPanel } from '../../features/deliverables/AnnotationsEngineeringPanel';
import type {
  ChangeReviewIssue,
  ManagedEngineeringEvidenceBoard,
} from '../../src/artifacts/engineering-evidence-p5';

const when = '2026-12-28T00:00:00.000Z';
const baseSha = 'abc1234';
const firstSha = 'def1234';
const secondSha = 'fac1234';
const firstId = 'review-first';
const secondId = 'review-second';

function issue(issueId: string): ChangeReviewIssue {
  return {
    issueId,
    description: `问题 ${issueId}`,
    filePath: 'src/example.ts',
    lineRange: 'L1-L2',
    severity: 'major',
    status: 'open',
    returnedFromSurface: 'mobile_web',
    returnedByActorId: 'reviewer',
    returnedAt: when,
    reverifiedAt: null,
    reverifiedByActorId: null,
    reverifiedCommitSha: null,
    reverificationEvidence: null,
  };
}

function board(
  reviewId: string,
  recordVersion = 1,
  commitSha = baseSha,
  issues = [issue('issue-a'), issue('issue-b')],
): ManagedEngineeringEvidenceBoard {
  return {
    title: '同名看板',
    recordVersion,
    review: {
      reviewId,
      tenantId: 'tenant-test',
      projectId: 'project-test',
      readOnly: true,
      engineeringExecutionForbidden: true,
      stage: 'modified',
      commitSha,
      prNumber: null,
      deploymentRef: null,
      evidenceSummary: '修订记录',
      reviewedAt: when,
    },
    baseline: {
      workspaceId: 'example',
      repoSlug: 'example/repo',
      branchName: 'main',
      commitSha,
      baselineDigestSha256: 'a'.repeat(64),
      baselineConfirmed: true,
      confirmedByActorId: 'reviewer',
      confirmedAt: when,
    },
    stageState: {
      stage: 'modified',
      isModified: true,
      isMerged: false,
      isDeployed: false,
      prNumber: null,
      mergeCommitSha: null,
      mergedAt: null,
      deploymentRef: null,
      deploymentEnvironment: null,
      deployedAt: null,
      deploymentEvidenceDigestSha256: null,
      mergedVsDeployedWarning: '',
    },
    reviewLifecycleStatus: 'returned_with_issues',
    localizations: [],
    issues,
    sanitizationVerified: true,
    visibleToOperator: true,
    createdAt: when,
    updatedAt: when,
    closedAt: null,
    closedByActorId: null,
  };
}

function result(
  issueId: string,
  pass: boolean,
  commit: string,
  evidence: string,
): ChangeReviewIssue {
  return {
    ...issue(issueId),
    status: pass ? 'reverified_closed' : 'open',
    reverifiedCommitSha: commit,
    reverificationEvidence: evidence,
    reverifiedAt: pass ? when : null,
    reverifiedByActorId: pass ? 'reviewer' : null,
  };
}

function receipt(updated: ManagedEngineeringEvidenceBoard): Response {
  const closed = updated.issues.filter((entry) => entry.status === 'reverified_closed');
  const open = updated.issues.filter((entry) => entry.status === 'open');
  return Response.json({
    ok: true,
    data: {
      board: updated,
      newlyClosedIssueIds: closed.map((entry) => entry.issueId),
      remainingOpenIssueIds: open.map((entry) => entry.issueId),
      readyToClose: open.length === 0,
    },
  });
}

function findButton(scope: ParentNode, name: string): HTMLButtonElement | undefined {
  return Array.from(scope.querySelectorAll('button')).find(
    (entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === name,
  );
}

function button(scope: ParentNode, name: string): HTMLButtonElement {
  const found = findButton(scope, name);
  expect(found, `按钮 ${name}`).toBeDefined();
  return found!;
}

function field(scope: ParentNode, name: string): HTMLInputElement | HTMLTextAreaElement {
  const found = Array.from(scope.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')).find(
    (entry) =>
      entry.getAttribute('aria-label') === name ||
      Array.from(entry.labels ?? []).some((label) => label.textContent?.trim() === name),
  );
  expect(found, `字段 ${name}`).toBeDefined();
  return found!;
}

function setValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
  expect(set).toBeDefined();
  act(() => {
    set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function fill(row: HTMLElement, sha: string, evidence: string) {
  setValue(field(row, '修订版本'), sha);
  setValue(field(row, '复验证据'), evidence);
}

async function click(target: HTMLButtonElement) {
  await act(async () => target.click());
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

describe('US-132 逐条复验', () => {
  let root: Root;
  let container: HTMLDivElement;
  let snapshot: ManagedEngineeringEvidenceBoard[];
  let patch: ReturnType<typeof vi.fn<(url: string, request: RequestInit) => Promise<Response>>>;
  let collection: ReturnType<typeof vi.fn<() => Promise<Response>>>;

  function row(id: string) {
    const found = container.querySelector<HTMLElement>(`[data-testid="item-${id}"]`);
    expect(found, `问题行 ${id}`).not.toBeNull();
    return found!;
  }

  async function mount(initial = snapshot) {
    await act(async () => {
      root.render(<AnnotationsEngineeringPanel initialTab="p5_engineering" initialBoards={initial} />);
    });
  }

  function expectPatch(index: number, reviewId: string, version: number, id: string,
    sha: string, evidence: string, pass: boolean) {
    const call = patch.mock.calls[index];
    expect(call).toBeDefined();
    const [url, request] = call!;
    expect(url).toBe(`/api/v1/engineering-review/${reviewId}`);
    expect(request.method).toBe('PATCH');
    const headers = new Headers(request.headers);
    expect(headers.get('if-match')).toBe(`"v${version}"`);
    expect(headers.get('idempotency-key')).toBeTruthy();
    expect(JSON.parse(String(request.body))).toEqual({
      action: 'reverify_issues',
      revisedCommitSha: sha,
      verifications: [{ issueId: id, verifiedPass: pass, verificationEvidence: evidence }],
    });
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    snapshot = [board(firstId)];
    collection = vi.fn(async () => Response.json({
      data: { collectionVersion: Math.max(...snapshot.map((entry) => entry.recordVersion)), boards: snapshot },
    }));
    patch = vi.fn();
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return patch(input, init);
      if (input === '/api/v1/engineering-review') return collection();
      if (input === '/api/v1/annotations') return new Response(null, { status: 503 });
      throw new Error(`意外请求 ${input}`);
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('逐行绑定证据，重排后仍保留乙；确认来源版本后记录未通过', async () => {
    await mount();
    fill(row('issue-a'), firstSha, '甲实测通过');
    fill(row('issue-b'), secondSha, '乙实测未通过');
    const closed = result('issue-a', true, firstSha, '甲实测通过');
    patch.mockResolvedValueOnce(receipt(board(firstId, 2, firstSha, [issue('issue-b'), closed])));
    await click(button(row('issue-a'), '通过并关闭'));
    expectPatch(0, firstId, 1, 'issue-a', firstSha, '甲实测通过', true);
    expect(Array.from(container.querySelectorAll('[data-testid^="item-"]'), (entry) => entry.getAttribute('data-testid')))
      .toEqual(['item-issue-b', 'item-issue-a']);
    expect(row('issue-a').textContent).toContain('甲实测通过');
    expect(findButton(row('issue-a'), '通过并关闭')).toBeUndefined();
    expect(findButton(row('issue-a'), '记录未通过')).toBeUndefined();
    expect(field(row('issue-b'), '修订版本').value).toBe(secondSha);
    expect(field(row('issue-b'), '复验证据').value).toBe('乙实测未通过');
    expect(button(row('issue-b'), '记录未通过').disabled).toBe(true);
    await click(button(row('issue-b'), '确认沿用草稿'));
    const failed = result('issue-b', false, secondSha, '乙实测未通过');
    const saved = board(firstId, 3, secondSha, [failed, closed]);
    patch.mockResolvedValueOnce(receipt(saved));
    await click(button(row('issue-b'), '记录未通过'));
    expectPatch(1, firstId, 2, 'issue-b', secondSha, '乙实测未通过', false);
    snapshot = [saved];
    await click(button(container, '刷新'));
    expect(row('issue-b').textContent).toContain('上次未通过');
    expect(row('issue-b').textContent).toContain(secondSha);
    expect(row('issue-b').textContent).toContain('乙实测未通过');
    expect(findButton(row('issue-b'), '通过并关闭')).toBeDefined();
    expect(field(row('issue-b'), '复验证据').value).toBe('');
  });

  it('隔离同名看板和同 ID 问题，旧回执不回退快照或覆盖新输入', async () => {
    snapshot = [board(firstId), board(secondId)];
    await mount();
    fill(row('issue-a'), firstSha, '第一板原输入');
    const pending = deferred<Response>();
    patch.mockReturnValueOnce(pending.promise);
    await click(button(row('issue-a'), '记录未通过'));
    const second = Array.from(container.querySelectorAll('button')).find(
      (entry) => entry.textContent?.includes(secondId),
    );
    expect(second).toBeDefined();
    await click(second!);
    expect(field(row('issue-a'), '复验证据').value).toBe('');
    fill(row('issue-a'), secondSha, '第二板输入');
    const first = Array.from(container.querySelectorAll('button')).find(
      (entry) => entry.textContent?.includes(firstId),
    );
    expect(first).toBeDefined();
    await click(first!);
    expect(field(row('issue-a'), '复验证据').value).toBe('第一板原输入');
    setValue(field(row('issue-a'), '复验证据'), '第一板提交后的新编辑');
    snapshot = [
      board(firstId, 3, secondSha, [result('issue-a', false, secondSha, '较新的已记录结果'), issue('issue-b')]),
      board(secondId),
    ];
    await click(button(container, '刷新'));
    await click(second!);
    await act(async () => pending.resolve(receipt(
      board(firstId, 2, firstSha, [result('issue-a', false, firstSha, '第一板原输入'), issue('issue-b')]),
    )));
    expect(second!.getAttribute('aria-pressed')).toBe('true');
    expect(field(row('issue-a'), '复验证据').value).toBe('第二板输入');
    expect(row('issue-a').textContent).not.toContain('第一板原输入');
    await click(first!);
    expect(row('issue-a').textContent).toContain('较新的已记录结果');
    expect(field(row('issue-a'), '复验证据').value).toBe('第一板提交后的新编辑');
    expect(button(row('issue-a'), '通过并关闭').disabled).toBe(true);
    await click(button(row('issue-a'), '确认沿用草稿'));
    patch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await click(button(row('issue-a'), '记录未通过'));
    expectPatch(1, firstId, 3, 'issue-a', firstSha, '第一板提交后的新编辑', false);
  });

  it('成功回执保留提交后的新编辑，迟到的刷新也保留已记录结果', async () => {
    await mount();
    fill(row('issue-a'), firstSha, '已提交的证据');
    const pending = deferred<Response>();
    const staleList = deferred<Response>();
    patch.mockReturnValueOnce(pending.promise);
    collection.mockReturnValueOnce(staleList.promise);

    await click(button(row('issue-a'), '记录未通过'));
    setValue(field(row('issue-a'), '复验证据'), '回执前补记的证据');
    await click(button(container, '刷新'));
    await act(async () => pending.resolve(receipt(
      board(firstId, 2, firstSha, [result('issue-a', false, firstSha, '已提交的证据'), issue('issue-b')]),
    )));
    await act(async () => staleList.resolve(Response.json({
      data: { collectionVersion: 1, boards: [board(firstId)] },
    })));

    expect(row('issue-a').textContent).toContain('上次未通过');
    expect(row('issue-a').textContent).toContain('已提交的证据');
    expect(field(row('issue-a'), '复验证据').value).toBe('回执前补记的证据');
    expect(button(row('issue-a'), '记录未通过').disabled).toBe(true);
    await click(button(row('issue-a'), '确认沿用草稿'));
    expect(button(row('issue-a'), '记录未通过').disabled).toBe(false);
  });

  it('阻止重复点击，网络失败保留草稿并允许重试', async () => {
    await mount();
    fill(row('issue-a'), firstSha, '网络失败后仍可复验');
    const pending = deferred<Response>();
    patch.mockReturnValueOnce(pending.promise);
    const submit = button(row('issue-a'), '通过并关闭');
    await act(async () => {
      submit.click();
      submit.click();
    });
    expect(patch).toHaveBeenCalledTimes(1);
    expect(button(row('issue-a'), '记录未通过').disabled).toBe(true);
    await act(async () => pending.reject(new TypeError('网络连接中断')));
    expect(row('issue-a').querySelector('[role="status"]')?.textContent).toMatch(/失败|重试/);
    expect(field(row('issue-a'), '复验证据').value).toBe('网络失败后仍可复验');
    patch.mockResolvedValueOnce(receipt(board(firstId, 2, firstSha, [
      result('issue-a', true, firstSha, '网络失败后仍可复验'), issue('issue-b'),
    ])));
    await click(button(row('issue-a'), '通过并关闭'));
    expectPatch(1, firstId, 1, 'issue-a', firstSha, '网络失败后仍可复验', true);
    expect(findButton(row('issue-a'), '通过并关闭')).toBeUndefined();
  });

  it('412 后即使刷新失败也禁止旧版本重试，刷新到新版才可确认', async () => {
    await mount();
    fill(row('issue-a'), firstSha, '版本冲突前的证据');
    patch.mockResolvedValueOnce(Response.json({ message: '版本冲突' }, { status: 412 }));
    collection.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await click(button(row('issue-a'), '记录未通过'));
    expectPatch(0, firstId, 1, 'issue-a', firstSha, '版本冲突前的证据', false);
    expect(collection).toHaveBeenCalledTimes(1);
    expect(button(row('issue-a'), '记录未通过').disabled).toBe(true);
    await click(button(row('issue-a'), '记录未通过'));
    expect(patch).toHaveBeenCalledTimes(1);
    expect(field(row('issue-a'), '复验证据').value).toBe('版本冲突前的证据');
    await click(button(container, '刷新'));
    expect(button(row('issue-a'), '记录未通过').disabled).toBe(true);
    expect(findButton(row('issue-a'), '确认沿用草稿')).toBeUndefined();
    snapshot = [board(firstId, 2, secondSha)];
    await click(button(container, '刷新'));
    expect(button(row('issue-a'), '记录未通过').disabled).toBe(true);
    await click(button(row('issue-a'), '确认沿用草稿'));
    patch.mockResolvedValueOnce(receipt(board(firstId, 3, firstSha, [
      result('issue-a', false, firstSha, '版本冲突前的证据'), issue('issue-b'),
    ])));
    await click(button(row('issue-a'), '记录未通过'));
    expectPatch(1, firstId, 2, 'issue-a', firstSha, '版本冲突前的证据', false);
  });

  it('412 刷新发现他人已关闭该条，保留可读的本地未提交稿且没有重试入口', async () => {
    await mount();
    const localEvidence = '我复测仍失败。\n可复现于第二步。';
    const remoteEvidence = '他人复测通过。';
    fill(row('issue-a'), firstSha, localEvidence);
    patch.mockResolvedValueOnce(Response.json({ message: '版本冲突' }, { status: 412 }));
    snapshot = [board(firstId, 2, secondSha, [
      result('issue-a', true, secondSha, remoteEvidence), issue('issue-b'),
    ])];

    await click(button(row('issue-a'), '记录未通过'));
    expectPatch(0, firstId, 1, 'issue-a', firstSha, localEvidence, false);
    expect(collection).toHaveBeenCalledTimes(1);
    const closed = row('issue-a');
    expect(closed.textContent).toContain('已复验关闭');
    expect(closed.textContent).not.toMatch(/重试|确认沿用|待复验/);
    expect(closed.querySelectorAll('button, input, textarea')).toHaveLength(0);
    const server = closed.querySelector('[aria-label="服务端最终证据"]');
    const local = closed.querySelector('[aria-label="本地草稿（未提交）"]');
    expect(server?.querySelector('code')?.textContent).toBe(secondSha);
    expect(server?.textContent).toContain(remoteEvidence);
    expect(server?.textContent).not.toContain(localEvidence);
    expect(local?.querySelector('code')?.textContent).toBe(firstSha);
    expect(local?.textContent).toContain(localEvidence);
    expect(local?.textContent).not.toContain(remoteEvidence);
  });

  it('未通过保存成功后，手动刷新发现他人已关闭该条，清除旧提示且不恢复已提交稿', async () => {
    await mount();
    const savedEvidence = '我已提交的未通过证据。';
    fill(row('issue-a'), firstSha, savedEvidence);
    patch.mockResolvedValueOnce(receipt(board(firstId, 2, firstSha, [
      result('issue-a', false, firstSha, savedEvidence), issue('issue-b'),
    ])));
    await click(button(row('issue-a'), '记录未通过'));
    expect(row('issue-a').textContent).toContain('问题仍待复验');
    expect(field(row('issue-a'), '复验证据').value).toBe('');

    snapshot = [board(firstId, 3, secondSha, [
      result('issue-a', true, secondSha, '他人复查已通过。'), issue('issue-b'),
    ])];
    await click(button(container, '刷新'));
    const closed = row('issue-a');
    expect(closed.textContent).toContain('已复验关闭');
    expect(closed.textContent).not.toMatch(/待复验|重试/);
    expect(closed.textContent).not.toContain(savedEvidence);
    expect(closed.querySelector('[aria-label="本地草稿（未提交）"]')).toBeNull();
    expect(closed.querySelector('[aria-label="服务端最终证据"]')?.textContent)
      .toContain('他人复查已通过。');
  });

  it('等待通过回执时新编辑的 SHA 和意见在关闭后仍是独立的本地草稿', async () => {
    await mount();
    const submitted = '提交时的通过证据。';
    const edited = '等待回执时新写的意见。';
    const pending = deferred<Response>();
    fill(row('issue-a'), firstSha, submitted);
    patch.mockReturnValueOnce(pending.promise);
    await click(button(row('issue-a'), '通过并关闭'));
    fill(row('issue-a'), secondSha, edited);
    await act(async () => pending.resolve(receipt(board(firstId, 2, firstSha, [
      result('issue-a', true, firstSha, submitted), issue('issue-b'),
    ]))));

    expectPatch(0, firstId, 1, 'issue-a', firstSha, submitted, true);
    const closed = row('issue-a');
    expect(closed.textContent).toContain('已复验关闭');
    expect(closed.querySelectorAll('button, input, textarea')).toHaveLength(0);
    const server = closed.querySelector('[aria-label="服务端最终证据"]');
    const local = closed.querySelector('[aria-label="本地草稿（未提交）"]');
    expect(server?.querySelector('code')?.textContent).toBe(firstSha);
    expect(server?.textContent).toContain(submitted);
    expect(local?.querySelector('code')?.textContent).toBe(secondSha);
    expect(local?.textContent).toContain(edited);
    expect(local?.textContent).not.toContain(submitted);
  });

  it('新版关闭快照先到，迟到的成功回执只确认已发送稿而不回退最终证据', async () => {
    await mount();
    const submitted = '先被服务端接受的未通过证据。';
    const pending = deferred<Response>();
    fill(row('issue-a'), firstSha, submitted);
    patch.mockReturnValueOnce(pending.promise);
    await click(button(row('issue-a'), '记录未通过'));

    snapshot = [board(firstId, 3, secondSha, [
      result('issue-a', true, secondSha, '较新的通过证据。'), issue('issue-b'),
    ])];
    await click(button(container, '刷新'));
    expect(row('issue-a').textContent).toContain('已复验关闭');
    expect(row('issue-a').textContent).not.toContain('正在提交复验结果');
    expect(row('issue-a').querySelector('[aria-label="本地草稿（未提交）"]')).toBeNull();

    await act(async () => pending.resolve(receipt(board(firstId, 2, firstSha, [
      result('issue-a', false, firstSha, submitted), issue('issue-b'),
    ]))));
    const closed = row('issue-a');
    expect(closed.textContent).not.toMatch(/待复验|重试/);
    expect(closed.textContent).not.toContain(submitted);
    expect(closed.querySelector('[aria-label="本地草稿（未提交）"]')).toBeNull();
    expect(closed.querySelector('[aria-label="服务端最终证据"]')?.textContent)
      .toContain('较新的通过证据。');
  });
});
