import { Children, createElement, isValidElement, useState } from 'react';
import type { ChangeEvent, FormEvent, ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';

type AddReceipt = (json: string) => string | null;
type ReceiptComponent = (props: { onAdd: AddReceipt }) => ReactElement;
type ElementProps = { children?: ReactNode } & Record<string, unknown>;
type Step = (tree: ReactElement) => void;

type ReceiptLoader = {
  glob<Module>(pattern: string): Record<string, () => Promise<Module>>;
};

const modules = (import.meta as ImportMeta & ReceiptLoader).glob<{ ReceiptForm: ReceiptComponent }>(
  '../../../features/usage/cross/ReceiptForm.tsx',
);
const [loadReceiptForm] = Object.values(modules);
const ReceiptForm = (await loadReceiptForm?.())?.ReceiptForm;

function find(
  node: ReactNode,
  match: (element: ReactElement<ElementProps>) => boolean,
): ReactElement<ElementProps> | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<ElementProps>(child)) continue;
    if (match(child)) return child;
    const nested = find(child.props.children, match);
    if (nested) return nested;
  }
  return undefined;
}

function field(tree: ReactElement, name: string) {
  const element = find(tree, (item) => item.props.name === name);
  if (!element) throw new Error(`手工补录缺少字段 ${name}`);
  return element;
}

// React's server renderer replays render-phase state updates for this test driver.
function replay(Form: ReceiptComponent, onAdd: AddReceipt, steps: Step[]) {
  function Driver() {
    const [step, setStep] = useState(0);
    const tree = Form({ onAdd });
    const action = steps[step];
    if (action) {
      action(tree);
      setStep(step + 1);
    }
    return tree;
  }

  return renderToStaticMarkup(createElement(Driver));
}

function renderSteps(onAdd: AddReceipt, ...steps: Step[]) {
  if (!ReceiptForm) throw new Error('手工补录表单未提供可交互控件');
  return replay(ReceiptForm, onAdd, steps);
}

function change(name: string, value: string): Step {
  return (tree) => {
    const onChange = field(tree, name).props.onChange;
    if (typeof onChange !== 'function') throw new Error(`字段 ${name} 无法编辑`);
    const control = { value };
    onChange({ currentTarget: control, target: control });
  };
}

const submit: Step = (tree) => {
  const form = find(tree, (item) => item.type === 'form');
  const button = find(form, (item) => item.type === 'button' && item.props.type === 'submit');
  expect(button?.props.children).toBe('添加回执');
  const onSubmit = form?.props.onSubmit;
  if (typeof onSubmit !== 'function') throw new Error('添加回执按钮缺少提交行为');
  const preventDefault = vi.fn();
  onSubmit({ preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
};

const ids = [change('callId', 'Call.1:a_-'), change('taskId', 'Task-01')];
const emptyReceipt = {
  callId: 'Call.1:a_-',
  taskId: 'Task-01',
  source: 'Codex',
  executor: 'Codex',
  model: null,
  input: null,
  cached: null,
  output: null,
  costMicros: null,
  currency: null,
  durationMs: null,
  stage: 'dev',
  outcome: 'pending',
};

function accepted(onAdd: ReturnType<typeof vi.fn<AddReceipt>>, receipt: object) {
  expect(onAdd).toHaveBeenCalledOnce();
  const json = onAdd.mock.calls[0]?.[0];
  expect(typeof json).toBe('string');
  expect(JSON.parse(json ?? '')).toStrictEqual([receipt]);
}

function rejected(steps: Step[], message: string) {
  const onAdd = vi.fn<AddReceipt>(() => null);
  const html = renderSteps(onAdd, ...steps, submit);
  expect(onAdd).not.toHaveBeenCalled();
  expect(html).toContain('role="alert"');
  expect(html).toContain(message);
}

describe('R5G 手工补录', () => {
  it('原版对照：同一测试驱动可更新 React 表单状态并同步提交', () => {
    function Control({ onAdd }: { onAdd: AddReceipt }) {
      const [value, setValue] = useState('');
      return createElement(
        'form',
        {
          onSubmit: (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            onAdd(value);
          },
        },
        createElement('input', {
          name: 'control',
          value,
          onChange: (event: ChangeEvent<HTMLInputElement>) => setValue(event.currentTarget.value),
        }),
        createElement('button', { type: 'submit' }, '添加回执'),
      );
    }

    const onAdd = vi.fn<AddReceipt>(() => null);
    const html = replay(Control, onAdd, [change('control', 'Synthetic-1'), submit]);
    expect(html).toContain('value="Synthetic-1"');
    expect(onAdd).toHaveBeenCalledExactlyOnceWith('Synthetic-1');
  });

  it('手工补录可用：呈现折叠区、逐字段标签和同一调用提示', () => {
    const onAdd = vi.fn<AddReceipt>(() => null);
    const html = ReceiptForm
      ? renderToStaticMarkup(createElement(ReceiptForm, { onAdd }))
      : renderToStaticMarkup(null);
    expect(html).toMatch(/<details[^>]*>.*<summary[^>]*>手工补录<\/summary>/);
    expect(html).not.toMatch(/<details\b[^>]*\sopen[\s=>]/);
    expect(html).toMatch(/同一调用[^<]*callId/);
    expect(html).toContain('上报工具');
    expect(html).toContain('实际执行工具');
    expect(html).toContain('整数微元');
    expect(html).toContain('人民币');
    expect(html).toContain('美元');
    expect(html).toContain('添加回执');
    expect(html.match(/<label(?:\s|>)/g)).toHaveLength(13);
    expect(html).not.toContain('<textarea');
    expect(onAdd).not.toHaveBeenCalled();
  });

  it('可选加载保留具名组件及其同步回调类型', () => {
    type LoadedModule = Awaited<ReturnType<NonNullable<typeof loadReceiptForm>>>;
    expectTypeOf<LoadedModule>().toEqualTypeOf<{ ReceiptForm: ReceiptComponent }>();
    expect(ReceiptForm).toBeTypeOf('function');
  });

  it('只填标识时提交完整单项回执，空字段为 null', () => {
    const onAdd = vi.fn<AddReceipt>(() => null);
    renderSteps(onAdd, ...ids, submit);
    accepted(onAdd, emptyReceipt);
  });

  it('保留零值与安全整数上界，分别记录上报工具和实际执行工具', () => {
    const onAdd = vi.fn<AddReceipt>(() => null);
    renderSteps(
      onAdd,
      ...ids,
      change('source', 'Orca'),
      change('executor', 'AIG'),
      change('model', 'Model.1:mini_2-4'),
      change('input', String(Number.MAX_SAFE_INTEGER)),
      change('cached', '0'),
      change('output', '0'),
      change('costMicros', '0'),
      change('currency', 'USD'),
      change('durationMs', '0'),
      change('stage', 'rework'),
      change('outcome', 'accepted'),
      submit,
    );
    accepted(onAdd, {
      ...emptyReceipt,
      source: 'Orca',
      executor: 'AIG',
      model: 'Model.1:mini_2-4',
      input: Number.MAX_SAFE_INTEGER,
      cached: 0,
      output: 0,
      costMicros: 0,
      currency: 'USD',
      durationMs: 0,
      stage: 'rework',
      outcome: 'accepted',
    });
  });

  it('接受 96 字符标识、缓存等于已知输入和人民币微元', () => {
    const onAdd = vi.fn<AddReceipt>(() => null);
    const longest = 'X'.repeat(96);
    renderSteps(
      onAdd,
      change('callId', longest),
      change('taskId', longest),
      change('model', longest),
      change('input', '0'),
      change('cached', '0'),
      change('costMicros', '00017'),
      change('currency', 'CNY'),
      change('stage', 'review'),
      change('outcome', 'failed'),
      submit,
    );
    accepted(onAdd, {
      ...emptyReceipt,
      callId: longest,
      taskId: longest,
      model: longest,
      input: 0,
      cached: 0,
      costMicros: 17,
      currency: 'CNY',
      stage: 'review',
      outcome: 'failed',
    });
  });

  it.each([
    ['input', '1e2'],
    ['input', '0x10'],
    ['input', '+1'],
    ['input', ' 1'],
    ['input', '1\n'],
    ['input', '１２'],
    ['cached', '-0'],
    ['output', '1.0'],
    ['costMicros', '1.5'],
    ['durationMs', '-1'],
    ['durationMs', '9007199254740992'],
  ])('拒绝非法十进制整数 %s=%j', (name, value) => {
    rejected([...ids, change('input', '5'), change(name, value)], '非负安全整数');
  });

  it.each([
    ['callId', ''],
    ['callId', '_first'],
    ['callId', 'X'.repeat(97)],
    ['callId', 'Call\n'],
    ['taskId', ''],
    ['taskId', '任务'],
    ['taskId', 'Task 1'],
    ['taskId', 'Task/1'],
    ['taskId', 'T'.repeat(97)],
    ['model', '.model'],
    ['model', 'Mødel'],
    ['model', ' '],
    ['model', 'M'.repeat(97)],
  ])('拒绝非法标识 %s=%j', (name, value) => {
    const label = name === 'model' ? '模型' : name;
    rejected([...ids, change(name, value)], label);
  });

  it('拒绝缓存为零但输入未知，以及缓存大于输入', () => {
    rejected([...ids, change('cached', '0')], '填写输入');
    rejected([...ids, change('input', '3'), change('cached', '4')], '不能大于');
  });

  it('费用和币种必须成对填写，零费用也要求币种', () => {
    rejected([...ids, change('costMicros', '0')], '币种');
    rejected([...ids, change('currency', 'USD')], '费用');
  });

  it('显示回调错误并完整保留草稿，重试收到 null 后才复位', () => {
    const onAdd = vi.fn<AddReceipt>()
      .mockReturnValueOnce('合成回执冲突 <试例>')
      .mockReturnValueOnce(null);
    const draft = {
      callId: 'Call.1:a_-',
      taskId: 'Task-01',
      source: 'Orca',
      executor: 'AIG',
      model: 'Model.1',
      input: '20',
      cached: '3',
      output: '5',
      costMicros: '77',
      currency: 'CNY',
      durationMs: '8',
      stage: 'review',
      outcome: 'failed',
    };
    const reset = {
      callId: '', taskId: '', source: 'Codex', executor: 'Codex', model: '',
      input: '', cached: '', output: '', costMicros: '', currency: '',
      durationMs: '', stage: 'dev', outcome: 'pending',
    };
    const html = renderSteps(
      onAdd,
      ...Object.entries(draft).map(([name, value]) => change(name, value)),
      submit,
      (tree) => {
        const alert = find(tree, (item) => item.props.role === 'alert');
        expect(renderToStaticMarkup(alert ?? null)).toContain('合成回执冲突 &lt;试例&gt;');
        for (const [name, value] of Object.entries(draft)) {
          expect(field(tree, name).props.value).toBe(value);
        }
      },
      submit,
      (tree) => {
        for (const [name, value] of Object.entries(reset)) {
          expect(field(tree, name).props.value).toBe(value);
        }
      },
    );
    expect(onAdd).toHaveBeenCalledTimes(2);
    expect(onAdd.mock.calls[1]).toEqual(onAdd.mock.calls[0]);
    expect(html).not.toContain('role="alert"');
  });

  it('空错误字符串也保留草稿并显示添加失败', () => {
    const onAdd = vi.fn<AddReceipt>(() => '');
    const html = renderSteps(onAdd, ...ids, submit, (tree) => {
      expect(field(tree, 'callId').props.value).toBe(emptyReceipt.callId);
    });
    expect(onAdd).toHaveBeenCalledOnce();
    expect(html).toContain('role="alert"');
    expect(html).toContain('添加失败');
  });
});
