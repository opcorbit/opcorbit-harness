'use client';

import { useRef, useState } from 'react';
import { FileDiff, MessageSquarePlus, Send, Trash2 } from 'lucide-react';
import type { DiffFileItem, DiffLine, DiffLineAnnotation } from '../types';

export interface DiffReviewDrawerTabProps {
  files: readonly DiffFileItem[];
  existingAnnotations?: readonly DiffLineAnnotation[];
  onSendDiffAnnotations: (
    annotations: DiffLineAnnotation[],
  ) => void | Promise<void>;
}

interface ActiveLineTarget {
  filePath: string;
  side: 'old' | 'new';
  lineNumber: number;
}

type LineAnchor = `${ActiveLineTarget['side']}:${number}`;

interface LineEditor {
  target: ActiveLineTarget;
  comment: string;
}

interface SendAttempt {
  state: 'sending' | 'unconfirmed' | 'failed';
  count: number;
  draftIds: ReadonlySet<string>;
}

interface DiffRevision {
  key: string;
  filePath: string;
}

interface FileReview {
  revision: DiffRevision;
  activeAnchor: LineAnchor | null;
  editors: ReadonlyMap<LineAnchor, LineEditor>;
  drafts: readonly DiffLineAnnotation[];
  attempt?: SendAttempt;
}

function normalizeDiffLineType(line: DiffLine): 'context' | 'add' | 'del' {
  if (line.type) return line.type;
  return line.kind === 'delete' ? 'del' : line.kind;
}

function resolveLineTarget(
  filePath: string,
  line: DiffLine,
): ActiveLineTarget | null {
  const lineType = normalizeDiffLineType(line);
  if (lineType === 'del' && line.oldLineNumber !== null) {
    return { filePath, side: 'old', lineNumber: line.oldLineNumber };
  }
  if (line.newLineNumber !== null) {
    return { filePath, side: 'new', lineNumber: line.newLineNumber };
  }
  if (line.oldLineNumber !== null) {
    return { filePath, side: 'old', lineNumber: line.oldLineNumber };
  }
  return null;
}

function lineAnchor({ side, lineNumber }: ActiveLineTarget): LineAnchor {
  return `${side}:${lineNumber}`;
}

function observeFileDiff(file: DiffFileItem) {
  const anchors = new Set<LineAnchor>();
  const hunks = file.hunks.map((hunk) => [
    hunk.header,
    hunk.lines.map((line) => {
      const target = resolveLineTarget(file.filePath, line);
      if (target) anchors.add(lineAnchor(target));
      return [normalizeDiffLineType(line), line.oldLineNumber, line.newLineNumber, line.content];
    }),
  ]);

  // Compare the visible diff by value. Equivalent type/kind encodings share a key.
  const revision: DiffRevision = {
    key: JSON.stringify([file.filePath, file.status, file.additions, file.deletions, hunks]),
    filePath: file.filePath,
  };
  return { revision, anchors };
}

export function DiffReviewDrawerTab({
  files,
  existingAnnotations = [],
  onSendDiffAnnotations,
}: DiffReviewDrawerTabProps) {
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(
    () => files[0]?.filePath ?? null,
  );
  const [reviews, setReviews] = useState(() => new Map<string, FileReview>());
  const sendInFlight = useRef(false);
  const nextDraftId = useRef(1);

  const effectiveFile =
    files.find((f) => f.filePath === selectedFilePath) ?? files[0] ?? null;
  const observed = effectiveFile ? observeFileDiff(effectiveFile) : null;
  const revision = observed?.revision;
  const review = revision ? reviews.get(revision.key) : undefined;
  const editor = review?.activeAnchor ? review.editors.get(review.activeAnchor) : undefined;
  const sendableDrafts = review?.drafts.filter((draft) => observed?.anchors.has(lineAnchor(draft))) ?? [];
  const priorReviews = revision
    ? Array.from(reviews.values())
        .filter((item) =>
          item.revision.key !== revision.key && item.revision.filePath === revision.filePath,
        )
        .map((item) => ({
          revision: item.revision,
          drafts: item.drafts,
          unfinishedEditors: Array.from(item.editors.values()).filter((entry) => entry.comment.length > 0),
        }))
        .filter((item) => item.drafts.length > 0 || item.unfinishedEditors.length > 0)
    : [];
  const hasMissingAnchor = priorReviews.some((item) =>
    item.drafts.some((draft) => !observed?.anchors.has(lineAnchor(draft))),
  );
  const lastAttempt = review?.attempt;
  const isRetry = sendableDrafts.some((draft) => lastAttempt?.draftIds.has(draft.id));
  const attempt = isRetry ? lastAttempt : undefined;
  const sending = Array.from(reviews.values()).some((item) => item.attempt?.state === 'sending');
  const sendAction = isRetry ? '重试当前文件批注' : '发送当前文件批注回 Worker 返修';
  const sendLabel = lastAttempt?.state === 'sending'
    ? '回发中…'
    : sending
      ? '已有回发正在处理…'
      : `${sendAction} (${sendableDrafts.length})`;

  const allAnnotationsForLine = (target: ActiveLineTarget) => {
    const matchesTarget = (annotation: DiffLineAnnotation) =>
      annotation.filePath === target.filePath &&
      annotation.side === target.side &&
      annotation.lineNumber === target.lineNumber;
    return {
      existing: existingAnnotations.filter(matchesTarget),
      drafts: sendableDrafts.filter(matchesTarget),
    };
  };

  const updateReview = (targetRevision: DiffRevision, update: (current: FileReview) => FileReview) => {
    setReviews((previous) => {
      const current = previous.get(targetRevision.key);
      const updated = update(current ?? {
        revision: targetRevision,
        activeAnchor: null,
        editors: new Map(),
        drafts: [],
      });
      if (updated === current) return previous;

      const next = new Map(previous);
      if (updated.editors.size > 0 || updated.drafts.length > 0 || updated.attempt?.state === 'sending') {
        next.set(targetRevision.key, updated);
      } else {
        next.delete(targetRevision.key);
      }
      return next;
    });
  };

  const openEditor = (target: ActiveLineTarget) => {
    if (!revision) return;
    const anchor = lineAnchor(target);
    updateReview(revision, (current) => {
      if (current.activeAnchor === anchor) return current;
      const editors = current.editors.has(anchor)
        ? current.editors
        : new Map(current.editors).set(anchor, { target, comment: '' });
      return { ...current, activeAnchor: anchor, editors };
    });
  };

  const updateEditorComment = (target: ActiveLineTarget, comment: string) => {
    if (!revision) return;
    const anchor = lineAnchor(target);
    updateReview(revision, (current) => {
      const entry = current.editors.get(anchor);
      if (current.activeAnchor !== anchor || !entry || entry.comment === comment) return current;
      return { ...current, editors: new Map(current.editors).set(anchor, { ...entry, comment }) };
    });
  };

  const finishEditing = (action: 'save' | 'cancel') => {
    if (!revision || !editor) return;
    const comment = editor.comment.trim();
    if (action === 'save' && !comment) return;
    const anchor = lineAnchor(editor.target);
    const annotation: DiffLineAnnotation | undefined = action === 'save'
      ? {
          id: `diff-ann-${nextDraftId.current++}`,
          ...editor.target,
          comment,
          createdAt: new Date().toISOString(),
          sentToWorker: false,
        }
      : undefined;

    updateReview(revision, (current) => {
      if (current.activeAnchor !== anchor || current.editors.get(anchor) !== editor) return current;
      const editors = new Map(current.editors);
      editors.delete(anchor);
      return {
        ...current,
        activeAnchor: null,
        editors,
        drafts: annotation ? [...current.drafts, annotation] : current.drafts,
      };
    });
  };

  const handleRemoveDraft = (targetRevision: DiffRevision, id: string) => {
    updateReview(targetRevision, (current) => current.attempt?.state === 'sending'
      ? current
      : { ...current, drafts: current.drafts.filter((draft) => draft.id !== id) });
  };

  const handleSendFileToWorker = async () => {
    if (!revision || sendableDrafts.length === 0 || sendInFlight.current) return;
    sendInFlight.current = true;
    // The outbound flag is part of the legacy request shape. Local drafts
    // stay unconfirmed even after the callback settles.
    const payload = sendableDrafts.map((draft) => ({ ...draft, sentToWorker: true }));
    const count = payload.length;
    const draftIds = new Set(payload.map((draft) => draft.id));
    const recordAttempt = (state: SendAttempt['state']) => {
      updateReview(revision, (current) => ({ ...current, attempt: { state, count, draftIds } }));
    };

    recordAttempt('sending');
    // Normalize synchronous throws without releasing the lock in the click stack.
    const send = async () => onSendDiffAnnotations(payload);
    try {
      await send();
      recordAttempt('unconfirmed');
    } catch {
      recordAttempt('failed');
    } finally {
      sendInFlight.current = false;
    }
  };

  const renderAnnotation = (annotation: DiffLineAnnotation, draftRevision?: DiffRevision) => (
    <div
      key={`${draftRevision ? 'draft' : 'existing'}-${annotation.id}`}
      className="p1-between"
      data-testid={`diff-annotation-item-${annotation.id}`}
      style={{
        marginTop: 4,
        padding: '4px 6px',
        borderRadius: 4,
        border: '1px solid var(--p1-border-strong)',
        background: 'var(--p1-bg)',
        color: 'var(--p1-fg)',
        fontFamily: 'inherit',
      }}
    >
      <span>
        <strong>L{annotation.lineNumber}：</strong>
        {annotation.comment}
        {draftRevision && <small className="p1-muted"> · 草稿</small>}
      </span>
      {draftRevision && (
        <button
          type="button"
          className="p1-btn p1-btn-ghost"
          style={{ padding: 2 }}
          aria-label="移除批注草稿"
          disabled={reviews.get(draftRevision.key)?.attempt?.state === 'sending'}
          onClick={() => handleRemoveDraft(draftRevision, annotation.id)}
        >
          <Trash2 size={11} aria-hidden="true" />
        </button>
      )}
    </div>
  );

  if (!effectiveFile || !revision) {
    return (
      <div className="p1-muted" data-testid="diff-drawer-empty">
        当前 Worktree 暂无行级 Diff 变更。
      </div>
    );
  }

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
      data-testid="diff-review-drawer-tab"
    >
      {/* File Switcher */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div className="p1-between">
          <span className="p1-row" style={{ fontWeight: 600, fontSize: 12 }}>
            <FileDiff size={13} aria-hidden="true" />
            <span>变更文件 ({files.length})</span>
          </span>
          {sendableDrafts.length > 0 && (
            <button
              type="button"
              className="p1-btn p1-btn-primary"
              disabled={sending}
              onClick={() => {
                void handleSendFileToWorker();
              }}
              data-testid="send-diff-annotations-btn"
            >
              <Send size={12} aria-hidden="true" />
              <span>{sendLabel}</span>
            </button>
          )}
        </div>

        <div className="p1-row" style={{ flexWrap: 'wrap' }}>
          {files.map((file) => {
            const isSelected = effectiveFile?.filePath === file.filePath;
            return (
              <button
                key={file.filePath}
                type="button"
                className={isSelected ? 'p1-btn p1-btn-primary' : 'p1-btn'}
                style={{ fontSize: 11.5 }}
                onClick={() => setSelectedFilePath(file.filePath)}
              >
                <span className="p1-mono">{file.filePath}</span>
                <span>
                  +{file.additions}/-{file.deletions}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {attempt && attempt.state !== 'sending' && (
        <div
          className="p1-badge p1-badge-warn"
          role={attempt.state === 'failed' ? 'alert' : 'status'}
          data-testid={attempt.state === 'failed'
            ? 'diff-annotations-send-error'
            : 'diff-annotations-sent-notice'}
        >
          {attempt.state === 'failed'
            ? `尝试提交 ${attempt.count} 条行级批注时出错。`
            : `已尝试提交 ${attempt.count} 条行级批注，尚未确认 Worker 签收。`}
          草稿已保留，重试前请核对，以免重复提交。
        </div>
      )}

      {priorReviews.length > 0 && (
        <div data-testid="diff-prior-version-review">
          {hasMissingAnchor && <p className="p1-muted">原行已不在当前 Diff，草稿仍保留。</p>}
          <p className="p1-muted">以下内容属于旧版 Diff。恢复对应版本后可继续编辑或发送。</p>
          {priorReviews.map((item) => (
            <div key={item.revision.key}>
              {item.drafts.map((annotation) => renderAnnotation(annotation, item.revision))}
              {item.unfinishedEditors.map((entry) => (
                <div key={lineAnchor(entry.target)}>
                  <strong>{entry.target.side === 'old' ? '旧侧' : '新侧'} L{entry.target.lineNumber}：</strong>
                  <span style={{ whiteSpace: 'pre-wrap' }}>{entry.comment}</span>
                  <small className="p1-muted"> · 未暂存</small>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}

      {/* Active File Diff Hunks */}
      {effectiveFile && (
        <div
          style={{
            border: '1px solid var(--p1-border)',
            borderRadius: 6,
            overflow: 'hidden',
            background: 'var(--p1-panel)',
          }}
        >
          <div
            className="p1-between"
            style={{
              padding: '6px 8px',
              borderBottom: '1px solid var(--p1-border)',
              background: 'var(--p1-muted-bg)',
              fontSize: 11.5,
            }}
          >
            <span className="p1-mono" style={{ fontWeight: 600 }}>
              {effectiveFile.filePath}
            </span>
            <span className="p1-mono p1-muted">
              +{effectiveFile.additions} / -{effectiveFile.deletions}
            </span>
          </div>

          {effectiveFile.hunks.map((hunk, hunkIdx) => (
            <div key={`${effectiveFile.filePath}-hunk-${hunkIdx}`}>
              <div
                className="p1-mono p1-muted"
                style={{
                  padding: '3px 8px',
                  background: 'var(--p1-surface)',
                  borderBottom: '1px solid var(--p1-border)',
                  fontSize: 11,
                }}
              >
                {hunk.header}
              </div>

              <table className="p1-diff-table">
                <tbody>
                  {hunk.lines.map((line, lineIdx) => {
                    const lineType = normalizeDiffLineType(line);
                    const target = resolveLineTarget(
                      effectiveFile.filePath,
                      line,
                    );
                    const isCommenting =
                      target !== null && review?.activeAnchor === lineAnchor(target);
                    const lineAnns = target
                      ? allAnnotationsForLine(target)
                      : { existing: [], drafts: [] };

                    return (
                      <tr
                        key={`${hunkIdx}-${lineIdx}`}
                        className="p1-diff-row"
                        data-line-type={lineType}
                      >
                        <td className="p1-diff-lineno">
                          {line.oldLineNumber ?? ''}
                        </td>
                        <td className="p1-diff-lineno">
                          {line.newLineNumber ?? ''}
                        </td>
                        <td style={{ padding: '1px 6px', width: '100%' }}>
                          <div className="p1-between" style={{ gap: 6 }}>
                            <span style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
                              {lineType === 'add'
                                ? '+'
                                : lineType === 'del'
                                  ? '-'
                                  : ' '}
                              {line.content}
                            </span>
                            {target && (
                              <button
                                type="button"
                                className="p1-btn p1-btn-ghost"
                                style={{ padding: '0 4px', fontSize: 10.5, flexShrink: 0 }}
                                aria-label={`在第 ${target.lineNumber} 行新增批注`}
                                data-testid={`diff-annotate-btn-${target.side}-${target.lineNumber}`}
                                onClick={() => openEditor(target)}
                              >
                                <MessageSquarePlus size={11} aria-hidden="true" />
                                <span>批注</span>
                              </button>
                            )}
                          </div>

                          {lineAnns.existing.map((annotation) => renderAnnotation(annotation))}
                          {lineAnns.drafts.map((annotation) => renderAnnotation(annotation, revision))}

                          {/* Inline Comment Editor */}
                          {isCommenting && editor && target && (
                            <div
                              key={`${revision.key}:${lineAnchor(target)}`}
                              data-testid="diff-annotation-editor"
                              style={{
                                marginTop: 5,
                                padding: 6,
                                borderRadius: 5,
                                border: '1px solid var(--p1-border-strong)',
                                background: 'var(--p1-bg)',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 5,
                              }}
                            >
                              <input
                                type="text"
                                className="p1-input"
                                aria-label={`第 ${target.lineNumber} 行批注内容`}
                                data-testid="diff-annotation-input"
                                placeholder={`针对 ${target.filePath}:${target.lineNumber} 输入返修意见…`}
                                value={editor.comment}
                                onChange={(e) => updateEditorComment(target, e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                    e.preventDefault();
                                    finishEditing('save');
                                  }
                                }}
                              />
                              <div
                                className="p1-row"
                                style={{ justifyContent: 'flex-end' }}
                              >
                                <button
                                  type="button"
                                  className="p1-btn"
                                  onClick={() => finishEditing('cancel')}
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  className="p1-btn p1-btn-primary"
                                  disabled={!editor.comment.trim()}
                                  onClick={() => finishEditing('save')}
                                  data-testid="diff-annotation-save-btn"
                                >
                                  暂存批注
                                </button>
                              </div>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
