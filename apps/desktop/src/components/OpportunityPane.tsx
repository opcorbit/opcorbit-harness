import { useState } from 'react';
import { AlertTriangle, CheckCircle2, FileCheck2, ShieldAlert } from 'lucide-react';
import { OPPORTUNITIES, type WorkspaceSection } from '../data/syntheticFixtures';

export interface OpportunityPaneProps {
  releaseEpoch: number;
  revokedCleared: boolean;
  onNavigate: (section: WorkspaceSection) => void;
}

export function OpportunityPane({
  releaseEpoch,
  revokedCleared,
  onNavigate,
}: OpportunityPaneProps) {
  const [selectedOppId, setSelectedOppId] = useState<'opp_alpha_001' | 'opp_beta_002'>(
    'opp_alpha_001',
  );

  if (revokedCleared) {
    return (
      <div className="notice warn" role="alert">
        <ShieldAlert size={16} aria-hidden="true" />
        <div>
          <strong>商机证据投影已因撤权清空</strong>
          <div>依据 G05 / US-038 约束，失权后立即释放本机缓存的商机台账摘要与冲突记录。</div>
        </div>
      </div>
    );
  }

  const opp = OPPORTUNITIES[selectedOppId];

  return (
    <div className="stack">
      <div className="between wrap">
        <div className="h wrap">
          <button
            type="button"
            className={`btn${selectedOppId === 'opp_alpha_001' ? ' primary' : ''}`}
            onClick={() => setSelectedOppId('opp_alpha_001')}
          >
            opp_alpha_001 · 合成商机 A（主试点）
          </button>
          <button
            type="button"
            className={`btn${selectedOppId === 'opp_beta_002' ? ' primary' : ''}`}
            onClick={() => setSelectedOppId('opp_beta_002')}
          >
            opp_beta_002 · 合成商机 B（隔离对照）
          </button>
        </div>
        <div className="h">
          <span className="chip tone-good">源台账严格只读</span>
          <span className="chip tone-info">evidenceVersion v{opp.evidenceVersion}</span>
        </div>
      </div>

      {/* Verified Facts */}
      <section className="tile stack">
        <div className="between">
          <h3>已查证事实（facts · 附原始证据引用）</h3>
          <code className="mono">{opp.codeName}</code>
        </div>
        {opp.facts.map((fact) => (
          <div key={fact.factId} className="rowbox">
            <div className="between wrap" style={{ marginBottom: 4 }}>
              <div className="h wrap">
                <strong>{fact.sourceTitle}</strong>
                <span className={`chip ${fact.expired ? 'tone-warn' : 'tone-info'}`}>
                  {fact.category}
                </span>
              </div>
              <small className="mono">
                {fact.evidenceId} · {fact.observedDate}
              </small>
            </div>
            <p style={{ fontSize: 12.5 }}>{fact.statement}</p>
          </div>
        ))}
      </section>

      {/* Conflicts & Missing Evidence side-by-side */}
      <div className="grid-2">
        <section className="tile stack">
          <h3>证据冲突（conflicts · {opp.conflicts.length}）</h3>
          {opp.conflicts.length === 0 ? (
            <div className="notice good">
              <CheckCircle2 size={15} aria-hidden="true" />
              <span>当前商机无价格或口径冲突记录（与商机 A 完全隔离）。</span>
            </div>
          ) : (
            opp.conflicts.map((conf) => (
              <div key={conf.conflictId} className="notice bad" style={{ flexDirection: 'column', gap: 6 }}>
                <div className="h">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <strong>{conf.topic}</strong>
                </div>
                <div>口径 A：{conf.claimA}</div>
                <div>口径 B：{conf.claimB}</div>
                <small className="mono">引用：{conf.evidenceIds.join(', ')}</small>
              </div>
            ))
          )}
        </section>

        <section className="tile stack">
          <h3>证据缺口（missingEvidence · {opp.missingEvidence.length}）</h3>
          {opp.missingEvidence.map((miss) => (
            <div
              key={miss.itemKey}
              className={`notice ${miss.blocksStage04Release ? 'warn' : 'soft'}`}
              style={{ flexDirection: 'column', gap: 4 }}
            >
              <div className="between" style={{ width: '100%' }}>
                <code>{miss.itemKey}</code>
                <span className={`chip ${miss.blocksStage04Release ? 'tone-bad' : 'tone-warn'}`}>
                  {miss.blocksStage04Release ? '阻塞 03→04 正式放行' : '禁止虚构承诺'}
                </span>
              </div>
              <span>{miss.description}</span>
            </div>
          ))}
        </section>
      </div>

      {/* Next Steps & 03->04 Digest-Bound Release */}
      <div className="grid-2">
        <section className="tile stack">
          <h3>下一步行动清单（nextSteps）</h3>
          <ol style={{ margin: 0, paddingLeft: 18, color: 'var(--sub)', lineHeight: 1.7 }}>
            {opp.nextSteps.map((step, i) => (
              <li key={i} style={{ marginBottom: 4 }}>
                {step}
              </li>
            ))}
          </ol>
        </section>

        <section className="pretty stack">
          <div className="between">
            <div className="h">
              <FileCheck2 size={15} aria-hidden="true" />
              <h3>03→04 摘要绑定许可（G06）</h3>
            </div>
            <span className="chip tone-good">releaseEpoch {releaseEpoch}</span>
          </div>
          <div className="detail">
            <i>releaseId</i>
            <code className="mono">{opp.visibleRelease.releaseId}</code>
          </div>
          <div className="detail">
            <i>服务名</i>
            <span>{opp.visibleRelease.serviceName}</span>
          </div>
          <div className="detail">
            <i>所需输入</i>
            <span>{opp.visibleRelease.requiredInputs.join('、')}</span>
          </div>
          <div className="detail">
            <i>交付范围</i>
            <span>{opp.visibleRelease.deliverableScope}</span>
          </div>
          <div className="between" style={{ marginTop: 4 }}>
            <small>核准人：{opp.visibleRelease.approverId}（04 只读，不可扩权）</small>
            <button
              type="button"
              className="btn primary"
              onClick={() => onNavigate('f04')}
            >
              前往 F04 单页保存核验
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
