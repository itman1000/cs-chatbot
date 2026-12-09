import { useEffect, useState } from 'react';
import { Conversation, type ChatCall, type ChatData } from '../chat/conversation';
import type { AdminRequest } from './workspace';
import { AdminRequestFailure } from './request-error';

export function TestChat({ bot, request, expanded }: { bot: string; request: AdminRequest; expanded: boolean }) {
  const [call, setCall] = useState<ChatCall | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    const send: ChatCall = async (path, method, body) => {
      try {
        const data = await request<ChatData>(path, method === 'POST' ? body ?? {} : undefined, abort.signal);
        return { data };
      } catch (error) {
        return {
          errorStatus: error instanceof AdminRequestFailure ? error.status : 503,
          message: error instanceof Error ? error.message : undefined,
          data: {},
        };
      }
    };
    setCall(() => send);
    return () => abort.abort();
  }, [request]);
  return <Conversation base={'/admin/bots/' + bot + '/test-chat/conversations'} call={call} expanded={expanded} adminTest />;
}
