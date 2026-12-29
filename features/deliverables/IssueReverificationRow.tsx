import { useId, type CSSProperties } from 'react';
import type { ChangeReviewIssue } from '@/artifacts/engineering-evidence-p5';
import { Badge, Button } from '@/ui/harness';
import { isCompleteReverificationDraft, type ReverificationDraft } from './reverification';

const fieldStyle: CSSProperties = {
  minHeight: 44,
  padding: '8px 10px',
  borderRadius: 8,
  border: '1px solid var(--stroke)',
  background: 'var(--bg)',
  color: 'var(--fg)',
  font: 'inherit',
};

const evidenceTextStyle: CSSProperties = {
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-wrap',
};

interface Props {
  issue: ChangeReviewIssue;
  recordVersion: number;
  draft: ReverificationDraft;
  draftPending: boolean;
  blocked: boolean;
  busy: boolean;
  notice?: string;
  onEdit: (field: 'commitSha' | 'evidence', value: string) => void;
  onConfirm: () => void;
  onSubmit: (verifiedPass: boolean) => void;
}

export function IssueReverificationRow({
  issue,
  recordVersion,
  draft,
  draftPending,
  blocked,
  busy,
  notice,
  onEdit,
  onConfirm,
  onSubmit,
}: Props) {
  const id = useId();
  const closed = issue.status === 'reverified_closed';
  const showLocalDraft = closed && !draftPending &&
    (draft.commitSha.trim() !== '' || draft.evidence.trim() !== '');
  const stale = draft.sourceVersion !== recordVersion;
  const canSubmit = !blocked && !busy && !stale && isCompleteReverificationDraft(draft);

  return (
    <div
      data-testid={`item-${issue.issueId}`}
      style={{
        padding: 10,
        borderRadius: 8,
        border: '1px solid var(--line)',
        background: 'var(--panel)',
        display: 'grid',
        gap: 8,
        fontSize: 12.5,
      }}
    >
      <div>
        <Badge tone={closed ? 'good' : 'warn'}>
          {closed ? '已复验关闭' : '待复验'}
        </Badge>{' '}
        <code>{issue.filePath}:{issue.lineRange}</code> — {issue.description}
      </div>
      {issue.reverifiedCommitSha && (
        <section aria-label={closed ? '服务端最终证据' : '服务端上次复验结果'}>
          <strong>{closed ? '服务端最终证据 · 上次通过' : '上次未通过'}</strong>{' '}
          <code>{issue.reverifiedCommitSha}</code>
          <div style={evidenceTextStyle}>{issue.reverificationEvidence}</div>
        </section>
      )}
      {showLocalDraft && (
        <section
          aria-label="本地草稿（未提交）"
          style={{
            borderTop: '1px solid var(--line)',
            paddingTop: 8,
            userSelect: 'text',
          }}
        >
          <strong>本地草稿（未提交）</strong>
          <div>修订版本 <code style={evidenceTextStyle}>{draft.commitSha || '—'}</code></div>
          <div>复验证据</div>
          <div style={evidenceTextStyle}>{draft.evidence || '—'}</div>
        </section>
      )}
      {!closed && (
        <>
          <div style={{ display: 'grid', gap: 4 }}>
            <label htmlFor={`${id}-commit`}>修订版本</label>
            <input
              id={`${id}-commit`}
              value={draft.commitSha}
              onChange={(event) => onEdit('commitSha', event.target.value)}
              placeholder="7–40 位小写十六进制 SHA"
              style={fieldStyle}
            />
          </div>
          <div style={{ display: 'grid', gap: 4 }}>
            <label htmlFor={`${id}-evidence`}>复验证据</label>
            <textarea
              id={`${id}-evidence`}
              value={draft.evidence}
              onChange={(event) => onEdit('evidence', event.target.value)}
              placeholder="填写脱敏复验证据"
              maxLength={2000}
              rows={2}
              style={fieldStyle}
            />
          </div>
          {stale && (
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <span>
                草稿来自看板 v{draft.sourceVersion}，当前为 v{recordVersion}。请核对修订版本与证据后确认。
              </span>
              <Button disabled={blocked || busy} onClick={onConfirm} style={{ minHeight: 44 }}>
                确认沿用草稿
              </Button>
            </div>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <Button disabled={!canSubmit} onClick={() => onSubmit(false)} style={{ minHeight: 44 }}>
              记录未通过
            </Button>
            <Button
              variant="primary"
              disabled={!canSubmit}
              onClick={() => onSubmit(true)}
              style={{ minHeight: 44 }}
            >
              通过并关闭
            </Button>
          </div>
        </>
      )}
      {!closed && notice && <div role="status">{notice}</div>}
    </div>
  );
}
