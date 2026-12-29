import { act, createElement, type AnchorHTMLAttributes } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeliverablesWorkspace } from '@features/deliverables/DeliverablesWorkspace';
import type {
  DeliverableOpportunityView,
  DeliverablesInitialModel,
} from '@features/deliverables/model';
import { defaultScopedCache } from '@/client-runtime';

const navigation = vi.hoisted(() => ({ search: new URLSearchParams() }));

vi.mock('next/navigation', () => ({
  useSearchParams: () => navigation.search,
}));

vi.mock('next/link', () => ({
  default: (props: AnchorHTMLAttributes<HTMLAnchorElement>) =>
    createElement('a', props),
}));

// The legacy workbench also mounts a separate annotations/engineering feature.
vi.mock('@features/deliverables/AnnotationsEngineeringPanel', () => ({
  AnnotationsEngineeringPanel: () => null,
}));

const first: DeliverableOpportunityView = {
  opportunityId: 'opp_test_first',
  projectId: 'project_test_first',
  title: '合成首项标题',
  evidenceVersion: 1,
  policyEpoch: 1,
  buyerVerified: true,
  missingBlockingDescription: null,
  defaultServiceName: '合成首项服务',
  defaultRequiredInputs: ['合成首项输入'],
  defaultDeliverableScope: '合成首项范围',
  activeReleaseId: null,
  activeReleaseStatus: 'invalidated',
  activeArtifactId: null,
  activeArtifactStatus: 'draft_pending_review',
};

const target: DeliverableOpportunityView = {
  ...first,
  opportunityId: 'opp_test_target',
  projectId: 'project_test_target',
  title: '合成目标标题',
  evidenceVersion: 2,
  defaultServiceName: '合成目标服务',
  defaultRequiredInputs: ['合成目标输入'],
  defaultDeliverableScope: '合成目标范围',
};

const initialModel: DeliverablesInitialModel = {
  tenantName: '合成租户',
  approverName: '合成审批人',
  reviewerName: '合成复核人',
  initialExecutionMode: 'byok',
  opportunities: [first, target],
};

const targetQuery = 'opportunityId=opp_test_target&evidenceVersion=2';
const firstQuery = 'opportunityId=opp_test_first&evidenceVersion=1';
const unexpectedFetch = vi.fn(() => {
  throw new Error('测试中禁止访问真实服务');
});

beforeEach(() => {
  navigation.search = new URLSearchParams();
  vi.stubGlobal('fetch', unexpectedFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function renderPage(query: string, hasLiveSession = false, model = initialModel) {
  navigation.search = new URLSearchParams(query);
  return renderToStaticMarkup(
    createElement(DeliverablesWorkspace, { initialModel: model, hasLiveSession }),
  );
}

function expectBlocked(html: string, reason: string) {
  expect(html.includes(reason), `页面应显示：${reason}`).toBe(true);
  expect(html).toContain('href="/opportunities"');
  expect(html).not.toMatch(/合成首项标题|合成目标标题|素材放行审批单|active-draft-card/);
}

describe('R4C 交付页定位首帧', () => {
  it.each(['', 'tab=review'])('无定位参数保留原首项表单 (%s)', (query) => {
    const html = renderPage(query);
    expect(html).toContain('value="合成首项服务"');
    expect(html).toContain('素材放行审批单');
    expect(html).toContain('签发新放行许可');
  });

  it('离线同版直接打开非首项目标三字段，只供演练', () => {
    const html = renderPage(targetQuery);
    expect(html.includes('离线合成演练'), '应标注离线合成演练').toBe(true);
    expect(html).toContain('value="合成目标服务"');
    expect(html).toContain('合成目标输入');
    expect(html).toContain('value="合成目标范围"');
    expect(html).not.toMatch(/合成首项标题|合成首项服务|签发新放行许可|active-draft-card/);
    expect(unexpectedFetch).not.toHaveBeenCalled();
  });

  it.each([
    'opportunityId=opp_test_target',
    'evidenceVersion=2',
    'opportunityId=opp_test_target&opportunityId=opp_test_target&evidenceVersion=2',
    'opportunityId=opp_test_target&evidenceVersion=2&evidenceVersion=2',
    'opportunityId=&evidenceVersion=2',
    'opportunityId=%20&evidenceVersion=2',
    'opportunityId=opp_test_target&evidenceVersion=',
    'opportunityId=opp_test_target&evidenceVersion=0',
    'opportunityId=opp_test_target&evidenceVersion=-2',
    'opportunityId=opp_test_target&evidenceVersion=2.0',
    'opportunityId=opp_test_target&evidenceVersion=2e0',
    'opportunityId=opp_test_target&evidenceVersion=0x2',
    'opportunityId=opp_test_target&evidenceVersion=%202',
    'opportunityId=opp_test_target&evidenceVersion=9007199254740992',
  ])('拒绝无效定位参数 %s', (query) => {
    expectBlocked(renderPage(query), '交付定位参数无效');
  });

  it('未知、错版、重复命中及空来源均阻断', () => {
    expectBlocked(renderPage('opportunityId=opp_unknown&evidenceVersion=2'), '不存在或当前身份无权访问');
    expectBlocked(renderPage(targetQuery.replace('Version=2', 'Version=1')), '依据版本已变更');
    expectBlocked(
      renderPage(targetQuery, false, {
        ...initialModel,
        opportunities: [first, target, { ...target, evidenceVersion: 1 }],
      }),
      '商机匹配不唯一',
    );
    expectBlocked(
      renderPage(targetQuery, false, { ...initialModel, opportunities: [] }),
      '不存在或当前身份无权访问',
    );
  });

  it('live 首帧尚未同步时隐藏合成表单和草稿', () => {
    expectBlocked(renderPage(targetQuery, true), '正在切换或同步当前交付来源');
    expect(unexpectedFetch).not.toHaveBeenCalled();
  });
});

const liveFirst = { ...first, title: '实时首项标题' };
const liveTarget = { ...target, title: '实时目标标题' };
const digest = 'a'.repeat(64);

function release(opportunity: DeliverableOpportunityView, evidenceVersion: number) {
  return {
    record: {
      releaseId: `release_${opportunity.opportunityId}_${evidenceVersion}`,
      tenantId: 'tenant_test',
      projectId: opportunity.projectId,
      opportunityId: opportunity.opportunityId,
      fields: {
        serviceName: `实时服务-${evidenceVersion}`,
        requiredInputs: [`实时输入-${evidenceVersion}`],
        deliverableScope: `实时范围-${evidenceVersion}`,
      },
      threeFieldValueDigest: digest,
      approverId: 'approver_test',
      evidenceVersion,
      policyEpoch: 1,
      status: 'active',
      issuedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-04T00:00:00.000Z',
    },
    version: 1,
    sodMode: 'two_person',
    sodAuditTrail: {
      selfReviewMarker: false,
      stage1ConfirmationId: 'confirmation-1',
      stage2ConfirmationId: 'confirmation-2',
    },
  };
}

function draft(
  opportunity: DeliverableOpportunityView,
  evidenceVersion: number,
  version: number,
  draftId: string,
) {
  return {
    record: {
      ...release(opportunity, evidenceVersion).record,
      draftId,
      artifactId: `artifact_${draftId}`,
      version,
      status: 'draft_pending_review',
      title: `实时稿件-${draftId}`,
      sections: [{
        sectionKey: 'service_overview',
        heading: '服务概览',
        bodyMarkdown: `实时正文-${draftId}`,
      }],
      renderedSha256: digest,
      returnReason: null,
      reviewerActorId: null,
      updatedAt: '2026-01-02T00:00:00.000Z',
    },
    markdown: '仅供测试的实时稿件',
    approvalDecision: null,
  };
}

function documents(
  opportunities: DeliverableOpportunityView[] = [liveFirst, liveTarget],
  allowedProjectIds = [first.projectId, target.projectId],
) {
  return {
    '/api/v1/session': {
      actor: {
        actorId: 'approver_test',
        tenantId: 'tenant_test',
        displayName: '实时审批人',
        role: 'opportunity_approver',
        allowedProjectIds,
      },
      session: { policyEpoch: 1, controlEpoch: 1 },
      executionMode: 'byok',
    },
    '/api/v1/opportunities': { opportunities },
    '/api/v1/releases': {
      releases: [release(liveTarget, 1), release(liveTarget, 2)],
    },
    '/api/v1/deliverables': {
      deliverables: [
        draft(liveTarget, 1, 9, 'stale-draft'),
        draft(liveTarget, 2, 3, 'earlier-matching-draft'),
        draft(liveTarget, 2, 4, 'matching-draft'),
        draft(liveFirst, 1, 8, 'first-draft'),
        draft({ ...liveTarget, projectId: 'project_elsewhere' }, 2, 10, 'foreign-draft'),
      ],
    },
  };
}

type Documents = ReturnType<typeof documents>;
const apiPaths = Object.keys(documents());

function mockApi(mocks: { [Path in keyof Documents]?: Response | Promise<Response> } = {},
  data = documents(),
) {
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    expect(init?.method).toBe('GET');
    expect(apiPaths).toContain(path);
    const key = path as keyof Documents;
    return mocks[key] ?? Response.json({ ok: true, data: data[key] });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

// Optional DOM runtime outside the repository. The server-render tests above
// run in the repository's default Node environment with its locked dependencies.
const happyDomModule = process.env.OOH_R4C_HAPPY_DOM;

describe.skipIf(!happyDomModule)('R4C 交付页挂载与 live 来源', () => {
  let browser: Window;
  let container: HTMLElement;
  let root: import('react-dom/client').Root;

  beforeEach(async () => {
    const { Window: HappyWindow } = await import(happyDomModule!) as {
      Window: new (options: object) => Window;
    };
    browser = new HappyWindow({
      url: 'https://r4c.test/deliverables',
      settings: { disableCSSFileLoading: true, disableJavaScriptFileLoading: true },
    });
    vi.stubGlobal('window', browser);
    vi.stubGlobal('document', browser.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = browser.document.createElement('div');
    browser.document.body.append(container);
    const { createRoot } = await import('react-dom/client');
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    browser.close();
  });

  async function mount(query: string, hasLiveSession = true) {
    navigation.search = new URLSearchParams(query);
    await act(() => {
      root.render(createElement(DeliverablesWorkspace, { initialModel, hasLiveSession }));
    });
  }

  it('等待 live 后仅绑定目标同版三字段和草稿，只发四个读取请求', async () => {
    const session = deferred<Response>();
    const fetchMock = mockApi({ '/api/v1/session': session.promise });
    await mount(targetQuery);
    expectBlocked(container.innerHTML, '正在切换或同步当前交付来源');

    await act(() => session.resolve(Response.json({ ok: true, data: documents()['/api/v1/session'] })));
    expect(container.textContent).toContain('实时目标标题');
    const fieldValues = Array.from(container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea'))
      .map((field) => field.value);
    expect(fieldValues).toEqual(expect.arrayContaining(['实时服务-2', '实时输入-2', '实时范围-2']));
    expect(container.querySelector('[data-testid="active-draft-card"]')?.getAttribute('data-draft-id'))
      .toBe('matching-draft');
    expect(container.innerHTML).not.toMatch(/实时首项标题|实时服务-1|stale-draft|first-draft|foreign-draft|合成目标|签发新放行许可/);
    const earlierDraft = container.querySelector<HTMLButtonElement>(
      '[data-testid="draft-select-earlier-matching-draft"]',
    );
    expect(earlierDraft).not.toBeNull();
    await act(() => earlierDraft?.click());
    expect(container.querySelector('[data-testid="active-draft-card"]')?.getAttribute('data-draft-id'))
      .toBe('earlier-matching-draft');
    expect(fetchMock.mock.calls.map(([path, init]) => [path, init?.method]))
      .toEqual(apiPaths.map((path) => [path, 'GET']));
  });

  it('live 无同版稿件时仍显示目标表单，旧许可字段与旧稿均不带入', async () => {
    const data = documents();
    data['/api/v1/releases'].releases = [release(liveTarget, 1)];
    data['/api/v1/deliverables'].deliverables = [draft(liveTarget, 1, 9, 'stale-draft')];
    mockApi({}, data);
    await mount(targetQuery);
    expect(container.textContent).toContain('实时目标标题');
    expect(container.innerHTML).toContain('实时目标标题 · 内部核对服务');
    expect(container.textContent).toContain('当前依据版本暂无');
    expect(container.innerHTML).not.toMatch(/实时服务-1|stale-draft|active-draft-card/);
  });

  it('没有公开匹配或项目无权时均阻断，包括 live 可在合成集中命中的链接', async () => {
    mockApi({}, documents([liveFirst]));
    await mount(targetQuery);
    expectBlocked(container.innerHTML, '不存在或当前身份无权访问');

    mockApi({}, documents([liveFirst, liveTarget], [first.projectId]));
    await mount(firstQuery);
    await mount(targetQuery);
    expectBlocked(container.innerHTML, '不存在或当前身份无权访问');
  });

  it('live 当前源错版及重复命中均阻断', async () => {
    mockApi({}, documents([liveFirst, { ...liveTarget, evidenceVersion: 3 }]));
    await mount(targetQuery);
    expectBlocked(container.innerHTML, '依据版本已变更');

    mockApi({}, documents([liveFirst, liveTarget, { ...liveTarget, evidenceVersion: 3 }]));
    await mount(firstQuery);
    await mount(targetQuery);
    expectBlocked(container.innerHTML, '商机匹配不唯一');
  });

  it.each([
    [401, '不存在或当前身份无权访问'],
    [403, '不存在或当前身份无权访问'],
    [500, '交付来源访问失败'],
  ] as const)('读取返回 HTTP %i 后明确阻断', async (status, reason) => {
    mockApi({ '/api/v1/opportunities': Response.json({ ok: false }, { status }) });
    await mount(targetQuery);
    expectBlocked(container.innerHTML, reason);
    expect(container.innerHTML).not.toContain('实时首项标题');
  });

  it('网络失败或快照结构无法验证时阻断', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('synthetic network rejection'); }));
    await mount(targetQuery);
    expectBlocked(container.innerHTML, '交付来源访问失败');
    mockApi({ '/api/v1/deliverables': Response.json({ ok: true, data: {} }) });
    await mount(firstQuery);
    expectBlocked(container.innerHTML, '交付来源访问失败');
  });

  it('切换来源及目标即清空旧内容，迟到的旧响应不能覆盖目标', async () => {
    await mount(firstQuery, false);
    expect(container.querySelector('input')?.value).toBe('合成首项服务');
    const oldSession = deferred<Response>();
    mockApi({ '/api/v1/session': oldSession.promise });
    await mount(firstQuery);
    expectBlocked(container.innerHTML, '正在切换或同步当前交付来源');

    const newSession = deferred<Response>();
    mockApi({ '/api/v1/session': newSession.promise });
    await mount(targetQuery);
    expectBlocked(container.innerHTML, '正在切换或同步当前交付来源');
    await act(() => oldSession.resolve(Response.json({ ok: true, data: documents()['/api/v1/session'] })));
    expectBlocked(container.innerHTML, '正在切换或同步当前交付来源');

    await act(() => newSession.resolve(Response.json({ ok: true, data: documents()['/api/v1/session'] })));
    expect(container.textContent).toContain('实时目标标题');
    expect(container.textContent).not.toContain('实时首项标题');
  });

  it('同一页面失去 live 会话后保持阻断，合成同名目标不能接管', async () => {
    mockApi();
    await mount(targetQuery);
    expect(container.textContent).toContain('实时目标标题');
    await mount(targetQuery, false);
    expectBlocked(container.innerHTML, '不存在或当前身份无权访问');
    expect(container.textContent).not.toContain('实时目标标题');
  });

  it('收到撤权事件后擦除已显示对象，并阻断尚在途的快照', async () => {
    mockApi();
    await mount(targetQuery);
    expect(container.textContent).toContain('实时目标标题');
    await act(() => defaultScopedCache.clearAllOnRevocation());
    expectBlocked(container.innerHTML, '不存在或当前身份无权访问');
    expect(container.textContent).not.toContain('实时目标标题');

    const session = deferred<Response>();
    mockApi({ '/api/v1/session': session.promise });
    await mount(firstQuery);
    await act(() => defaultScopedCache.clearAllOnRevocation());
    await act(() => session.resolve(Response.json({ ok: true, data: documents()['/api/v1/session'] })));
    expectBlocked(container.innerHTML, '不存在或当前身份无权访问');
    expect(container.textContent).not.toContain('实时首项标题');
  });
});
