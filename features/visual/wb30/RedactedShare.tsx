'use client';

import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { LAYOUT_METRICS } from '@contracts/design-tokens';

const redaction = z.strictObject({
  redactionConfirmed: z.literal(true),
  redactionSummary: z.string().refine(s => s.trim().length > 0),
  ttlHours: z.literal([1, 24, 72, 168]),
});
const requestSchema = redaction.extend({
  password: z.string().refine(s => s.trim() === s && Array.from(s).length >= 12),
});
export type ShareProps = {
  readonly shareEnabled?: boolean;
  readonly shareContext?: Readonly<z.infer<typeof redaction>>;
  readonly onCreateRedactedShare?: (request: Readonly<z.infer<typeof requestSchema>>) => Promise<void>;
};
const control = { minHeight: LAYOUT_METRICS.minTouchTargetPx, boxSizing: 'border-box', font: 'inherit',
  border: '1px solid var(--wb30-outline)', borderRadius: 8, padding: '0 16px', outlineColor: 'var(--wb30-focus)' } as const;

export function RedactedShare({ reportHtml, shareEnabled, shareContext, onCreateRedactedShare: create }:
  ShareProps & { readonly reportHtml: string }) {
  const input = useRef<HTMLInputElement>(null);
  const shareEpochRef = useRef(0);
  const locked = useRef(false);
  const [status, setStatus] = useState<'idle' | 'submitting' | 'result' | 'error'>('idle');
  const enabled = shareEnabled === true && typeof create === 'function' && redaction.safeParse(shareContext).success;
  const busy = status === 'submitting';

  useEffect(() => {
    const field = input.current;
    setStatus('idle');
    return () => {
      shareEpochRef.current++;
      locked.current = false;
      if (field) field.value = '';
    };
  }, [reportHtml, shareEnabled, create, shareContext, shareContext?.redactionConfirmed,
    shareContext?.redactionSummary, shareContext?.ttlHours]);

  async function submit() {
    const field = input.current;
    if (!field || locked.current) return;
    const parsed = requestSchema.safeParse({ ...shareContext, password: field.value });
    field.value = '';
    if (!enabled || !create || !parsed.success) return setStatus('error');
    const epoch = shareEpochRef.current;
    locked.current = true;
    setStatus('submitting');
    try {
      const pending = create(parsed.data);
      if (!pending || typeof pending.then !== 'function') throw new Error();
      await pending;
      if (shareEpochRef.current === epoch) setStatus('result');
    } catch {
      if (shareEpochRef.current === epoch) setStatus('error');
    } finally {
      if (shareEpochRef.current === epoch) locked.current = false;
    }
  }

  return (
    <div aria-busy={busy} style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap',
      padding: '14px 28px', borderTop: '1px solid var(--wb30-line)', color: 'var(--wb30-muted)' }}>
      <span aria-live="polite" style={status === 'error' ? { color: 'var(--warn)', padding: 8,
        background: 'var(--warnBg)', border: '1px solid var(--warnLine)' } : undefined}>
        {!enabled ? '仅供预览，分享未启用' : busy ? '正在提交…' : status === 'result' ? '分享请求已处理'
          : status === 'error' ? '未能提交，请检查密码或重试' : `已确认脱敏 · 有效期 ${shareContext?.ttlHours} 小时`}
      </span>
      {enabled && <label>分享密码 <input ref={input} type="password" autoComplete="new-password" disabled={busy}
        placeholder="至少 12 个字符" style={{ ...control, color: 'var(--wb30-text)', background: 'var(--wb30-bg)' }} /></label>}
      <button type="button" disabled={!enabled || busy} onClick={submit} style={{ ...control, marginLeft: 'auto',
        background: 'var(--wb30-selected)', color: enabled ? 'var(--wb30-focus)' : 'var(--wb30-muted)' }}>
        创建脱敏分享
      </button>
    </div>
  );
}
