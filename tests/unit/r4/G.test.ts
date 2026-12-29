import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MultiTurnControls,
  type MultiTurnControlsProps,
} from '@features/assignment/MultiTurnControls';
import {
  createInitialDraftSelection,
  createInitialMultiTurnUiState,
  type ClarifyingQuestionUiItem,
} from '@features/assignment/model';

function options(...ids: string[]): ClarifyingQuestionUiItem['options'] {
  return ids.map((optionId) => ({ optionId, label: optionId, impactSummary: '合成影响' }));
}

function createProps(): MultiTurnControlsProps {
  const state = createInitialMultiTurnUiState('opp_alpha_001');
  return {
    draft: createInitialDraftSelection(),
    messages: [],
    state: {
      ...state,
      clarifyingQuestion: {
        ...state.clarifyingQuestion,
        questionId: 'synthetic-question-a',
        workItemId: 'synthetic-work-item-a',
        options: options('first', 'second'),
      },
    },
    revoked: false,
    onToggleCitation: vi.fn(),
    onStartBlankConversation: vi.fn(),
    onPauseForHuman: vi.fn(),
    onReopenPreservingOld: vi.fn(),
    onSelectViewingVersion: vi.fn(),
    onSubmitClarifyingAnswer: vi.fn(),
    onConvertToWorkItem: vi.fn(),
    onMidTaskAction: vi.fn(),
  };
}

function renderReply(question: Partial<ClarifyingQuestionUiItem> = {}, revoked = false) {
  const props = createProps();
  return renderToStaticMarkup(
    createElement(MultiTurnControls, {
      ...props,
      state: {
        ...props.state,
        clarifyingQuestion: { ...props.state.clarifyingQuestion, ...question },
      },
      revoked,
    }),
  );
}

function renderedControl(markup: string, testId: string) {
  const tag = markup.match(
    new RegExp(`<(?:button|input)\\b[^>]*\\sdata-testid="${testId}"[^>]*>`),
  )?.[0];
  if (!tag) throw new Error(`Missing rendered control: ${testId}`);
  return tag;
}

describe('US-080 clarifying reply default rendering', () => {
  it('disables submitting an open question with no options and empty text', () => {
    const markup = renderReply({ options: [] });

    expect(renderedControl(markup, 'clarify-submit-btn')).toContain(' disabled=""');
    expect(renderedControl(markup, 'clarify-freetext-input')).not.toContain(' disabled=""');
  });

  it('checks the first current option and permits an option-only reply', () => {
    const markup = renderReply({ options: options('current-first', 'current-second') });

    expect(renderedControl(markup, 'clarify-option-current-first')).toContain(' aria-checked="true"');
    expect(renderedControl(markup, 'clarify-option-current-second')).toContain(' aria-checked="false"');
    expect(renderedControl(markup, 'clarify-submit-btn')).not.toContain(' disabled=""');
  });

  it('renders revoked replies disabled and without a selected option', () => {
    const markup = renderReply({}, true);

    expect(renderedControl(markup, 'clarify-submit-btn')).toContain(' disabled=""');
    expect(renderedControl(markup, 'clarify-freetext-input')).toContain(' disabled=""');
    expect(renderedControl(markup, 'clarify-option-first')).toContain(' aria-checked="false"');
  });

  it('renders answered replies disabled even with a current option', () => {
    const markup = renderReply({ status: 'answered' });

    expect(renderedControl(markup, 'clarify-submit-btn')).toContain(' disabled=""');
    expect(renderedControl(markup, 'clarify-option-first')).toContain(' disabled=""');
  });
});

// The default Node run executes the rendering tests above. Mounting these
// interactions requires a DOM environment.
describe.skipIf(typeof document === 'undefined')('US-080 clarifying reply UI', () => {
  let container: HTMLDivElement;
  let root: Root;
  let props: MultiTurnControlsProps;
  const submitAnswer = vi.fn<MultiTurnControlsProps['onSubmitClarifyingAnswer']>();

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    submitAnswer.mockClear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    props = { ...createProps(), onSubmitClarifyingAnswer: submitAnswer };
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function render(question: Partial<ClarifyingQuestionUiItem> = {}, revoked = false) {
    props = {
      ...props,
      state: {
        ...props.state,
        clarifyingQuestion: { ...props.state.clarifyingQuestion, ...question },
      },
      revoked,
    };
    act(() => root.render(createElement(MultiTurnControls, props)));
  }

  function control<T extends HTMLElement>(testId: string): T {
    const element = container.querySelector<T>(`[data-testid="${testId}"]`);
    if (!element) throw new Error(`Missing rendered control: ${testId}`);
    return element;
  }

  const input = () => control<HTMLInputElement>('clarify-freetext-input');
  const submit = () => control<HTMLButtonElement>('clarify-submit-btn');
  const option = (id: string) => control<HTMLButtonElement>(`clarify-option-${id}`);

  function click(button: HTMLButtonElement) {
    act(() => button.click());
  }

  function typeReply(text: string) {
    const field = input();
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!valueSetter) throw new Error('Missing native input value setter');
    act(() => {
      valueSetter.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function expectSelected(id: string | null) {
    const selected = container.querySelectorAll('[role="radio"][aria-checked="true"]');
    const testIds = Array.from(selected, (element) => element.getAttribute('data-testid'));
    expect(testIds).toEqual(id === null ? [] : [`clarify-option-${id}`]);
  }

  it.each(['questionId', 'workItemId'] as const)(
    'resets the reply when only %s changes, even if the old option still exists',
    (identityField) => {
      render();
      expectSelected('first');
      click(option('second'));
      typeReply('旧回复');
      expectSelected('second');
      expect(input().value).toBe('旧回复');

      render({ [identityField]: 'synthetic-target-b', options: options('new-default', 'second') });

      expect(input().value).toBe('');
      expectSelected('new-default');
      click(submit());
      expect(submitAnswer.mock.calls).toEqual([['new-default', '']]);
    },
  );

  it('keeps a same-question draft across new props and option reordering', () => {
    render();
    click(option('second'));
    typeReply('保留草稿');

    render({ prompt: '同题重绘', options: options('new-first', 'first', 'second') });

    expect(input().value).toBe('保留草稿');
    expectSelected('second');
    click(submit());
    expect(submitAnswer.mock.calls).toEqual([['second', '保留草稿']]);
    expect(input().value).toBe('');
  });

  it('invalidates a removed selection and does not resurrect it when it returns', () => {
    render();
    click(option('second'));
    typeReply('保留文字');

    render({ options: options('replacement') });
    expectSelected('replacement');
    expect(input().value).toBe('保留文字');
    click(submit());
    expect(submitAnswer.mock.calls).toEqual([['replacement', '保留文字']]);

    render({ options: options('replacement', 'second') });
    expectSelected('replacement');
    click(submit());
    expect(submitAnswer.mock.calls).toEqual([
      ['replacement', '保留文字'],
      ['replacement', ''],
    ]);
  });

  it('clears a draft on revocation and starts fresh after access returns', () => {
    render();
    click(option('second'));
    typeReply('撤权前的草稿');

    render({}, true);
    expect(input().value).toBe('');
    expectSelected(null);
    expect(input().disabled).toBe(true);
    expect(option('second').disabled).toBe(true);
    expect(submit().disabled).toBe(true);
    click(submit());
    expect(submitAnswer).not.toHaveBeenCalled();

    render();
    expect(input().value).toBe('');
    expectSelected('first');
    click(submit());
    expect(submitAnswer.mock.calls).toEqual([['first', '']]);
  });

  it('blocks empty and whitespace-only replies when no option is available', () => {
    render({ options: [] });
    expectSelected(null);
    expect(submit().disabled).toBe(true);
    click(submit());

    typeReply(' \t　 ');
    expect(submit().disabled).toBe(true);
    click(submit());
    expect(submitAnswer).not.toHaveBeenCalled();

    render({ options: options('now-available') });
    expectSelected('now-available');
    expect(submit().disabled).toBe(false);
    click(submit());
    expect(submitAnswer.mock.calls).toEqual([['now-available', ' \t　 ']]);
  });

  it('submits free text with a null option after all options are removed', () => {
    render();
    click(option('second'));
    typeReply('只提交文字');

    render({ options: [] });
    expectSelected(null);
    expect(submit().disabled).toBe(false);
    click(submit());
    expect(submitAnswer.mock.calls).toEqual([[null, '只提交文字']]);
    expect(submit().disabled).toBe(true);
  });

  it('blocks interaction with an answered question', () => {
    render({ status: 'answered' });
    expect(input().disabled).toBe(true);
    expect(option('first').disabled).toBe(true);
    expect(submit().disabled).toBe(true);
    click(submit());
    expect(submitAnswer).not.toHaveBeenCalled();
  });
});
