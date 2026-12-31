import { useEffect, useState } from 'react';
import type { Link, Note } from '../stories/Agenda';

export function useAgendaReadStatus(scope: string) {
  const [status, setStatus] = useState<{ scope: string; state: 'ready' | 'error' }>();
  useEffect(() => {
    function read() {
      try {
        readNotes(scope);
        setStatus({ scope, state: 'ready' });
      } catch {
        setStatus({ scope, state: 'error' });
      }
    }
    const refresh = (event: StorageEvent) => {
      if (!event.key || event.key === scope + ':agenda:1') read();
    };
    read();
    window.addEventListener('storage', refresh);
    return () => window.removeEventListener('storage', refresh);
  }, [scope]);
  return status?.scope === scope ? status.state : 'loading';
}

function readNotes(scope: string): Note[] {
  const data: unknown = JSON.parse(localStorage.getItem(scope + ':agenda:1') ?? '[]');
  if (!Array.isArray(data) || !data.every((n) =>
    n && typeof n.id === 'string' && typeof n.title === 'string' && typeof n.day === 'string' &&
    n.link && typeof n.link === 'object' && typeof n.done === 'boolean' &&
    (n.kind === 'plan' || n.kind === 'result'))) throw Error('无法读取本机跟进。');
  return data;
}

export function saveLocalBookmark(scope: string, title: string, day: string, link: Link) {
  const key = scope + ':agenda:1';
  try {
    const notes = readNotes(scope);
    const item: Note = { id: crypto.randomUUID(), kind: 'result', title, day, done: false, link };
    localStorage.setItem(key, JSON.stringify([item, ...notes]));
    // Refresh the existing agenda projection in the current document as well.
    window.dispatchEvent(new StorageEvent('storage', { key }));
    return true;
  } catch {
    return false;
  }
}
