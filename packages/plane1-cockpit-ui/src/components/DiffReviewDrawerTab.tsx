'use client';

import { useState } from 'react';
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

export function DiffReviewDrawerTab({
  files,
  existingAnnotations = [],
  onSendDiffAnnotations,
}: DiffReviewDrawerTabProps) {
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(
    () => files[0]?.filePath ?? null,
  );
  const [activeTarget, setActiveTarget] = useState<ActiveLineTarget | null>(
    null,
  );
  const [commentDraft, setCommentDraft] = useState('');
  const [draftAnnotations, setDraftAnnotations] = useState<
    DiffLineAnnotation[]
  >([]);
  const [sending, setSending] = useState(false);
  const [sentNotice, setSentNotice] = useState<string | null>(null);
  const [seq, setSeq] = useState(1);

  const effectiveFile =
    files.find((f) => f.filePath === selectedFilePath) ?? files[0] ?? null;

  const allAnnotationsForLine = (
    filePath: string,
    side: 'old' | 'new',
    lineNumber: number,
  ) => {
    const existing = existingAnnotations.filter(
      (a) =>
        a.filePath === filePath &&
        a.side === side &&
        a.lineNumber === lineNumber,
    );
    const drafts = draftAnnotations.filter(
      (a) =>
        a.filePath === filePath &&
        a.side === side &&
        a.lineNumber === lineNumber,
    );
    return { existing, drafts };
  };

  const handleAddAnnotation = () => {
    if (!activeTarget || !commentDraft.trim()) return;
    const item: DiffLineAnnotation = {
      id: `diff-ann-${seq}`,
      filePath: activeTarget.filePath,
      side: activeTarget.side,
      lineNumber: activeTarget.lineNumber,
      comment: commentDraft.trim(),
      createdAt: new Date().toISOString(),
      sentToWorker: false,
    };
    setSeq((n) => n + 1);
    setDraftAnnotations((prev) => [...prev, item]);
    setCommentDraft('');
    setActiveTarget(null);
    setSentNotice(null);
  };

  const handleRemoveDraft = (id: string) => {
    setDraftAnnotations((prev) => prev.filter((item) => item.id !== id));
  };

  const handleSendAllToWorker = async () => {
    if (draftAnnotations.length === 0 || sending) return;
    setSending(true);
    setSentNotice(null);
    try {
      const payload = draftAnnotations.map((a) => ({
        ...a,
        sentToWorker: true,
      }));
      await onSendDiffAnnotations(payload);
      setDraftAnnotations([]);
      setSentNotice(`已将 ${payload.length} 条行级批注回发至 Worker 返修。`);
    } finally {
      setSending(false);
    }
  };

  if (files.length === 0) {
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
          {draftAnnotations.length > 0 && (
            <button
              type="button"
              className="p1-btn p1-btn-primary"
              disabled={sending}
              onClick={() => {
                void handleSendAllToWorker();
              }}
              data-testid="send-diff-annotations-btn"
            >
              <Send size={12} aria-hidden="true" />
              <span>
                {sending
                  ? '回发中…'
                  : `发送批注回 Worker 返修 (${draftAnnotations.length})`}
              </span>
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

      {sentNotice && (
        <div
          className="p1-badge p1-badge-ok"
          role="status"
          data-testid="diff-annotations-sent-notice"
        >
          {sentNotice}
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
                      target !== null &&
                      activeTarget !== null &&
                      activeTarget.filePath === target.filePath &&
                      activeTarget.side === target.side &&
                      activeTarget.lineNumber === target.lineNumber;
                    const lineAnns = target
                      ? allAnnotationsForLine(
                          target.filePath,
                          target.side,
                          target.lineNumber,
                        )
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
                                onClick={() => {
                                  setActiveTarget(target);
                                  setCommentDraft('');
                                }}
                              >
                                <MessageSquarePlus size={11} aria-hidden="true" />
                                <span>批注</span>
                              </button>
                            )}
                          </div>

                          {/* Existing + Draft Annotations Inline */}
                          {[...lineAnns.existing, ...lineAnns.drafts].map(
                            (ann) => (
                              <div
                                key={ann.id}
                                className="p1-between"
                                data-testid={`diff-annotation-item-${ann.id}`}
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
                                  <strong>L{ann.lineNumber}：</strong>
                                  {ann.comment}
                                </span>
                                {!ann.sentToWorker && (
                                  <button
                                    type="button"
                                    className="p1-btn p1-btn-ghost"
                                    style={{ padding: 2 }}
                                    aria-label="移除批注草稿"
                                    onClick={() => handleRemoveDraft(ann.id)}
                                  >
                                    <Trash2 size={11} aria-hidden="true" />
                                  </button>
                                )}
                              </div>
                            ),
                          )}

                          {/* Inline Comment Editor */}
                          {isCommenting && target && (
                            <div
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
                                value={commentDraft}
                                onChange={(e) => setCommentDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                    e.preventDefault();
                                    handleAddAnnotation();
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
                                  onClick={() => setActiveTarget(null)}
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  className="p1-btn p1-btn-primary"
                                  disabled={!commentDraft.trim()}
                                  onClick={handleAddAnnotation}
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
