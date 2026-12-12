'use client';
import { useMessages } from '../i18n';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ChatTurn, type Turn } from './turn';
import { mailStatus, type MailState } from './mail-status';
import { Handoff } from './handoff';
import { watchConversation } from './watch-conversation';

export interface ChatData {
  conversationId?: string;
  turns?: Turn[];
  remainingMs?: number;
  handoffEnabled?: boolean;
  handoffSuggested?: boolean;
  handoffs?: { handoffId: string; status: 'accepted'; acceptedAt: string; deliveryState: MailState; simulated: boolean }[];
}
type Reply = { data: ChatData; errorStatus?: number; message?: string };
export type ChatCall = (path: string, method: 'POST' | 'GET', body?: unknown) => Promise<Reply>;

export function Conversation({
  base,
  call,
  expanded = true,
  adminTest = false,
}: {
  base: string;
  call: ChatCall | null;
  expanded?: boolean;
  adminTest?: boolean;
}) {
  const { language, t } = useMessages();
  const Container = adminTest ? 'section' : 'main';
  const HeadingBar = adminTest ? 'div' : 'header';
  const [conversation, setConversation] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [receipts, setReceipts] = useState<NonNullable<ChatData['handoffs']>>([]);
  const [handoff, setHandoff] = useState({ enabled: false, suggested: false });
  const [text, setText] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [syncNotice, setSyncNotice] = useState('');
  const [concealed, setConcealed] = useState(false);
  const watcher = useRef<ReturnType<typeof watchConversation> | null>(null);
  const wasExpanded = useRef(expanded);
  const pending = useRef<{ text: string; id: string } | null>(null);
  const lock = useRef(false);
  const chatId = useRef('');
  const log = useRef<HTMLElement>(null);
  const following = useRef(true);
  const previousTurns = useRef<Turn[]>([]);
  const [unread, setUnread] = useState(false);
  const latestReceipt = receipts.at(-1);

  function showLatest() {
    following.current = true;
    setUnread(false);
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }
  useLayoutEffect(() => {
    const element = log.current;
    if (!element || !expanded || concealed) return;
    const previous = previousTurns.current;
    if (following.current) element.scrollTop = element.scrollHeight;
    else if (turns.some((turn, i) => turn.jobId !== previous[i]?.jobId ||
      turn.answer !== previous[i]?.answer || turn.status !== previous[i]?.status)) setUnread(true);
    previousTurns.current = turns;
  }, [turns, expanded, concealed]);
  useEffect(() => {
    const element = log.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      if (element.clientHeight && following.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  function clear(message: string) {
    watcher.current?.stop();
    chatId.current = '';
    pending.current = null;
    following.current = true;
    previousTurns.current = [];
    setUnread(false);
    setReceipts([]);
    setConversation('');
    setTurns([]);
    setHandoff({ enabled: false, suggested: false });
    setText('');
    setSyncNotice('');
    setConcealed(false);
    setNotice(message);
  }
  useEffect(() => {
    if (!conversation || !call) return;
    const current = watchConversation(base + '/' + conversation, call, {
      snapshot(data) {
        setTurns(data.turns ?? []);
        setReceipts(data.handoffs ?? []);
        setHandoff({ enabled: !!data.handoffEnabled, suggested: !!data.handoffSuggested });
        setConcealed(false);
      },
      conceal: () => setConcealed(true),
      ended: clear,
      notice: setSyncNotice,
    });
    watcher.current = current;
    return () => {
      current.stop();
      watcher.current = null;
    };
  }, [base, call, conversation]);
  useEffect(() => {
    const reopened = expanded && !wasExpanded.current;
    wasExpanded.current = expanded;
    const current = watcher.current;
    if (!current) return;
    current.display(expanded && !document.hidden, reopened);
    const visibility = () => current.display(expanded && !document.hidden, false);
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, [base, call, conversation, expanded]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    const question = text.trim();
    if (!call || !question || lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice('');
    try {
      let id = chatId.current;
      if (!id) {
        const start = await call(base, 'POST');
        if (!start.data.conversationId) {
          setNotice(start.message ?? 'チャットを開始できませんでした。少し待ってから、もう一度お試しください。');
          return;
        }
        id = start.data.conversationId;
        chatId.current = id;
        setConversation(id);
      }
      if (pending.current?.text !== question)
        pending.current = { text: question, id: crypto.randomUUID() };
      const reply = await call(base + '/' + id + '/messages', 'POST', {
        requestId: pending.current.id,
        text: question,
      });
      if (id !== chatId.current) return;
      if (reply.errorStatus === 410 || reply.errorStatus === 404) {
        clear('チャットが終了しました。');
        return;
      }
      if (reply.errorStatus !== undefined) {
        setNotice(
          reply.errorStatus === 429
            ? '質問が集中しています。少し待ってから、もう一度送信してください。'
            : '質問が届いたか確認できませんでした。同じ質問をもう一度送れます。',
        );
        return;
      }
      pending.current = null;
      setText('');
      void watcher.current?.refresh();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function end() {
    if (!call || !conversation || lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      const reply = await call(base + '/' + conversation + '/close', 'POST');
      if (!reply.errorStatus || reply.errorStatus === 404 || reply.errorStatus === 410) clear('チャットを終了しました。');
      else setNotice('チャットが終了したか確認できませんでした。もう一度お試しください。');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <Container className={adminTest ? 'card test-chat' : 'chat'}>
      <HeadingBar className={adminTest ? 'card-head' : undefined}>
        {adminTest ? <h2>{t('回答テスト')}</h2> : <h1 tabIndex={-1}>{t('サポートチャット')}</h1>}
        {conversation && (
          <button className={adminTest ? 'secondary' : 'end'} onClick={end} disabled={busy}>
            {adminTest ? t('テストを終了') : t('チャットを終了')}
          </button>
        )}
      </HeadingBar>
      <section ref={log} hidden={concealed} className="log" aria-label={t('会話')} aria-live="polite"
        onScroll={e => {
          const el = e.currentTarget;
          if (!el.clientHeight) return;
          following.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 8;
          if (following.current) setUnread(false);
        }}>
        {turns.length === 0 && (
          <p className="intro">
            {adminTest
              ? t('質問を入力すると、公開中の資料をもとに回答します。出典は回答の下に表示されます。')
              : call
                ? t('質問を入力してください。公開中の資料をもとにお答えします。')
                : t('ご利用中のサービスにログインし、チャットを開いてください。')}
          </p>
        )}
        {turns.map((turn) => (
          <ChatTurn key={turn.jobId} turn={turn} showSources={adminTest} />
        ))}
      </section>
      {unread && !concealed && <button className="jump-latest secondary" onClick={showLatest}>{t('新しい回答を見る')}</button>}
      {turns.length > 0 && (handoff.enabled || latestReceipt) && <div className="chat-support" hidden={concealed}>
        {latestReceipt && <details className="receipts">
          <summary>{t('受付済みの相談 {count}件 · 最新の通知状況 · {state}', {
            count: receipts.length, state: mailStatus(latestReceipt.deliveryState, latestReceipt.simulated, language),
          })}</summary>
          <ul aria-label={t('担当者への通知状況')}>{receipts.map((r, i) =>
            <li key={r.handoffId}>{t('{number}件目の相談　{state}', {
              number: i + 1, state: mailStatus(r.deliveryState, r.simulated, language),
            })}</li>
          )}</ul>
        </details>}
        {handoff.enabled && call && conversation && <Handoff key={conversation}
          path={base + '/' + conversation + '/handoffs'} call={call} turns={turns}
          activity={() => watcher.current?.edit()} count={receipts.length} suggested={handoff.suggested} test={adminTest}
          refresh={() => void watcher.current?.refresh()} ended={() => {
            if (chatId.current === conversation) clear('チャットが終了しました。');
          }} />}
      </div>}
      <p className="chat-notice" role="status">{t(syncNotice || notice)}</p>
      <form onSubmit={submit}>
        <label htmlFor="question">{t('質問')}</label>
        <div>
          <textarea
            id="question"
            maxLength={4000}
            rows={2}
            value={text}
            onChange={e => { setText(e.target.value); watcher.current?.edit(); }}
            disabled={!call || busy}
          />
          <button disabled={!call || busy || !text.trim()}>{t('送信')}</button>
        </div>
      </form>
    </Container>
  );
}
