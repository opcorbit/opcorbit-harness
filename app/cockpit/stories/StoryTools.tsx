'use client';
import { useEffect, useState, type FormEvent } from 'react';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';
import { type Actor } from '@contracts/identity';
import { defaultScopedCache } from '@/client-runtime';
import { AdminConsole, type AdminInitialData } from '@features/administration';
import { KnowledgeSkillsPanel } from '@features/administration/KnowledgeSkillsPanel';
import { PersonalAutomationPanel } from '@features/administration/PersonalAutomationPanel';
import { AssignmentWorkspace } from '@features/assignment';
import { DeliverablesWorkspace, buildDeliverablesInitialModel } from '@features/deliverables';
import { AnnotationsEngineeringPanel } from '@features/deliverables/AnnotationsEngineeringPanel';
import { InboxView } from '@features/inbox';
import { IncidentTriagePanel } from '@features/inbox/IncidentTriagePanel';
import { SyntheticMailCapturePanel } from '@features/inbox/SyntheticMailCapturePanel';
import { DailyBriefPanel } from '@features/today/DailyBriefPanel';
import {
  OpportunityIndexView,
  OpportunityDetailView,
  listAuthorizedOpportunitySummaries,
  resolveOpportunityById,
} from '@features/opportunity';
import { WorkboardView } from '@features/workboard';
import { CollabBlindReviewPanel } from '@features/workboard/CollabBlindReviewPanel';
import { DualSlotS2Panel } from '@features/workboard/DualSlotS2Panel';
import { UsageWorkspace, type UsageWorkspaceInitialData } from '@features/usage';
import { BillingReconcilePanel, type BillingReconcileTabId } from '@features/usage/BillingReconcilePanel';
import type { Story, TaskContext } from './workflows';
import { ServiceTools, requestData } from './ServiceTools';

const fixtures = loadSyntheticFixtures();
const billingTabs: Record<string, BillingReconcileTabId> = {
  'US-155': 'weekly',
  'US-156': 'split',
  'US-157': 'degrade',
  'US-161': 'grok',
  'US-162': 'inventory',
  'US-163': 'monthly',
};

// These panels already run their own local reducers; no business session is implied.
function LocalPanel({ tool }: { tool: string }) {
  switch (tool) {
    case 'brief':
      return <DailyBriefPanel />;
    case 'inbox':
      return <InboxView />;
    case 'incident':
      return <IncidentTriagePanel />;
    case 'morning':
    case 'mail':
    case 'capture':
      return (
        <SyntheticMailCapturePanel
          initialTab={tool === 'morning' ? 'opt_morning' : tool === 'mail' ? 'p7_mail' : 'p6_capture'}
        />
      );
    case 'blind':
      return <CollabBlindReviewPanel currentControlEpoch={1} />;
    case 'slots':
      return <DualSlotS2Panel />;
    case 'board':
      return <WorkboardView />;
    default:
      return null;
  }
}
const local = ['brief', 'inbox', 'incident', 'morning', 'mail', 'capture', 'blind', 'slots', 'board'];

type Options = { context: TaskContext; startNext: () => void };
function Connected({ story, actor, context, startNext }: { story: Story; actor: Actor } & Options) {
  const tool = story.tool;
  const [admin, loadAdmin] = useState<AdminInitialData>();
  const [usage, loadUsage] = useState<UsageWorkspaceInitialData>();
  const [failed, fail] = useState('');
  const allowedProjects = actor.allowedProjectIds.map((projectId) => ({
    projectId,
    label:
      projectId === 'proj_synth_pilot_a'
        ? '项目甲 · 商机试点'
        : projectId === 'proj_synth_pilot_b'
          ? '项目乙 · 扩展试点'
          : projectId,
  }));
  const projectId = actor.allowedProjectIds[0];
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      if (['create', 'agents', 'channels'].includes(tool)) {
        const { data } = await requestData<Pick<AdminInitialData, 'bots' | 'templates' | 'channels'>>(
          'agents',
          { signal: controller.signal },
        );
        if (!controller.signal.aborted)
          loadAdmin({
            ...data,
            tenantId: actor.tenantId,
            actorId: actor.actorId,
            tenantDisplayName: fixtures.tenant.displayName,
            allowedProjects,
          });
      }
      if (tool === 'usage') {
        const { data } = await requestData<
          UsageWorkspaceInitialData['summary'] & Omit<UsageWorkspaceInitialData, 'summary'>
        >('usage/summary', { signal: controller.signal });
        if (!controller.signal.aborted) loadUsage({ summary: data, ...data });
      }
    }
    void load().catch((e) => {
      if (!controller.signal.aborted) fail(e.message);
    });
    return () => controller.abort();
  }, [actor, tool]);
  useEffect(() => {
    const fields: Record<string, string> = {
      '004': 'execution-mode-switcher',
      '006': 'template-instance-name-input',
      '007': 'template-instance-name-input',
      '008': 'blank-name-input',
      '009': 'nl-prompt-input',
      '010': 'bot-authorize-btn',
      '011': 'bot-open-clone-btn',
      '012': 'bot-pause-btn',
      '016': 'start-blank-conversation-btn',
      '017': 'midtask-override-bar',
      '018': 'assistant-thread',
      '019': 'reopen-version-controls',
      '021': 'execution-mode-switcher',
      '022': 'byos-client-selector',
      '023': 'byos-client-selector',
      '024': 'execution-mode-switcher',
      '027': 'evidence-section-conflicts',
      '028': 'evidence-section-missing',
      '029': 'evidence-supplement-form',
      '030': 'evidence-section-facts',
      '032': 'evidence-section-next-steps',
      '033': 'release-three-field-checklist',
      '034': 'issue-release-and-render-btn',
      '035': 'return-revision-btn',
      '036': 'deliverable-approval-gate',
      '037': 'download-artifact-btn',
      '038': 'l0-impact-check-btn',
      '039': 'verify-reopen-match-btn',
      '049': 'verify-reopen-match-btn',
      '054': 'execution-mode-switcher',
      '055': 'model-search-input',
      '056': 'model-selector',
      '057': 'execution-mode-switcher',
      '058': 'open-context-preview-btn',
      '059': 'budget-limits-grid',
      '060': 'assistant-thread',
      '061': 'midtask-override-bar',
      '062': 'reopen-version-controls',
      '063': 'assistant-thread',
      '064': 'assistant-thread',
      '065': 'usage-rollup-table',
      '066': 'usage-model-filter',
      '067': 'usage-channel-breakdown',
      '068': 'manual-close-workflow-card',
      '071': 'convert-to-workitem-btn',
      '073': 'history-search-input',
      '080': 'clarifying-question-widget',
      '099': 'midtask-cancel-group-btn',
      '103': 'budget-limits-grid',
      '104': 'execution-mode-switcher',
      '105': 'usage-rollup-table',
      '108': 'l0-impact-check-btn',
    };
    const field = fields[story.id.slice(3)];
    if (field)
      document
        .querySelector<HTMLElement>('.story-window [data-testid="' + field + '"]')
        ?.scrollIntoView({ block: 'center' });
  }, [admin, usage, story]);
  if (failed) return <p role="alert">{failed}</p>;
  if (tool === 'account')
    return (
      <section className="sw-summary">
        <h2>{actor.displayName}</h2>
        <p>
          {actor.actorId} · {actor.role}
        </p>
        <h3>授权项目</h3>
        {allowedProjects.map((p) => (
          <p key={p.projectId}>{p.label}</p>
        ))}
        <p>此身份只用于独立的业务演练模块。工作台负责人和业务审批人分别验证。</p>
      </section>
    );
  if (!projectId) return <p role="alert">当前身份未授权任何项目。</p>;
  if (
    ['assistant', 'annotation', 'engineering'].includes(tool) &&
    !actor.allowedProjectIds.includes('proj_synth_pilot_a')
  )
    return <p role="alert">该案例需要项目甲的访问权限。</p>;
  const mode = fixtures.tenant.defaultExecutionMode;
  const scope = { tenantId: actor.tenantId, actorId: actor.actorId, projectId, executionMode: mode };
  switch (tool) {
    case 'agents':
    case 'create':
    case 'channels':
      return admin ? (
        <AdminConsole
          initialData={admin}
          hasLiveSession
          initialTab={tool === 'create' ? 'templates-create' : tool === 'channels' ? 'channels' : 'my-bots'}
        />
      ) : (
        <p>读取 Bot 和模板…</p>
      );
    case 'assistant':
      return <AssignmentWorkspace fixtures={{ ...fixtures, actors: [actor] }} initialExecutionMode={mode} />;
    case 'opps':
      return (
        <OpportunityIndexView
          tenantName={fixtures.tenant.displayName}
          actorDisplayName={actor.displayName}
          opportunities={listAuthorizedOpportunitySummaries(fixtures).filter((o) =>
            actor.allowedProjectIds.includes(o.projectId),
          )}
          initialExecutionMode={mode}
        />
      );
    case 'evidence':
      return actor.allowedProjectIds.includes('proj_synth_pilot_a') ? (
        <OpportunityDetailView
          requestedId="opp_alpha_001"
          lookup={resolveOpportunityById(fixtures, 'opp_alpha_001')}
          initialExecutionMode={mode}
          hasLiveSession
        />
      ) : (
        <p>该商机不可见。</p>
      );
    case 'delivery': {
      const model = buildDeliverablesInitialModel(fixtures);
      const opportunities = model.opportunities.filter((o) => actor.allowedProjectIds.includes(o.projectId));
      return opportunities.length ? (
        <DeliverablesWorkspace initialModel={{ ...model, opportunities }} hasLiveSession />
      ) : (
        <p>暂无可见的交付物。</p>
      );
    }
    case 'annotation':
    case 'engineering':
      return (
        <AnnotationsEngineeringPanel
          initialTab={tool === 'annotation' ? 'p3_annotations' : 'p5_engineering'}
        />
      );
    case 'knowledge':
    case 'outcome':
    case 'diffs':
    case 'skills':
      return (
        <KnowledgeSkillsPanel
          initialData={scope}
          hasLiveSession
          initialTab={
            tool === 'outcome'
              ? 'outcomes-templates'
              : tool === 'skills'
                ? 'skills-governance'
                : tool === 'diffs'
                  ? 'monitored-diffs'
                  : 'knowledge-candidates'
          }
        />
      );
    case 'automation':
      return (
        <PersonalAutomationPanel
          actorId={actor.actorId}
          defaultProjectId={projectId}
          allowedProjects={allowedProjects}
          executionMode={mode}
        />
      );
    case 'usage':
      return usage ? <UsageWorkspace initialData={usage} /> : <p>读取获准用量…</p>;
    case 'billing':
      return (
        <BillingReconcilePanel
          initialTab={billingTabs[story.id]}
          initialData={{
            tenantId: actor.tenantId,
            executionMode: mode,
            billingVersion: 1,
            capabilityVersion: 1,
            weeklyReport: null,
            splitAccounting: null,
            monthlyReport: null,
            grokSeparation: null,
            inventory: null,
            quotaEvaluation: null,
          }}
        />
      );
    default:
      return (
        <ServiceTools
          context={context}
          startNext={startNext}
          story={story}
          actor={actor}
          projectId={projectId}
        />
      );
  }
}

export default function StoryTools({
  story,
  context,
  startNext,
  onOpportunity,
}: { story: Story; onOpportunity: (detail: boolean) => void } & Options) {
  const [actor, setActor] = useState<Actor>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(true);
  const isLocal = local.includes(story.tool);
  useEffect(() => {
    if (isLocal) return;
    const signal = new AbortController();
    const clear = () => {
      setActor(undefined);
      setPending(false);
    };
    const release = defaultScopedCache.subscribeRevocation(clear);
    void fetch('/api/v1/session', { cache: 'no-store', signal: signal.signal })
      .then(async (res) => {
        if (res.ok) {
          const result = await res.json();
          if (!signal.signal.aborted) setActor(result.data.actor);
        } else if (res.status !== 401) throw Error();
      })
      .catch(() => {
        if (!signal.signal.aborted) setError('业务会话读取失败，请检查本地服务。');
      })
      .finally(() => {
        if (!signal.signal.aborted) setPending(false);
      });
    return () => {
      signal.abort();
      release();
    };
  }, [isLocal]);
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const data = new FormData(event.currentTarget);
    event.currentTarget.reset();
    setPending(true);
    setError('');
    try {
      const response = await fetch('/api/v1/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          actorId: data.get('actor'),
          passcode: data.get('passcode'),
          deviceType: 'mac_web',
        }),
      });
      if (response.status !== 201) throw Error();
      const { data: identity } = await requestData<{ actor: Actor }>('session');
      setActor(identity.actor);
    } catch {
      setError('登录失败，请核对本机演练身份与口令。');
    } finally {
      setPending(false);
    }
  }
  if (isLocal)
    return (
      <>
        <div className="sw-notice">本地演练 · 合成案例，关闭或切换面板后进度可能重置。不会发送真实通知。</div>
        <LocalPanel tool={story.tool} />
      </>
    );
  if (pending) return <p>正在核对业务身份…</p>;
  if (!actor)
    return (
      <form className="sw-login" onSubmit={login}>
        <small>业务模块 · 本机独立身份</small>
        <h2>登录业务工作区</h2>
        <p>使用本机合成账号。首次登录后，其他业务模块共用此会话。口令见验收说明中的本机登录文件。</p>
        <label>
          演练身份
          <select name="actor" defaultValue="approver_a">
            {fixtures.actors.map((a) => (
              <option value={a.actorId} key={a.actorId}>
                {a.displayName} · {a.actorId}
              </option>
            ))}
          </select>
        </label>
        <label>
          本机口令
          <input name="passcode" required type="password" autoComplete="current-password" />
        </label>
        {error && <p role="alert">{error}</p>}
        <button className="btn primary">登录并继续</button>
      </form>
    );
  return (
    <>
      <div className="sw-notice">
        <span>{actor.displayName} · 独立合成项目，操作以本机服务回执为准。</span>
        <button
          className="btn"
          onClick={() => {
            setActor(undefined);
            setError('');
          }}
        >
          切换身份
        </button>
      </div>
      <div
        onClickCapture={(event) => {
          const anchor = (event.target as Element).closest('a');
          if (!anchor || anchor.origin !== location.origin) return;
          const path = anchor.pathname;
          if (path === '/opportunities/opp_alpha_001' || path === '/opportunities') {
            event.preventDefault();
            event.stopPropagation();
            onOpportunity(path !== '/opportunities');
            anchor.closest('.sw-body')?.scrollTo(0, 0);
          }
        }}
      >
        <Connected context={context} startNext={startNext} key={story.tool} actor={actor} story={story} />
      </div>
    </>
  );
}
