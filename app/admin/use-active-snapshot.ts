import { useEffect, useState } from 'react';
import { AdminRequestFailure } from './request-error';
import type { AdminRequest } from './workspace';

export interface Snapshot {
  remainingMs: number | null;
}

// The server supplies the time left in its own clock. Clear expired content
// even if the next poll stalls, and recheck access when returning to the tab.
export function useActiveSnapshot<T extends Snapshot>(path: string, request: AdminRequest, filters?: unknown) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current: AbortController | null;
    let poll: ReturnType<typeof setTimeout>;
    let expiry: ReturnType<typeof setTimeout>;
    function stop() {
      current?.abort();
      current = null;
      clearTimeout(poll);
      clearTimeout(expiry);
    }
    function restart() {
      stop();
      setData(null);
      setError('');
      if (!document.hidden) void read();
    }
    async function read() {
      const controller = new AbortController();
      current = controller;
      const started = performance.now();
      const timeout = setTimeout(() => controller.abort(), 12000);
      try {
        const result = await request<T>(path, filters, controller.signal);
        if (current !== controller) return;
        clearTimeout(expiry);
        const remaining = result.remainingMs === null ? null : result.remainingMs - (performance.now() - started);
        setData(remaining === null || remaining > 0 ? result : null);
        setError('');
        if (remaining !== null && remaining <= 2_147_483_647) expiry = setTimeout(restart, Math.max(50, remaining));
      } catch (e) {
        if (current !== controller) return;
        setData(null);
        clearTimeout(expiry);
        setError(e instanceof AdminRequestFailure ? e.message : '通信に失敗しました。');
        if (e instanceof AdminRequestFailure && [401, 403, 404].includes(e.status)) return;
      } finally {
        clearTimeout(timeout);
      }
      poll = setTimeout(read, 5000);
    }
    restart();
    document.addEventListener('visibilitychange', restart);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', restart);
    };
  }, [path, request, revision, filters]);
  return { data, error, refresh: () => setRevision(n => n + 1) };
}
