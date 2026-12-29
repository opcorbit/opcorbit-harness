import { setImmediate } from 'node:timers/promises';
import { Children, isValidElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminConsole } from '@features/administration/AdminConsole';
import type { AdminInitialData } from '@features/administration/model';
import {
  AgentLifecycleService,
  InMemoryAgentRepository,
  type NaturalLanguageBotDraft,
} from '@/domain/agents';

const hooks = vi.hoisted(() => {
  const slots: { value: unknown }[] = [];
  let position = 0;

  function slot(initialize: () => unknown) {
    const index = position++;
    return slots[index] ?? (slots[index] = { value: initialize() });
  }

  return {
    reset() {
      slots.length = 0;
      position = 0;
    },
    beginRender() {
      position = 0;
    },
    useState<T>(initial: T | (() => T)) {
      const state = slot(() => typeof initial === 'function' ? (initial as () => T)() : initial);
      const setState = (update: T | ((previous: T) => T)) => {
        state.value = typeof update === 'function'
          ? (update as (previous: T) => T)(state.value as T)
          : update;
      };
      return [state.value as T, setState] as const;
    },
    useRef<T>(initial: T) {
      return slot(() => ({ current: initial })).value as { current: T };
    },
  };
});

// Retain React's element construction and drive the component's event handlers.
// Render explicitly so a handler captured before a state update can be invoked.
vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: hooks.useState,
  useRef: hooks.useRef,
  useMemo: <T,>(compute: () => T) => compute(),
  useEffect: () => undefined,
}));

const initialData: AdminInitialData = {
  tenantId: 'ten_synth_h',
  tenantDisplayName: '合成团队',
  actorId: 'actor_synth_h',
  allowedProjects: [{ projectId: 'proj_synth_h', label: '合成项目' }],
  bots: [],
  templates: [],
  channels: [],
};

const rawPrompt = '整理合成培训笔记，生成三道复习题';
const changedPrompt = '从合成会议纪要提取待办';

type GenerateBody = {
  action: 'draft_natural_language';
  projectId: string;
  naturalLanguagePrompt: string;
};

type ConfirmBody = {
  action: 'confirm_natural_language_draft';
  draft: NaturalLanguageBotDraft;
  displayName: string;
  systemPrompt: string;
  outputFormat: string;
};

type FormProps = {
  'data-testid'?: string;
  children?: ReactNode;
  value?: string;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
};

function pendingRequest<T>(body: T) {
  return { body, ...Promise.withResolvers<Response>() };
}

let generations: ReturnType<typeof pendingRequest<GenerateBody>>[];
let confirmations: ReturnType<typeof pendingRequest<ConfirmBody>>[];
let service: AgentLifecycleService;
let hasLiveSession: boolean;
let view: ReactNode;

function render() {
  hooks.beginRender();
  view = AdminConsole({ initialData, hasLiveSession });
}

function find(id: string, node: ReactNode = view): FormProps | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<FormProps>(child)) continue;
    if (child.props['data-testid'] === id) return child.props;
    if (child.props.children != null) {
      const match = find(id, child.props.children);
      if (match) return match;
    }
  }
}

function field(id: string) {
  const props = find(id);
  if (!props) throw new Error(`Missing rendered element: ${id}`);
  return props;
}

function click(id: string) {
  field(id).onClick!();
  render();
}

function edit(id: string, value: string) {
  field(id).onChange!({ target: { value } });
  render();
}

function openDraftForm(live = true) {
  hasLiveSession = live;
  render();
  click('admin-tab-templates');
  edit('nl-prompt-input', rawPrompt);
}

function generate() {
  click('nl-generate-draft-btn');
  return generations.at(-1)!;
}

async function settle() {
  // Mock responses have in-memory bodies. Let the promise continuations complete.
  await setImmediate();
  render();
}

async function resolveDraft(request: ReturnType<typeof generate>, draftId: string) {
  const draft = {
    ...service.draftBotFromNaturalLanguage({
      tenantId: initialData.tenantId,
      projectId: request.body.projectId,
      createdByActorId: initialData.actorId,
      naturalLanguagePrompt: request.body.naturalLanguagePrompt,
    }),
    draftId,
    suggestedDisplayName: draftId,
  };
  request.resolve(Response.json({ ok: true, data: { draft } }));
  await settle();
  return draft;
}

async function resolveConfirmation(request: ReturnType<typeof pendingRequest<ConfirmBody>>) {
  const bot = await service.confirmNaturalLanguageDraft({
    ...request.body,
    confirmedByActorId: initialData.actorId,
  });
  request.resolve(Response.json({ ok: true, data: { bot } }));
  await settle();
}

function expectNoPreview() {
  expect(find('nl-draft-preview')).toBeUndefined();
  expect(find('nl-confirm-save-btn')).toBeUndefined();
}

beforeEach(() => {
  hooks.reset();
  generations = [];
  confirmations = [];
  service = new AgentLifecycleService(new InMemoryAgentRepository());
  vi.stubGlobal('fetch', vi.fn((path: string, init?: RequestInit) => {
    if (path !== '/api/v1/agents' || init?.method !== 'POST' || typeof init.body !== 'string') {
      throw new Error(`Unexpected request: ${path}`);
    }
    const body = JSON.parse(init.body) as GenerateBody | ConfirmBody;
    switch (body.action) {
      case 'draft_natural_language': {
        const request = pendingRequest(body);
        generations.push(request);
        return request.promise;
      }
      case 'confirm_natural_language_draft': {
        const request = pendingRequest(body);
        confirmations.push(request);
        return request.promise;
      }
      default:
        throw new Error('Unexpected agent action');
    }
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('natural-language assistant draft UI in Node', () => {
  it('invalidates an edited draft and blocks its old confirmation in the same interaction', async () => {
    openDraftForm();
    await resolveDraft(generate(), 'drf_synth_original');
    edit('nl-edit-prompt-input', '改为五道题，每题附答案');
    const oldConfirm = field('nl-confirm-save-btn').onClick!;

    field('nl-prompt-input').onChange!({ target: { value: rawPrompt + ' ' } });
    oldConfirm();
    render();

    expect(confirmations).toHaveLength(0);
    expectNoPreview();
    expect(find('admin-feedback-banner')).toBeUndefined();
    edit('nl-prompt-input', rawPrompt);
    expectNoPreview();
  });

  it.each([false, true])(
    'ignores a pending result after the raw prompt changes (restored: %s)',
    async (restorePrompt) => {
      openDraftForm();
      const original = generate();
      expect(original.body.naturalLanguagePrompt).toBe(rawPrompt);
      edit('nl-prompt-input', changedPrompt);
      if (restorePrompt) edit('nl-prompt-input', rawPrompt);

      await resolveDraft(original, 'drf_synth_late');

      expectNoPreview();
      expect(find('admin-feedback-banner')).toBeUndefined();
      expect(confirmations).toHaveLength(0);
    },
  );

  it('waits for the latest generation even when the earlier one finishes first', async () => {
    openDraftForm();
    const first = generate();
    const latest = generate();
    expect(generations).toHaveLength(2);
    expect(first.body).toEqual(latest.body);

    await resolveDraft(first, 'drf_synth_old');
    expectNoPreview();
    await resolveDraft(latest, 'drf_synth_current');
    expect(field('nl-edit-name-input').value).toBe('drf_synth_current');
  });

  it('keeps the current failure visible after an obsolete success', async () => {
    openDraftForm();
    const first = generate();
    generate().reject(new Error('合成当前生成错误'));
    await settle();
    expect(find('admin-error-banner')).toBeDefined();

    await resolveDraft(first, 'drf_synth_old');

    expectNoPreview();
    expect(find('admin-error-banner')).toBeDefined();
  });

  it('preserves the latest preview and manual edits when an earlier success arrives last', async () => {
    openDraftForm();
    const first = generate();
    await resolveDraft(generate(), 'drf_synth_current');
    edit('nl-edit-name-input', '合成助手新名称');

    await resolveDraft(first, 'drf_synth_old');

    expect(field('nl-edit-name-input').value).toBe('合成助手新名称');
  });

  it.each(['http', 'rejection'] as const)(
    'suppresses an obsolete %s error after the latest preview is ready',
    async (kind) => {
      openDraftForm();
      const first = generate();
      await resolveDraft(generate(), 'drf_synth_current');

      if (kind === 'http') first.resolve(Response.json({}, { status: 503 }));
      else first.reject(new Error('合成过期错误'));
      await settle();

      expect(find('admin-error-banner')).toBeUndefined();
      expect(field('nl-edit-name-input').value).toBe('drf_synth_current');
    },
  );

  it('leaves the newer draft open when a previously submitted save completes', async () => {
    openDraftForm();
    await resolveDraft(generate(), 'drf_synth_original');
    click('nl-confirm-save-btn');
    expect(confirmations).toHaveLength(1);
    edit('nl-prompt-input', changedPrompt);
    const latest = generate();
    expect(latest.body.naturalLanguagePrompt).toBe(changedPrompt);
    await resolveDraft(latest, 'drf_synth_current');

    await resolveConfirmation(confirmations[0]!);

    expect(field('nl-edit-name-input').value).toBe('drf_synth_current');
    expect(field('kpi-total-bots').children).toBe(1);
  });

  it('saves the current draft with all edited values only after explicit confirmation', async () => {
    openDraftForm();
    const draft = await resolveDraft(generate(), 'drf_synth_current');
    edit('nl-edit-name-input', '合成复习助手');
    edit('nl-edit-prompt-input', '整理五道复习题，每题附参考答案');
    edit('nl-edit-output-input', '题目、答案、要点');
    expect(confirmations).toHaveLength(0);
    expect(field('kpi-total-bots').children).toBe(0);

    click('nl-confirm-save-btn');

    expect(confirmations.map(({ body }) => body)).toEqual([{
      action: 'confirm_natural_language_draft',
      draft,
      displayName: '合成复习助手',
      systemPrompt: '整理五道复习题，每题附参考答案',
      outputFormat: '题目、答案、要点',
    }]);
    await resolveConfirmation(confirmations[0]!);
    expectNoPreview();
    expect(field('kpi-total-bots').children).toBe(1);
    expect(find('admin-panel-create')).toBeUndefined();
  });

  it('generates and confirms an edited local draft without calling the transport', async () => {
    openDraftForm(false);
    click('nl-generate-draft-btn');
    expect(field('nl-edit-name-input').value).toBe('培训复习题整理助手');
    edit('nl-edit-name-input', '合成离线助手');
    click('nl-confirm-save-btn');
    await settle();

    expectNoPreview();
    expect(field('kpi-total-bots').children).toBe(1);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
});
