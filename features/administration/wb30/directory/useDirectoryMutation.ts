import { useRef, useState } from 'react';
import { failureText, newOperationId } from './directory-utils';
import type { BotDirectoryFailure, BotDirectoryResult } from './types';

export function useDirectoryMutation<T>() {
  const request = useRef<{ intent: string; id: string } | null>(null);
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [uncertain, setUncertain] = useState(false);

  async function submit(
    input: object,
    label: string,
    perform: (operationId: string) => BotDirectoryResult<T> | Promise<BotDirectoryResult<T>>,
    verify: (result: T) => boolean,
    onVerified: (result: T) => void,
  ) {
    if (busy.current || uncertain) return;
    const intent = JSON.stringify(input);
    if (request.current?.intent !== intent) request.current = { intent, id: newOperationId() };
    busy.current = true;
    setPending(true);
    setError(undefined);

    function report(code: BotDirectoryFailure['code']) {
      setError(failureText(code, label));
      if (code === 'unverified') setUncertain(true);
    }

    let verified: { value: T } | undefined;
    try {
      const result = await perform(request.current.id);
      if (!result.ok) report(result.code);
      else if (verify(result.value)) verified = result;
      else report('unverified');
    } catch {
      report('unverified');
    } finally {
      busy.current = false;
      setPending(false);
    }
    if (verified) onVerified(verified.value);
  }

  return { pending, error, uncertain, isPending: () => busy.current, clearError: () => setError(undefined), submit };
}
