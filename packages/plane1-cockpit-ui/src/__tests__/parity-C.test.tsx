import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  DiffReviewDrawerTab,
  type DiffReviewDrawerTabProps,
} from '../components/DiffReviewDrawerTab';
import type { DiffFileItem, DiffLineAnnotation } from '../types';

const files: DiffFileItem[] = ['synthetic/alpha.ts', 'synthetic/beta.ts'].map(
  (filePath) => ({
    filePath,
    status: 'modified',
    additions: 1,
    deletions: 0,
    hunks: [{
      header: '@@ -6,0 +7 @@',
      lines: [{ type: 'add', oldLineNumber: null, newLineNumber: 7, content: 'sample' }],
    }],
  }),
);

const comment = '合成批注 Alpha';
const betaComment = '合成批注 Beta';
const noticeId = 'diff-annotations-sent-notice';
const errorId = 'diff-annotations-send-error';

function editDraft(value: string) {
  fireEvent.click(screen.getByTestId('diff-annotate-btn-new-7'));
  fireEvent.change(screen.getByTestId('diff-annotation-input'), { target: { value } });
}

function saveDraft(value: string) {
  editDraft(value);
  fireEvent.click(screen.getByTestId('diff-annotation-save-btn'));
}

function selectFile(name: 'alpha' | 'beta') {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`synthetic/${name}\\.ts`) }));
}

function sendButton() {
  return screen.getByTestId('send-diff-annotations-btn');
}

function visibleDraft(id: string, content: string) {
  const row = screen.getByTestId(`diff-annotation-item-${id}`);
  expect(row).toHaveTextContent(content);
  return within(row).getByRole('button', { name: '移除批注草稿' });
}

describe('R3C 行级批注草稿', () => {
  it('保留旧 void 调用与数量反馈，同时明确未签收', async () => {
    const send = vi.fn<(annotations: DiffLineAnnotation[]) => void>();
    render(<DiffReviewDrawerTab files={files} onSendDiffAnnotations={send} />);
    saveDraft(comment);

    fireEvent.click(sendButton());

    const feedback = await screen.findByTestId(noticeId);
    expect(feedback).toHaveTextContent('1 条行级批注');
    expect(feedback).toHaveTextContent('尚未确认 Worker 签收');
    expect(feedback).not.toHaveClass('p1-badge-ok');
    expect(send).toHaveBeenCalledTimes(1);
    const [annotation] = send.mock.calls[0]![0];
    expect(annotation).toMatchObject({
      filePath: 'synthetic/alpha.ts',
      lineNumber: 7,
      side: 'new',
      comment,
      sentToWorker: true,
    });
    expect(visibleDraft(annotation!.id, comment)).toBeEnabled();
    expect(sendButton()).toHaveTextContent('重试');
  });

  it('HTTP 503 被旧适配器吞掉后仍保留可重试的原草稿', async () => {
    const post = vi.fn(async () => Response.json({ ok: false }, { status: 503 }));
    const send = vi.fn(async (_annotations: DiffLineAnnotation[]) => {
      const response = await post();
      await response.json();
    });
    render(<DiffReviewDrawerTab files={files} onSendDiffAnnotations={send} />);
    saveDraft(comment);

    fireEvent.click(sendButton());
    const feedback = await screen.findByTestId(noticeId);
    expect(feedback).toHaveTextContent('尚未确认 Worker 签收');
    expect(feedback).toHaveTextContent('以免重复提交');
    expect(post).toHaveBeenCalledTimes(1);
    const firstPayload = send.mock.calls[0]![0];
    expect(visibleDraft(firstPayload[0]!.id, comment)).toBeEnabled();

    await act(async () => {
      fireEvent.click(sendButton());
    });

    expect(post).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0]).toEqual(firstPayload);
    expect(visibleDraft(firstPayload[0]!.id, comment)).toBeEnabled();
    expect(screen.getByTestId(noticeId)).toHaveTextContent('尚未确认 Worker 签收');
  });

  it('只有提示词和已投影批注时仍保留本地草稿', async () => {
    const send = vi.fn(async (_annotations: DiffLineAnnotation[]) => ({
      ok: true,
      workerFixPrompt: '合成返修提示词',
    }));
    // Model an untyped host fulfilling the legacy void contract with extra data.
    const legacySend = send as unknown as DiffReviewDrawerTabProps['onSendDiffAnnotations'];
    const view = render(<DiffReviewDrawerTab files={files} onSendDiffAnnotations={legacySend} />);
    saveDraft(comment);

    fireEvent.click(sendButton());
    const feedback = await screen.findByTestId(noticeId);
    const localDraft = send.mock.calls[0]![0][0]!;
    view.rerender(
      <DiffReviewDrawerTab
        files={files}
        onSendDiffAnnotations={legacySend}
        existingAnnotations={[{ ...localDraft, id: 'synthetic-projection' }]}
      />,
    );

    expect(feedback).toHaveTextContent('尚未确认 Worker 签收');
    expect(screen.getByTestId('diff-annotation-item-synthetic-projection')).toBeVisible();
    expect(visibleDraft(localDraft.id, comment)).toBeEnabled();
    expect(sendButton()).toHaveTextContent('重试');
  });

  it.each(['同步抛错', '异步拒绝'] as const)('%s时给出反馈并允许重试', async (mode) => {
    const send = vi.fn((_annotations: DiffLineAnnotation[]): Promise<void> => {
      const error = new Error('synthetic send failure');
      if (mode === '同步抛错') throw error;
      return Promise.reject(error);
    });
    render(<DiffReviewDrawerTab files={files} onSendDiffAnnotations={send} />);
    saveDraft(comment);

    const button = sendButton();
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });

    expect(await screen.findByTestId(errorId)).toHaveTextContent('草稿已保留');
    expect(send).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId(noticeId)).not.toBeInTheDocument();
    const firstPayload = send.mock.calls[0]![0];
    expect(visibleDraft(firstPayload[0]!.id, comment)).toBeEnabled();
    send.mockResolvedValueOnce(undefined);

    fireEvent.click(sendButton());

    expect(await screen.findByTestId(noticeId)).toHaveTextContent('尚未确认 Worker 签收');
    expect(send.mock.calls[1]![0]).toEqual(firstPayload);
  });

  it('同批双击和切文件期间最多只派发一个未完成调用', async () => {
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => { complete = resolve; });
    const send = vi.fn((_annotations: DiffLineAnnotation[]) => pending);
    render(<DiffReviewDrawerTab files={files} onSendDiffAnnotations={send} />);
    saveDraft(comment);

    const button = sendButton();
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    expect(screen.getByText(new RegExp(comment))).toBeVisible();
    expect(screen.queryByTestId(noticeId)).not.toBeInTheDocument();

    selectFile('beta');
    saveDraft(betaComment);
    expect(sendButton()).toBeDisabled();
    fireEvent.click(sendButton());
    expect(send).toHaveBeenCalledTimes(1);

    await act(async () => { complete(); });

    expect(screen.queryByTestId(noticeId)).not.toBeInTheDocument();
    expect(screen.getByText(new RegExp(betaComment))).toBeVisible();
    expect(sendButton()).toBeEnabled();
    selectFile('alpha');
    expect(screen.getByTestId(noticeId)).toHaveTextContent('尚未确认 Worker 签收');
    expect(screen.getByText(new RegExp(comment))).toBeVisible();
  });

  it('Diff 刷新移除原行时保留草稿，并在原行恢复后允许重试', async () => {
    const send = vi.fn<(annotations: DiffLineAnnotation[]) => void>();
    const view = render(<DiffReviewDrawerTab files={files} onSendDiffAnnotations={send} />);
    saveDraft(comment);
    fireEvent.click(sendButton());
    await screen.findByTestId(noticeId);
    const [draft] = send.mock.calls[0]![0];

    const refreshedFiles = files.map((file) => (
      file.filePath === draft!.filePath ? { ...file, hunks: [] } : file
    ));
    view.rerender(<DiffReviewDrawerTab files={refreshedFiles} onSendDiffAnnotations={send} />);

    expect(screen.getByText('原行已不在当前 Diff，草稿仍保留。')).toBeVisible();
    expect(visibleDraft(draft!.id, comment)).toBeEnabled();
    expect(screen.queryByTestId('send-diff-annotations-btn')).not.toBeInTheDocument();
    expect(send).toHaveBeenCalledTimes(1);

    view.rerender(<DiffReviewDrawerTab files={files} onSendDiffAnnotations={send} />);
    expect(sendButton()).toHaveTextContent('重试');
    expect(visibleDraft(draft!.id, comment)).toBeEnabled();
  });

  it('移除尝试过的草稿后，新草稿显示为首次发送', async () => {
    const send = vi.fn<(annotations: DiffLineAnnotation[]) => void>();
    render(<DiffReviewDrawerTab files={files} onSendDiffAnnotations={send} />);
    saveDraft(comment);
    fireEvent.click(sendButton());
    await screen.findByTestId(noticeId);
    const [draft] = send.mock.calls[0]![0];

    fireEvent.click(visibleDraft(draft!.id, comment));
    expect(screen.queryByTestId(noticeId)).not.toBeInTheDocument();
    saveDraft('同一文件的新草稿');
    expect(sendButton()).toHaveTextContent('发送当前文件批注');
    expect(sendButton()).not.toHaveTextContent('重试');
  });

  it('同一行号的两份文件独立保留编辑内容并只提交当前文件', async () => {
    const send = vi.fn<(annotations: DiffLineAnnotation[]) => void>();
    render(<DiffReviewDrawerTab files={files} onSendDiffAnnotations={send} />);
    editDraft(comment);

    selectFile('beta');
    saveDraft(betaComment);
    expect(screen.queryByText(new RegExp(comment))).not.toBeInTheDocument();
    selectFile('alpha');
    expect(screen.getByTestId('diff-annotation-input')).toHaveValue(comment);
    fireEvent.click(screen.getByTestId('diff-annotation-save-btn'));

    await act(async () => { fireEvent.click(sendButton()); });

    expect(send.mock.calls[0]![0]).toEqual([
      expect.objectContaining({ filePath: 'synthetic/alpha.ts', comment, lineNumber: 7 }),
    ]);
    selectFile('beta');
    expect(screen.queryByTestId(noticeId)).not.toBeInTheDocument();
    expect(screen.getByText(new RegExp(betaComment))).toBeVisible();

    await act(async () => { fireEvent.click(sendButton()); });

    expect(send.mock.calls[1]![0]).toEqual([
      expect.objectContaining({ filePath: 'synthetic/beta.ts', comment: betaComment, lineNumber: 7 }),
    ]);
  });
});

function sampleDiff(content: string, neighborContent?: string): DiffFileItem[] {
  const file: DiffFileItem = {
    filePath: 'sample.ts',
    status: 'modified',
    additions: neighborContent === undefined ? 1 : 2,
    deletions: 0,
    hunks: [{
      header: '@@ -0,0 +1 @@',
      lines: [{ type: 'add', oldLineNumber: null, newLineNumber: 1, content }],
    }],
  };
  if (neighborContent !== undefined) {
    file.hunks.push({
      header: '@@ -9,0 +10 @@',
      lines: [{ type: 'add', oldLineNumber: null, newLineNumber: 10, content: neighborContent }],
    });
  }
  return [file];
}

function editSampleDraft(value: string) {
  fireEvent.click(screen.getByTestId('diff-annotate-btn-new-1'));
  fireEvent.change(screen.getByTestId('diff-annotation-input'), { target: { value } });
}

function saveSampleDraft(value: string) {
  editSampleDraft(value);
  fireEvent.click(screen.getByTestId('diff-annotation-save-btn'));
}

const firstVersionComment = '针对 x=1 的合成批注';
const nextVersionComment = '针对 x=2 的合成批注';
const priorVersionsId = 'diff-prior-version-review';

describe('R3C v2 可观测 Diff 内容版本', () => {
  it('v2 独验反例：同路径同侧同行更新后禁止回发原批注', async () => {
    const send = vi.fn<(annotations: DiffLineAnnotation[]) => void>();
    const view = render(
      <DiffReviewDrawerTab files={sampleDiff('const x=1')} onSendDiffAnnotations={send} />,
    );
    saveSampleDraft(firstVersionComment);
    expect(sendButton()).toBeEnabled();

    view.rerender(
      <DiffReviewDrawerTab files={sampleDiff('const x=2')} onSendDiffAnnotations={send} />,
    );
    const staleSendButton = screen.queryByTestId('send-diff-annotations-btn');
    if (staleSendButton) {
      await act(async () => { fireEvent.click(staleSendButton); });
    }

    expect(send).toHaveBeenCalledTimes(0);
    expect(staleSendButton).not.toBeInTheDocument();
    expect(within(screen.getByTestId(priorVersionsId)).getByText(firstVersionComment)).toBeVisible();

    view.rerender(
      <DiffReviewDrawerTab files={sampleDiff('const x=1')} onSendDiffAnnotations={send} />,
    );
    expect(screen.queryByTestId(priorVersionsId)).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(sendButton()); });
    expect(send).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({
        filePath: 'sample.ts', side: 'new', lineNumber: 1, comment: firstVersionComment,
      }),
    ]);
  });

  it('未暂存输入在不同内容版本隔离，并在原版本恢复时原样找回', async () => {
    const send = vi.fn<(annotations: DiffLineAnnotation[]) => void>();
    const view = render(
      <DiffReviewDrawerTab files={sampleDiff('const x=1')} onSendDiffAnnotations={send} />,
    );
    editSampleDraft(firstVersionComment);

    view.rerender(
      <DiffReviewDrawerTab files={sampleDiff('const x=2')} onSendDiffAnnotations={send} />,
    );
    expect(screen.queryByTestId('diff-annotation-input')).not.toBeInTheDocument();
    expect(within(screen.getByTestId(priorVersionsId)).getByText(firstVersionComment)).toBeVisible();
    editSampleDraft(nextVersionComment);
    const newerEditor = screen.getByTestId('diff-annotation-input');

    view.rerender(
      <DiffReviewDrawerTab files={sampleDiff('const x=1')} onSendDiffAnnotations={send} />,
    );
    const restoredEditor = screen.getByTestId('diff-annotation-input');
    expect(restoredEditor).toHaveValue(firstVersionComment);
    expect(restoredEditor).not.toBe(newerEditor);
    expect(within(screen.getByTestId(priorVersionsId)).getByText(nextVersionComment)).toBeVisible();
    fireEvent.click(screen.getByTestId('diff-annotation-save-btn'));
    await act(async () => { fireEvent.click(sendButton()); });
    expect(send).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ comment: firstVersionComment }),
    ]);

    view.rerender(
      <DiffReviewDrawerTab files={sampleDiff('const x=2')} onSendDiffAnnotations={send} />,
    );
    expect(screen.getByTestId('diff-annotation-input')).toHaveValue(nextVersionComment);
    expect(screen.queryByTestId('send-diff-annotations-btn')).not.toBeInTheDocument();
  });

  it.each(['履约', '拒绝'] as const)('延迟%s只更新发起版本，新版本草稿可独立发送', async (result) => {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    const send = vi.fn<(annotations: DiffLineAnnotation[]) => void | Promise<void>>()
      .mockReturnValueOnce(pending);
    const view = render(
      <DiffReviewDrawerTab files={sampleDiff('const x=1')} onSendDiffAnnotations={send} />,
    );
    saveSampleDraft(firstVersionComment);
    fireEvent.click(sendButton());
    const firstPayload = send.mock.calls[0]![0];

    view.rerender(
      <DiffReviewDrawerTab files={sampleDiff('const x=2')} onSendDiffAnnotations={send} />,
    );
    saveSampleDraft(nextVersionComment);
    expect(sendButton()).toBeDisabled();
    const historicalWhilePending = screen.queryByTestId(priorVersionsId);
    const removalWasDisabled = historicalWhilePending
      ? within(historicalWhilePending).getByRole('button', { name: '移除批注草稿' })
        .hasAttribute('disabled')
      : false;
    fireEvent.click(sendButton());
    expect(send).toHaveBeenCalledTimes(1);

    await act(async () => {
      if (result === '履约') resolve();
      else reject(new Error('synthetic delayed rejection'));
    });

    expect(screen.queryByTestId(noticeId)).not.toBeInTheDocument();
    expect(screen.queryByTestId(errorId)).not.toBeInTheDocument();
    const historical = within(screen.getByTestId(priorVersionsId));
    expect(historical.getByText(firstVersionComment)).toBeVisible();
    expect(removalWasDisabled).toBe(true);
    expect(sendButton()).toBeEnabled();
    expect(sendButton()).toHaveTextContent('发送当前文件批注');
    await act(async () => { fireEvent.click(sendButton()); });
    expect(send.mock.calls[1]![0]).toEqual([
      expect.objectContaining({ comment: nextVersionComment }),
    ]);

    view.rerender(
      <DiffReviewDrawerTab files={sampleDiff('const x=1')} onSendDiffAnnotations={send} />,
    );
    const resultId = result === '履约' ? noticeId : errorId;
    expect(screen.getByTestId(resultId)).toHaveTextContent('1 条行级批注');
    expect(sendButton()).toHaveTextContent('重试');
    await act(async () => { fireEvent.click(sendButton()); });
    expect(send.mock.calls[2]![0]).toEqual(firstPayload);
  });

  it('同文件其他 hunk 变更也暂停旧草稿，等价对象与其他文件变更不影响原版本', async () => {
    const send = vi.fn<(annotations: DiffLineAnnotation[]) => void>();
    const view = render(
      <DiffReviewDrawerTab
        files={[...sampleDiff('const x=1', 'const other=1'), files[0]!]}
        onSendDiffAnnotations={send}
      />,
    );
    saveSampleDraft(firstVersionComment);

    const [recreated] = sampleDiff('const x=1', 'const other=1');
    recreated!.hunks[0]!.lines[0] = {
      kind: 'add', oldLineNumber: null, newLineNumber: 1, content: 'const x=1',
    };
    view.rerender(
      <DiffReviewDrawerTab
        files={[recreated!, { ...files[0]!, additions: 2 }]}
        onSendDiffAnnotations={send}
      />,
    );
    expect(sendButton()).toBeEnabled();
    expect(screen.queryByTestId(priorVersionsId)).not.toBeInTheDocument();

    view.rerender(
      <DiffReviewDrawerTab
        files={[...sampleDiff('const x=1', 'const other=2'), files[0]!]}
        onSendDiffAnnotations={send}
      />,
    );
    expect(screen.queryByTestId('send-diff-annotations-btn')).not.toBeInTheDocument();
    expect(within(screen.getByTestId(priorVersionsId)).getByText(firstVersionComment)).toBeVisible();
    expect(send).not.toHaveBeenCalled();
  });
});

function adjacentReviewLines(firstContent = 'const x=1'): DiffFileItem[] {
  return [{
    filePath: 'sample.ts',
    status: 'modified',
    additions: 2,
    deletions: 0,
    hunks: [{
      header: '@@ -0,0 +1,2 @@',
      lines: [
        { type: 'add', oldLineNumber: null, newLineNumber: 1, content: firstContent },
        { type: 'add', oldLineNumber: null, newLineNumber: 2, content: 'const y=2' },
      ],
    }],
  }];
}

it('v3 独验反例：同文件同版本切到第 2 行再返回时保留第 1 行输入', () => {
  const send = vi.fn<(annotations: DiffLineAnnotation[]) => void>();
  render(<DiffReviewDrawerTab files={adjacentReviewLines()} onSendDiffAnnotations={send} />);

  fireEvent.click(screen.getByTestId('diff-annotate-btn-new-1'));
  fireEvent.change(screen.getByTestId('diff-annotation-input'), {
    target: { value: 'unfinished-review' },
  });
  expect(screen.getByTestId('diff-annotation-input')).toHaveValue('unfinished-review');

  fireEvent.click(screen.getByTestId('diff-annotate-btn-new-2'));
  expect(screen.getByTestId('diff-annotation-input')).toHaveValue('');
  fireEvent.click(screen.getByTestId('diff-annotate-btn-new-1'));

  expect(screen.getByTestId('diff-annotation-input')).toHaveValue('unfinished-review');
  expect(screen.queryByTestId('send-diff-annotations-btn')).not.toBeInTheDocument();
  expect(send).not.toHaveBeenCalled();
});


function openReviewLine(side: 'old' | 'new', lineNumber: number) {
  fireEvent.click(screen.getByTestId(`diff-annotate-btn-${side}-${lineNumber}`));
  return screen.getByTestId('diff-annotation-input');
}

function writeReviewLine(side: 'old' | 'new', lineNumber: number, value: string) {
  fireEvent.change(openReviewLine(side, lineNumber), { target: { value } });
}

describe('R3C v3 同版本多行未暂存批注', () => {
  it('重复打开本行保留输入，新旧侧同一行号分别保留内容', () => {
    const [file] = adjacentReviewLines();
    file!.deletions = 1;
    file!.hunks[0]!.header = '@@ -1 +1,2 @@';
    file!.hunks[0]!.lines.unshift({
      type: 'del', oldLineNumber: 1, newLineNumber: null, content: 'const x=0',
    });
    render(<DiffReviewDrawerTab files={[file!]} onSendDiffAnnotations={vi.fn()} />);

    writeReviewLine('new', 1, '新侧第 1 行');
    expect(openReviewLine('new', 1)).toHaveValue('新侧第 1 行');
    writeReviewLine('old', 1, '旧侧第 1 行');
    expect(openReviewLine('old', 1)).toHaveValue('旧侧第 1 行');
    expect(openReviewLine('new', 1)).toHaveValue('新侧第 1 行');
    expect(openReviewLine('old', 1)).toHaveValue('旧侧第 1 行');
  });

  it('按 Enter 只暂存当前行，回发不夹带另一行未暂存输入', async () => {
    const send = vi.fn<(annotations: DiffLineAnnotation[]) => void>();
    render(<DiffReviewDrawerTab files={adjacentReviewLines()} onSendDiffAnnotations={send} />);
    writeReviewLine('new', 1, '留在第 1 行的未暂存输入');
    writeReviewLine('new', 2, '  仅发送第 2 行  ');
    expect(screen.queryByTestId('send-diff-annotations-btn')).not.toBeInTheDocument();

    fireEvent.keyDown(screen.getByTestId('diff-annotation-input'), { key: 'Enter' });
    expect(screen.queryByTestId('diff-annotation-input')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(sendButton()); });

    expect(send).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({
        filePath: 'sample.ts', side: 'new', lineNumber: 2, comment: '仅发送第 2 行', sentToWorker: true,
      }),
    ]);
    expect(openReviewLine('new', 2)).toHaveValue('');
    expect(openReviewLine('new', 1)).toHaveValue('留在第 1 行的未暂存输入');
  });

  it('取消仅清理当前行，另一行仍可继续编辑、暂存和发送', async () => {
    const send = vi.fn<(annotations: DiffLineAnnotation[]) => void>();
    render(<DiffReviewDrawerTab files={adjacentReviewLines()} onSendDiffAnnotations={send} />);
    writeReviewLine('new', 1, '保留第 1 行');
    writeReviewLine('new', 2, '取消第 2 行');

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByTestId('diff-annotation-input')).not.toBeInTheDocument();
    expect(screen.queryByTestId('send-diff-annotations-btn')).not.toBeInTheDocument();
    expect(openReviewLine('new', 2)).toHaveValue('');
    expect(openReviewLine('new', 1)).toHaveValue('保留第 1 行');
    fireEvent.click(screen.getByTestId('diff-annotation-save-btn'));
    await act(async () => { fireEvent.click(sendButton()); });

    expect(send).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ filePath: 'sample.ts', lineNumber: 1, comment: '保留第 1 行' }),
    ]);
  });

  it('文件 Diff 变化时可查看所有旧行输入，返回原版本后分别恢复', () => {
    const send = vi.fn<(annotations: DiffLineAnnotation[]) => void>();
    const view = render(
      <DiffReviewDrawerTab files={adjacentReviewLines()} onSendDiffAnnotations={send} />,
    );
    writeReviewLine('new', 1, '原版本第 1 行未暂存');
    writeReviewLine('new', 2, '原版本第 2 行未暂存');

    view.rerender(
      <DiffReviewDrawerTab files={adjacentReviewLines('const x=9')} onSendDiffAnnotations={send} />,
    );
    expect(screen.queryByTestId('diff-annotation-input')).not.toBeInTheDocument();
    const history = within(screen.getByTestId(priorVersionsId));
    expect(history.getByText('原版本第 1 行未暂存')).toBeVisible();
    expect(history.getByText('原版本第 2 行未暂存')).toBeVisible();
    writeReviewLine('new', 1, '新版第 1 行未暂存');

    view.rerender(
      <DiffReviewDrawerTab files={adjacentReviewLines()} onSendDiffAnnotations={send} />,
    );
    expect(screen.getByTestId('diff-annotation-input')).toHaveValue('原版本第 2 行未暂存');
    expect(openReviewLine('new', 1)).toHaveValue('原版本第 1 行未暂存');
    expect(within(screen.getByTestId(priorVersionsId)).getByText('新版第 1 行未暂存')).toBeVisible();
    expect(screen.queryByTestId('send-diff-annotations-btn')).not.toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
  });
});
