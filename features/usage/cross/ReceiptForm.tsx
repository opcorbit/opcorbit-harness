'use client';

import { useState } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import styles from '../usage.module.css';

type Tool = 'Codex' | 'Orca' | 'AIG';

type Receipt = {
  callId: string;
  taskId: string;
  source: Tool;
  executor: Tool;
  model: string | null;
  input: number | null;
  cached: number | null;
  output: number | null;
  costMicros: number | null;
  currency: 'CNY' | 'USD' | null;
  durationMs: number | null;
  stage: 'dev' | 'review' | 'rework';
  outcome: 'accepted' | 'failed' | 'pending';
};

const numberFields = [
  ['input', '输入 Token'],
  ['cached', '缓存 Token'],
  ['output', '输出 Token'],
  ['costMicros', '费用（整数微元）'],
  ['durationMs', '耗时（毫秒）'],
] as const;

type NumberField = (typeof numberFields)[number][0];
type TextField = 'callId' | 'taskId' | 'model' | NumberField;
type SelectField = 'source' | 'executor' | 'currency' | 'stage' | 'outcome';
type Draft = Omit<Receipt, TextField | 'currency'> &
  Record<TextField, string> & { currency: '' | NonNullable<Receipt['currency']> };

const emptyDraft: Draft = {
  callId: '',
  taskId: '',
  source: 'Codex',
  executor: 'Codex',
  model: '',
  input: '',
  cached: '',
  output: '',
  costMicros: '',
  currency: '',
  durationMs: '',
  stage: 'dev',
  outcome: 'pending',
};

const tools = [
  ['Codex', 'Codex'],
  ['Orca', 'Orca'],
  ['AIG', 'AIG'],
] as const;

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const identifierRule = '须为 1–96 个字符，以 ASCII 字母或数字开头，仅可包含字母、数字及 ._:-。';

function validateReceipt(draft: Draft): Receipt | string {
  if (!identifier.test(draft.callId)) return `调用 ID（callId）${identifierRule}`;
  if (!identifier.test(draft.taskId)) return `任务 ID（taskId）${identifierRule}`;
  if (draft.model !== '' && !identifier.test(draft.model)) return `模型${identifierRule}`;

  const numbers: Record<NumberField, number | null> = {
    input: null,
    cached: null,
    output: null,
    costMicros: null,
    durationMs: null,
  };
  for (const [name, label] of numberFields) {
    const raw = draft[name];
    if (raw === '') continue;
    const value = Number(raw);
    if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(value)) {
      return `${label}须为十进制非负安全整数。`;
    }
    numbers[name] = value;
  }

  const { input, cached, output, costMicros, durationMs } = numbers;
  if (cached !== null && input === null) return '填写缓存 Token 时须同时填写输入 Token。';
  if (cached !== null && input !== null && cached > input) {
    return '缓存 Token 不能大于输入 Token。';
  }

  const currency = draft.currency || null;
  if ((costMicros === null) !== (currency === null)) return '费用与币种须同时填写或同时留空。';

  return {
    callId: draft.callId,
    taskId: draft.taskId,
    source: draft.source,
    executor: draft.executor,
    model: draft.model || null,
    input,
    cached,
    output,
    costMicros,
    currency,
    durationMs,
    stage: draft.stage,
    outcome: draft.outcome,
  };
}

const fieldStyle: CSSProperties = {
  display: 'grid',
  gap: 4,
  minWidth: 0,
  fontSize: 13,
};

const controlStyle: CSSProperties = {
  boxSizing: 'border-box',
  width: '100%',
  minWidth: 0,
};

const hintStyle: CSSProperties = {
  margin: 0,
  color: 'var(--sub)',
  fontSize: 13,
  lineHeight: 1.5,
};

export function ReceiptForm({ onAdd }: { onAdd: (json: string) => string | null }) {
  const [draft, setDraft] = useState(emptyDraft);
  const [error, setError] = useState<string | null>(null);

  function updateField<K extends keyof Draft>(name: K, value: Draft[K]) {
    setDraft((current) => ({ ...current, [name]: value }));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const receipt = validateReceipt(draft);
    if (typeof receipt === 'string') {
      setError(receipt);
      return;
    }
    const result = onAdd(JSON.stringify([receipt]));
    setError(result);
    if (result === null) setDraft(emptyDraft);
  }

  function textField(name: TextField, label: string, numeric = false) {
    return (
      <label key={name} style={fieldStyle}>
        {label}
        <input
          type="text"
          className={styles.textInput}
          style={controlStyle}
          name={name}
          inputMode={numeric ? 'numeric' : 'text'}
          spellCheck={false}
          required={name === 'callId' || name === 'taskId'}
          value={draft[name]}
          onChange={(event) => updateField(name, event.currentTarget.value)}
        />
      </label>
    );
  }

  function selectField<K extends SelectField>(
    name: K,
    label: string,
    options: readonly (readonly [Draft[K], string])[],
  ) {
    return (
      <label style={fieldStyle}>
        {label}
        <select
          className={styles.selectInput}
          style={controlStyle}
          name={name}
          value={draft[name]}
          onChange={(event) => {
            const option = options.find(([value]) => value === event.currentTarget.value);
            if (option) updateField(name, option[0]);
          }}
        >
          {options.map(([value, text]) => (
            <option key={value} value={value}>{text}</option>
          ))}
        </select>
      </label>
    );
  }

  return (
    <details style={{
      minWidth: 0,
      padding: '12px 14px',
      border: '1px solid var(--line)',
      borderRadius: 12,
      background: 'var(--panel)',
    }}>
      <summary style={{ cursor: 'pointer', fontWeight: 600 }}>手工补录</summary>
      <form
        autoComplete="off"
        noValidate
        onSubmit={submit}
        style={{ display: 'grid', gap: 12, marginTop: 12, minWidth: 0 }}
      >
        <p style={hintStyle}>同一调用请沿用相同的 callId。用量、费用和耗时未知时可留空。</p>
        <div style={{
          display: 'grid',
          gap: 10,
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))',
          minWidth: 0,
        }}>
          {textField('callId', '调用 ID（callId，必填）')}
          {textField('taskId', '任务 ID（taskId，必填）')}
          {selectField('source', '上报工具', tools)}
          {selectField('executor', '实际执行工具', tools)}
          {textField('model', '模型')}
          {numberFields.map(([name, label]) => textField(name, label, true))}
          {selectField('currency', '币种', [['', '未填写'], ['CNY', '人民币（CNY）'], ['USD', '美元（USD）']])}
          {selectField('stage', '阶段', [['dev', '开发'], ['review', '评审'], ['rework', '返工']])}
          {selectField('outcome', '结果', [['pending', '待定'], ['accepted', '已接受'], ['failed', '失败']])}
        </div>
        <p style={hintStyle}>费用与币种同时填写。1 元人民币或 1 美元等于对应币种的 1,000,000 微元。</p>
        {error !== null && (
          <p role="alert" style={{ ...hintStyle, color: 'var(--bad)', overflowWrap: 'anywhere' }}>
            添加失败。{error}
          </p>
        )}
        <button
          type="submit"
          className={`${styles.periodBtn} ${styles.periodBtnActive}`}
          style={{ justifySelf: 'start', maxWidth: '100%' }}
        >
          添加回执
        </button>
      </form>
    </details>
  );
}
