import { useMessages } from '../i18n';
import { localeTag } from '../messages';
import { AdminLink } from './admin-link';
import { adminHref, navigateAdmin } from './navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChatTurn, type Turn } from '../chat/turn';
import { useActiveSnapshot, type Snapshot } from './use-active-snapshot';
import type { AdminRequest } from './workspace';

interface Summary {
  id: string;
  origin: string;
  lastActive: string;
  question: string;
  firstQuestion: string;
  turnCount: number;
  status: string;
}
interface Page extends Snapshot {
  items: Summary[];
  next: string | null;
}
interface Detail extends Snapshot {
  origin: string;
  lastActive: string;
  turns: Turn[];
}

interface Filters {
  keyword: string;
  state: string;
}
const noFilters: Filters = { keyword: '', state: 'all' };
const statusLabels: Record<string, string> = {
  pending: '回答待ち', working: '回答作成中', answered: '回答済み', failed: '回答失敗', cancelled: '終了',
};

const timestampOptions = { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' } as const;

export function ActiveConversations({ bot, selected, request }: { bot: string; selected: string; request: AdminRequest }) {
  const { t } = useMessages();
  const base = '/admin/bots/' + bot + '/conversations';
  const listHref = adminHref(bot, 'conversations');
  const listRef = useRef<HTMLElement>(null);
  const [pages, setPages] = useState(['']);
  const [filters, setFilters] = useState<Filters>(noFilters);
  const cursor = pages[pages.length - 1];
  const filtered = Boolean(filters.keyword || filters.state !== 'all');
  const listPath = base + (filtered ? '/search' : '') + (cursor ? '?before=' + encodeURIComponent(cursor) : '');

  function returnToList() {
    const section = listRef.current;
    const target = section?.querySelector<HTMLElement>('a[aria-current="page"]') ??
      section?.querySelector<HTMLElement>('h2');
    navigateAdmin(listHref);
    target?.focus();
  }

  function apply(next: Filters) {
    setFilters(next);
    setPages(['']);
    navigateAdmin(listHref);
  }

  return (
    <div className={selected ? 'conversation-inbox with-detail' : 'conversation-inbox'}>
      <section ref={listRef} className="card document-list">
        <h2 tabIndex={-1}>{t('進行中の問い合わせ')}</h2>
        <ConversationFilters apply={apply} filtered={filtered} />
        <ConversationList
          key={JSON.stringify([filters.keyword, filters.state, cursor])}
          path={listPath}
          request={request}
          filters={filtered ? filters : undefined}
          selected={selected}
          bot={bot}
          hasPrevious={pages.length > 1}
          previous={() => setPages(p => p.slice(0, -1))}
          next={token => setPages(p => [...p, token])}
        />
      </section>
      {selected && (
        <ConversationDetail
          key={selected} path={base + '/' + selected} request={request}
          reference={selected.slice(0, 8)} back={returnToList}
        />
      )}
    </div>
  );
}

function ConversationFilters({ apply, filtered }: { apply: (filters: Filters) => void; filtered: boolean }) {
  const { t } = useMessages();
  const [keyword, setKeyword] = useState('');
  const [state, setState] = useState('all');
  function submit(event: FormEvent) {
    event.preventDefault();
    apply({ keyword: keyword.trim(), state });
  }
  function clear() {
    setKeyword('');
    setState('all');
    apply(noFilters);
  }
  return (
    <form className="inbox-filters" onSubmit={submit}>
      <label>{t('質問文または会話ID')}
        <input type="search" maxLength={120} value={keyword} onChange={e => setKeyword(e.target.value)} />
      </label>
      <label>{t('最後に受け付けた質問の回答状況')}
        <select value={state} onChange={e => setState(e.target.value)}>
          <option value="all">{t('すべて')}</option>
          <option value="waiting">{t('回答待ち・作成中')}</option>
          <option value="answered">{t('回答済み')}</option>
          <option value="failed">{t('回答失敗')}</option>
        </select>
      </label>
      <button>{t('絞り込む')}</button>
      {filtered && <button type="button" className="secondary" onClick={clear}>{t('絞り込みを解除')}</button>}
    </form>
  );
}

function ConversationList({ path, request, filters, selected, bot, hasPrevious, previous, next }: {
  path: string;
  request: AdminRequest;
  filters?: Filters;
  selected: string;
  bot: string;
  hasPrevious: boolean;
  previous: () => void;
  next: (cursor: string) => void;
}) {
  const { language, t } = useMessages();
  const timestamp = new Intl.DateTimeFormat(localeTag(language), timestampOptions);
  const { data, error, refresh } = useActiveSnapshot<Page>(path, request, filters);
  const nextCursor = data?.next;
  return (
    <>
      <div className="inbox-page-head">
        {data && <small>{t('このページの会話数 {count}件', { count: data.items.length })}</small>}
        <button className="secondary" onClick={refresh}>{t('更新')}</button>
      </div>
      {error && <p role="alert">{t(error)}</p>}
      {!error && !data && <p>{t('問い合わせを読み込み中です。')}</p>}
      {data && (data.items.length ? (
        <ul className="inbox-threads">
          {data.items.map(item => (
            <li key={item.id}>
              <AdminLink href={adminHref(bot, 'conversations', item.id)} current={selected === item.id}>
                <small>{t('会話 {id} · 質問 {count}件 · {status}', { id: item.id.slice(0, 8), count: item.turnCount, status: t(statusLabels[item.status] ?? item.status) })}</small>
                <strong>{item.firstQuestion}</strong>
                {item.turnCount > 1 && <span className="inbox-latest">{t('最新の質問')} {item.question}</span>}
                <small>{item.origin} · {t('最終操作 {date}', { date: timestamp.format(new Date(item.lastActive)) })}</small>
              </AdminLink>
            </li>
          ))}
        </ul>
      ) : <p>{hasPrevious ? t('このページに表示する会話はありません。') :
        filters ? t('条件に一致する問い合わせはありません。') : t('進行中の問い合わせはありません。')}</p>)}
      {(hasPrevious || nextCursor) && (
        <nav className="conversation-pages" aria-label={t('問い合わせ一覧のページ切り替え')}>
          {hasPrevious && <button className="secondary" onClick={previous}>{t('前のページ')}</button>}
          {nextCursor && <button className="secondary" onClick={() => next(nextCursor)}>{t('次のページ')}</button>}
        </nav>
      )}
    </>
  );
}

function ConversationDetail({ path, request, reference, back }: {
  path: string;
  request: AdminRequest;
  reference: string;
  back: () => void;
}) {
  const { language, t } = useMessages();
  const timestamp = new Intl.DateTimeFormat(localeTag(language), timestampOptions);
  const { data, error, refresh } = useActiveSnapshot<Detail>(path, request);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (window.matchMedia('(max-width: 700px)').matches) heading.current?.focus();
  }, []);
  return (
    <section className="card active-conversation">
      <div className="card-head">
        <h2 ref={heading} tabIndex={-1}>{t('会話 {id}', { id: reference })}</h2>
        <button className="secondary" onClick={back}>{t('一覧に戻る')}</button>
      </div>
      {error && <p role="alert">{t(error)} <button className="secondary" onClick={refresh}>{t('更新')}</button></p>}
      {!data && !error && <p>{t('会話を読み込み中です。')}</p>}
      {data && (
        <>
          <p>{data.origin} · {t('質問 {count}件', { count: data.turns.length })} · {t('最終操作 {date}', { date: timestamp.format(new Date(data.lastActive)) })}</p>
          <div aria-label={t('問い合わせの会話')} role="region">
            {data.turns.map(turn => <ChatTurn key={turn.jobId} turn={turn} showSources showSpeaker />)}
          </div>
        </>
      )}
    </section>
  );
}
