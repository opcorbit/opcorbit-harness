import { useLayoutEffect, useRef, useState } from 'react';
import type { ProfileAccessDraft, ProfileModelDraft, ProfileRoleDraft, ProfileWriteResult } from './types';

export interface SettingsDrafts {
  role: ProfileRoleDraft;
  model: ProfileModelDraft;
  access: ProfileAccessDraft;
}

export interface SettingsEditor<Draft> {
  readonly value?: Draft;
  readonly expectedRevision?: string;
  readonly busy: boolean;
  readonly stage: (value: Draft, revision: string) => void;
  readonly cancel: () => void;
  readonly save: () => void;
}

export interface WriteControls {
  readonly busy: boolean;
  readonly message?: { readonly error: boolean; readonly text: string };
  readonly clear: () => void;
  readonly run: (task: () => Promise<ProfileWriteResult>, onSaved: () => void) => void;
}

export function useProfileWrite(mode: 'prototype' | 'connected'): WriteControls & { readonly locked: () => boolean } {
  const pending = useRef(false);
  const active = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<WriteControls['message']>();
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  async function run(task: () => Promise<ProfileWriteResult>, onSaved: () => void) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage(undefined);
    try {
      const result = await task();
      if (!active.current) return;
      if (result.status === 'saved') {
        onSaved();
        const prefix = mode === 'prototype' ? '演练回读' : '已保存并回读';
        setMessage({ error: false, text: `${prefix} · ${result.revision}` });
      } else if (result.status === 'conflict') {
        const revision = result.currentRevision ? `（当前版本 ${result.currentRevision}）` : '';
        setMessage({ error: true, text: `版本冲突${revision}。当前编辑内容已保留。${result.message ?? '请查看最新版本后再决定如何修改。'}` });
      } else {
        setMessage({ error: true, text: result.message });
      }
    } catch {
      if (active.current) setMessage({ error: true, text: '操作结果未能确认。请回读最新状态后重试。' });
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  }

  return {
    busy, message, clear: () => setMessage(undefined),
    run: (task, onSaved) => { void run(task, onSaved); },
    locked: () => pending.current,
  };
}
