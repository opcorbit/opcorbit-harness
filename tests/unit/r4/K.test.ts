import { describe, expect, it } from 'vitest';
import {
  applyClarifyingAnswerUiState,
  applyMidTaskBranchUiAction,
  createInitialMultiTurnUiState,
  type MultiTurnUiState,
} from '@features/assignment/model';

const currentOptionId = 'opt_latest_v2';

function createWaitingState(): MultiTurnUiState {
  return {
    ...createInitialMultiTurnUiState('opp_alpha_001'),
    lifecycleStatus: 'waiting_human',
  };
}

function expectUnchangedAnswer(
  state: MultiTurnUiState,
  optionId: string | null,
  answerText: string,
) {
  const before = structuredClone(state);

  expect(applyClarifyingAnswerUiState(state, optionId, answerText)).toBe(state);
  expect(state).toEqual(before);
}

describe('US-080 local clarification answer', () => {
  it.each<[string | null, string]>([
    ['another-question-option', ''],
    ['another-question-option', 'Valid text cannot rescue a foreign option'],
    [' opt_latest_v2 ', ''],
    [' ', ''],
    [null, ' \t\n\u3000'],
    ['', ' \t\n'],
  ])('rejects option %j with answer %j', (optionId, answerText) => {
    const state = createWaitingState();

    expectUnchangedAnswer(state, optionId, answerText);
  });

  it.each<[string, (state: MultiTurnUiState) => MultiTurnUiState]>([
    ['completed', (state) => ({ ...state, lifecycleStatus: 'completed' })],
    [
      'stop requested',
      (state) => applyMidTaskBranchUiAction(state, 'request_stop'),
    ],
    [
      'stop confirmed',
      (state) => applyMidTaskBranchUiAction(state, 'confirm_stop'),
    ],
    [
      'group cancelled',
      (state) => applyMidTaskBranchUiAction(state, 'cancel_group'),
    ],
    ['stop confirmed flag', (state) => ({ ...state, stopConfirmed: true })],
  ])('keeps the whole state when a valid answer arrives after %s', (_, finish) => {
    const state = finish(createWaitingState());

    expect(state.clarifyingQuestion.status).toBe('open');
    expectUnchangedAnswer(state, currentOptionId, 'Late answer');
  });

  it('records a current option and resumes the waiting item', () => {
    const state = createWaitingState();
    const next = applyClarifyingAnswerUiState(state, currentOptionId, '  \n');

    expect(next).toEqual({
      ...state,
      lifecycleStatus: 'active',
      clarifyingQuestion: {
        ...state.clarifyingQuestion,
        status: 'answered',
        selectedOptionId: currentOptionId,
        answerText: null,
        answeredAt: expect.any(String),
        paidCallsTriggered: 0,
      },
      overrideNotice: expect.any(String),
    });
    expect(state.lifecycleStatus).toBe('waiting_human');
    expect(state.clarifyingQuestion.status).toBe('open');
    expect(next.branches).toBe(state.branches);
  });

  it('rejects whitespace-only answers when the question offers no options', () => {
    const waiting = createWaitingState();
    const state: MultiTurnUiState = {
      ...waiting,
      clarifyingQuestion: { ...waiting.clarifyingQuestion, options: [] },
    };

    expectUnchangedAnswer(state, null, ' \t');
  });

  it.each([null, ''])('accepts text alone with absent option %j', (optionId) => {
    const waiting = createWaitingState();
    const state: MultiTurnUiState = {
      ...waiting,
      clarifyingQuestion: { ...waiting.clarifyingQuestion, options: [] },
    };
    const next = applyClarifyingAnswerUiState(
      state,
      optionId,
      '  Use the evidence. \n',
    );

    expect(next).toMatchObject({
      lifecycleStatus: 'active',
      clarifyingQuestion: {
        status: 'answered',
        selectedOptionId: null,
        answerText: 'Use the evidence.',
        paidCallsTriggered: 0,
      },
    });
  });

  it('records both the option and its note when the thread is already active', () => {
    const state = createInitialMultiTurnUiState('opp_alpha_001');

    const next = applyClarifyingAnswerUiState(
      state,
      currentOptionId,
      '  Use this version. ',
    );

    expect(next).toMatchObject({
      lifecycleStatus: 'active',
      clarifyingQuestion: {
        status: 'answered',
        selectedOptionId: currentOptionId,
        answerText: 'Use this version.',
        paidCallsTriggered: 0,
      },
    });
  });

  it('keeps the first answer, timestamp and state on repeat submissions', () => {
    const state = createWaitingState();
    const answered = applyClarifyingAnswerUiState(state, currentOptionId, 'First');
    const firstAnswer = { ...answered.clarifyingQuestion };

    expect(applyClarifyingAnswerUiState(answered, currentOptionId, 'First')).toBe(answered);
    expect(applyClarifyingAnswerUiState(answered, null, 'Second')).toBe(answered);
    expect(answered.clarifyingQuestion).toEqual(firstAnswer);
  });
});
