import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkboardView } from '@features/workboard/WorkboardView';
import { applyResponsibleManualClose } from '@features/workboard/model';

const hooks = vi.hoisted(() => ({ values: [] as unknown[], index: 0 }));

// Keep the component's own render and event handlers runnable in Vitest's Node environment.
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useEffect: () => undefined,
  useRef: (initial: unknown) => {
    const index = hooks.index++;
    hooks.values[index] ??= { current: initial };
    return hooks.values[index];
  },
  useState: (initial: unknown) => {
    const index = hooks.index++;
    if (!(index in hooks.values)) {
      hooks.values[index] = typeof initial === 'function' ? initial() : initial;
    }
    return [
      hooks.values[index],
      (next: unknown) => {
        hooks.values[index] = typeof next === 'function' ? next(hooks.values[index]) : next;
      },
    ];
  },
}));

vi.mock('@features/workboard/model', { spy: true });

type ElementProps = {
  children?: ReactNode;
  'data-testid'?: string;
  role?: string;
  value?: string;
  onClick?: (event: { currentTarget: { focus: () => void } }) => void;
  onChange?: (event: { target: { value: string } }) => void;
};

const dialog = 'manual-close-modal';
const amount = 'manual-close-upper-bound-input';
const error = 'manual-close-error';
const confirm = 'manual-close-confirm-btn';
const riskNote = 'manual-close-risk-note';

function findElement(node: ReactNode, testId: string): ReactElement<ElementProps> | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<ElementProps>(child)) continue;
    if (child.props['data-testid'] === testId) return child;
    const match = findElement(child.props.children, testId);
    if (match) return match;
  }
}

function find(testId: string) {
  hooks.index = 0;
  return findElement(WorkboardView(), testId);
}

function props(testId: string) {
  const element = find(testId);
  if (!element) throw new Error(`Missing Workboard element: ${testId}`);
  return element.props;
}

function click(testId: string) {
  const handler = props(testId).onClick;
  if (!handler) throw new Error(`Missing click handler: ${testId}`);
  handler({ currentTarget: { focus: vi.fn() } });
}

function edit(testId: string, value: string) {
  const handler = props(testId).onChange;
  if (!handler) throw new Error(`Missing change handler: ${testId}`);
  handler({ target: { value } });
}

describe('US-072 local manual close amount', () => {
  beforeEach(() => {
    hooks.values.length = 0;
    vi.mocked(applyResponsibleManualClose).mockClear();
    vi.stubGlobal('requestAnimationFrame', vi.fn());
    click('open-manual-close-node_branch_03');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    '', ' \t ', ' 1.20 ', '-1', '-0', '+1', '1e2', '0x10',
    '0.001', '1.230', '1.', '.', '1,20', '90071992547409.92', '90071992547410',
  ])(
    'rejects %j and keeps the form open for editing',
    (raw) => {
      edit(amount, raw);
      click(confirm);
      expect(applyResponsibleManualClose).not.toHaveBeenCalled();
      expect(find(dialog)).toBeDefined();
      expect(props(amount).value).toBe(raw);
      expect(props(error)).toMatchObject({
        role: 'alert',
        children: { props: { children: expect.stringMatching(/\S/) } },
      });
    },
  );

  it.each([
    { raw: '0', cents: 0 },
    { raw: '0.00', cents: 0 },
    { raw: '18', cents: 1800 },
    { raw: '1.2', cents: 120 },
    { raw: '.5', cents: 50 },
    { raw: '0.29', cents: 29 },
    { raw: '0001.05', cents: 105 },
    { raw: '90071992547409.90', cents: 9007199254740990 },
    { raw: '90071992547409.91', cents: Number.MAX_SAFE_INTEGER },
  ])('submits "$raw" as exactly $cents cents', ({ raw, cents }) => {
    edit(amount, raw);
    click(confirm);
    expect(applyResponsibleManualClose).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ unknownCostUpperBoundCents: cents }),
    );
    expect(find(dialog)).toBeUndefined();
  });

  it('lets the user correct the amount without reentering the risk note', () => {
    const note = '合成说明：确认承担未知费用并保留原费用预占。';
    edit(riskNote, note);
    edit(amount, '2.005');
    click(confirm);
    expect(applyResponsibleManualClose).not.toHaveBeenCalled();
    expect(props(riskNote).value).toBe(note);

    edit(amount, '2.05');
    click(confirm);
    expect(applyResponsibleManualClose).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ unknownCostUpperBoundCents: 205, riskAcceptanceNote: note }),
    );
    expect(find(dialog)).toBeUndefined();
  });
});
