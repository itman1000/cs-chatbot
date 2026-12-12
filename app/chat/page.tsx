'use client';
import { useEffect, useState } from 'react';
import type { VisitorTurn } from '../../supabase/functions/_shared/search-links';
import { isLanguage, type Language } from '../../supabase/functions/_shared/language';
import { LanguageProvider } from '../i18n';
import { translate } from '../messages';
import { Conversation, type ChatCall, type ChatData } from './conversation';

type BridgeReply = { status: number; data: Omit<ChatData, 'turns'> & { turns?: VisitorTurn[] } };
interface Bridge {
  call: ChatCall;
  close: () => void;
}

function connect(parentOrigin: string, onDisplay: (open: boolean) => void, onLanguage: (language: Language) => void): Bridge {
  const waiting = new Map<string, (reply: BridgeReply) => void>();
  const handle = (event: MessageEvent) => {
    if (event.origin !== parentOrigin || event.source !== window.parent) return;
    if (event.data?.type === 'cs:language' && isLanguage(event.data.language)) onLanguage(event.data.language);
    if (event.data?.type === 'cs:show') {
      onDisplay(true);
      if (event.data.focusHeading === true) document.querySelector<HTMLElement>('.chat h1')?.focus();
    }
    if (event.data?.type === 'cs:hide') onDisplay(false);
    if (event.data?.type === 'cs:response') waiting.get(event.data.id)?.(event.data);
  };
  const keydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) {
      event.preventDefault();
      window.parent.postMessage({ type: 'cs:collapse' }, parentOrigin);
    }
  };
  window.addEventListener('keydown', keydown);
  window.addEventListener('message', handle);
  window.parent.postMessage({ type: 'cs:ready' }, parentOrigin);
  return {
    call(path, method, body) {
      return new Promise((resolve) => {
        const id = crypto.randomUUID();
        const finish = (reply: BridgeReply) => {
          clearTimeout(timer);
          waiting.delete(id);
          resolve({
            data: { ...reply.data, turns: reply.data.turns?.map(({ sources, ...turn }) => ({ ...turn, links: sources })) },
            errorStatus: reply.status >= 200 && reply.status < 300 ? undefined : reply.status,
          });
        };
        const timer = setTimeout(() => finish({ status: 503, data: {} }), 20000);
        waiting.set(id, finish);
        window.parent.postMessage({ type: 'cs:request', id, path, method, body }, parentOrigin);
      });
    },
    close() {
      window.removeEventListener('keydown', keydown);
      window.removeEventListener('message', handle);
      for (const finish of waiting.values()) finish({ status: 410, data: {} });
    },
  };
}

export default function Chat() {
  const [bridge, setBridge] = useState<Bridge | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [language, setLanguage] = useState<Language | null>(null);
  useEffect(() => {
    const initial = new URLSearchParams(location.search).get('language');
    setLanguage(isLanguage(initial) ? initial : 'ja');
  }, []);
  const initialized = language !== null;
  useEffect(() => {
    if (!initialized) return;
    const origin = new URLSearchParams(location.search).get('parent');
    if (!origin || window === window.parent) return;
    try {
      if (new URL(origin).origin !== origin) return;
    } catch {
      return;
    }
    const current = connect(origin, setExpanded, setLanguage);
    setBridge(current);
    return () => {
      current.close();
    };
  }, [initialized]);
  if (!initialized) return null;
  return <LanguageProvider language={language} title={translate(language, 'サポートチャット')}>
    <Conversation base="/chat/conversations" call={bridge?.call ?? null} expanded={expanded} />
  </LanguageProvider>;
}
