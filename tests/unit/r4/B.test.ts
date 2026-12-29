import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { opcorbitFetch } from '@/client-runtime';
import {
  OpportunityDetailView,
  type OpportunityDetailViewProps,
} from '@features/opportunity/OpportunityDetailView';
import {
  resolveOpportunityById,
  type OpportunityDetailModel,
} from '@features/opportunity/model';
import { loadSyntheticFixtures } from '@fixtures/v1/opportunities';

vi.mock('@/client-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/client-runtime')>()),
  opcorbitFetch: vi.fn(),
}));

const fixtures = loadSyntheticFixtures();
const request = vi.mocked(opcorbitFetch);
const offlineDom = process.env.R4B_HAPPY_DOM;
const prepButtonId = 'release-prep-submit-btn';

function syntheticDetail(overrides: Partial<OpportunityDetailModel> = {}) {
  const lookup = resolveOpportunityById(fixtures, 'opp_alpha_001');
  if (!lookup.found) throw new Error('Synthetic opportunity A is missing');
  return {
    ...lookup.detail,
    evidenceVersion: 7,
    threeFieldChecklist: lookup.detail.threeFieldChecklist.map((item) => ({
      ...item,
      selected: true,
    })),
    missingEvidence: lookup.detail.missingEvidence.map((item) => ({
      ...item,
      supplemented: true,
    })),
    ...overrides,
  };
}

function viewProps(detail: OpportunityDetailModel): OpportunityDetailViewProps {
  return {
    requestedId: detail.opportunityId,
    lookup: { found: true, detail },
  };
}

function renderInitial(detail = syntheticDetail()) {
  return renderToStaticMarkup(
    createElement(OpportunityDetailView, viewProps(detail)),
  );
}

function renderedPrepButton(html: string) {
  return html.match(/<button\b[^>]*data-testid="release-prep-submit-btn"[^>]*>/)?.[0];
}

describe('R4B initial render without a DOM dependency', () => {
  it('has no handoff link even when all three fields are already selected', () => {
    const html = renderInitial();
    expect(html).not.toMatch(/href="\/deliverables(?:[?"#])/);
    expect(renderedPrepButton(html)).toBeDefined();
  });

  it('disables preparation when required evidence is missing', () => {
    const detail = syntheticDetail({
      missingEvidence: [{
        itemKey: 'synthetic_gap',
        description: '合成缺证',
        blocksStage04Release: true,
        supplemented: false,
      }],
    });
    const html = renderInitial(detail);
    expect(renderedPrepButton(html)).toMatch(/\sdisabled(?:[\s=>])/);
    expect(html).not.toMatch(/href="\/deliverables(?:[?"#])/);
  });

  it('disables preparation for a fractional evidence version', () => {
    const html = renderInitial(syntheticDetail({ evidenceVersion: 1.5 }));
    expect(renderedPrepButton(html)).toMatch(/\sdisabled(?:[\s=>])/);
    expect(html).not.toMatch(/href="\/deliverables(?:[?"#])/);
  });
});

// Opt in with an absolute path to a temporary happy-dom/lib/index.js.
describe.skipIf(!offlineDom)('R4B mounted opportunity handoff', () => {
  let window: Window & typeof globalThis;
  let container: HTMLDivElement;
  let root: Root | undefined;

  beforeEach(async () => {
    const { Window: OfflineWindow } = await import(offlineDom!);
    window = new OfflineWindow({
      url: 'https://r4b.invalid/',
      settings: {
        disableJavaScriptEvaluation: true,
        disableJavaScriptFileLoading: true,
        disableCSSFileLoading: true,
        disableIframePageLoading: true,
        disableComputedStyleRendering: true,
      },
    });
    vi.stubGlobal('window', window);
    vi.stubGlobal('self', window);
    vi.stubGlobal('document', window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network request'); }));
    request.mockReset().mockRejectedValue(new Error('Synthetic offline response'));
    const { createRoot } = await import('react-dom/client');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    vi.unstubAllGlobals();
  });

  async function render(props = viewProps(syntheticDetail())) {
    await act(async () => root?.render(createElement(OpportunityDetailView, props)));
  }

  function byTestId<T extends HTMLElement>(id: string): T {
    const element = container.querySelector<T>(`[data-testid="${id}"]`);
    if (!element) throw new Error(`Missing element: ${id}`);
    return element;
  }

  const prepButton = () => byTestId<HTMLButtonElement>(prepButtonId);
  const links = () => Array.from(
    container.querySelectorAll<HTMLAnchorElement>('a[href^="/deliverables"]'),
  );
  const receipt = () => byTestId('release-prep-receipt').textContent;
  const click = (element: HTMLElement) => act(async () => element.click());

  function expectHandoff(id: string, version: number) {
    expect(links()).toHaveLength(1);
    expect(links()[0]?.textContent).toMatch(/前往.*交付物/);
    expect(links()[0]?.getAttribute('href')).toBe(
      `/deliverables?opportunityId=${encodeURIComponent(id)}&evidenceVersion=${version}`,
    );
  }

  function setField(
    field: HTMLInputElement | HTMLTextAreaElement,
    value: string,
  ) {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!
      .set!.call(field, value);
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
  }

  it('offers an explicit drill link only after preparation, with exactly the encoded ID and integer version', async () => {
    // Exercise characters beyond the original synthetic ID union at the UI boundary.
    const id = '合成/商机?&=#+' as OpportunityDetailModel['opportunityId'];
    await render(viewProps(syntheticDetail({ opportunityId: id })));
    expect(links()).toHaveLength(0);
    await click(prepButton());
    expectHandoff(id, 7);
    expect(receipt()).toMatch(/离线演练.*本地.*v7/);
    expect(request).not.toHaveBeenCalled();
  });

  it('labels live data as formal while preparation stays local and sends no write', async () => {
    const detail = syntheticDetail();
    request.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { ok: true, data: {
        opportunityId: detail.opportunityId, evidenceVersion: 9, policyEpoch: 1,
      } },
    });
    await render({ ...viewProps(detail), hasLiveSession: true });
    expect(request).toHaveBeenCalledTimes(1);
    expect(links()).toHaveLength(0);
    await click(prepButton());
    expectHandoff(detail.opportunityId, 9);
    expect(receipt()).toMatch(/正式.*本地.*v9/);
    expect(receipt()).toMatch(/草稿.*批准/);
    expect(receipt()).not.toMatch(/离线演练|已生成|已创建|已批准/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('invalidates preparation when authoritative hydration changes the version', async () => {
    const detail = syntheticDetail();
    type Result = Awaited<ReturnType<typeof opcorbitFetch>>;
    let respond!: (reply: Result) => void;
    request.mockReturnValueOnce(new Promise<Result>((resolve) => { respond = resolve; }));
    await render({ ...viewProps(detail), hasLiveSession: true });
    await click(prepButton());
    expectHandoff(detail.opportunityId, 7);

    await act(async () => respond({
      ok: true,
      status: 200,
      data: { ok: true, data: {
        opportunityId: detail.opportunityId, evidenceVersion: 8, policyEpoch: 1,
      } },
    }));
    expect(links()).toHaveLength(0);
    expect(container.querySelector('[data-testid="release-prep-receipt"]')).toBeNull();
    await click(prepButton());
    expectHandoff(detail.opportunityId, 8);
  });

  it('requires a new preparation after unchecking and rechecking a field', async () => {
    const detail = syntheticDetail();
    await render(viewProps(detail));
    await click(prepButton());
    expectHandoff(detail.opportunityId, 7);

    const checkbox = byTestId('release-field-serviceName')
      .querySelector<HTMLInputElement>('input')!;
    await click(checkbox);
    expect(checkbox.checked).toBe(false);
    expect(prepButton().disabled).toBe(true);
    await click(prepButton());
    expect(links()).toHaveLength(0);

    await click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(prepButton().disabled).toBe(false);
    expect(links()).toHaveLength(0);
    await click(prepButton());
    expectHandoff(detail.opportunityId, 7);
  });

  it('blocks preparation with missing required evidence even when all fields are selected', async () => {
    const detail = syntheticDetail({
      missingEvidence: [{
        itemKey: 'synthetic_gap',
        description: '合成缺证',
        blocksStage04Release: true,
        supplemented: false,
      }],
    });
    await render(viewProps(detail));
    expect(prepButton().disabled).toBe(true);
    await click(prepButton());
    expect(links()).toHaveLength(0);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'blocks an invalid evidence version %s',
    async (evidenceVersion) => {
      await render(viewProps(syntheticDetail({ evidenceVersion })));
      expect(prepButton().disabled).toBe(true);
      await click(prepButton());
      expect(links()).toHaveLength(0);
    },
  );

  it('clears the handoff after supplementing live data offline and uses the new drill version on re-prep', async () => {
    const detail = syntheticDetail({ dataSource: 'live_server' });
    await render(viewProps(detail));
    await click(prepButton());
    expectHandoff(detail.opportunityId, 7);
    expect(receipt()).toMatch(/正式/);

    const form = byTestId<HTMLFormElement>('evidence-supplement-form');
    await act(async () => {
      setField(byTestId<HTMLInputElement>('supplement-title-input'), '合成来源');
      setField(byTestId<HTMLTextAreaElement>('supplement-excerpt-input'), '合成补证摘录');
      form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('离线演练换版至 v8');
    expect(links()).toHaveLength(0);
    await click(prepButton());
    expectHandoff(detail.opportunityId, 8);
    expect(receipt()).toMatch(/离线演练.*本地.*v8/);
  });

  it('removes the link and local receipt on revocation and blocks re-preparation', async () => {
    const detail = syntheticDetail();
    await render(viewProps(detail));
    await click(prepButton());
    expectHandoff(detail.opportunityId, 7);

    await click(byTestId('opportunity-simulate-revoke-btn'));
    expect(prepButton().disabled).toBe(true);
    await click(prepButton());
    expect(links()).toHaveLength(0);
    expect(container.querySelector('[data-testid="release-prep-receipt"]')).toBeNull();
  });

  it('does not carry a prepared link over to a different opportunity', async () => {
    const first = syntheticDetail();
    const second = syntheticDetail({ opportunityId: 'opp_beta_002' });
    await render(viewProps(first));
    await click(prepButton());
    expectHandoff(first.opportunityId, 7);
    await render(viewProps(second));
    expect(links()).toHaveLength(0);
    await click(prepButton());
    expectHandoff(second.opportunityId, 7);
  });
});
