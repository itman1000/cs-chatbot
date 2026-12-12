import { useMessages } from '../i18n';
import { sourceLocation, type Message } from '../messages';
import { useSearchParams } from 'next/navigation';
import { AdminLink } from './admin-link';
import { DocumentHeading } from './document-heading';
import { AdminRequestFailure } from './request-error';
import { adminHref, navigateAdmin, readAdminRoute, type AdminView } from './navigation';
import { CitationInspector } from '../chat/turn';
import { SourceSection } from './source-section';
import { FileImports, SheetNames, Original } from './file-imports';
import { ActiveConversations } from './active-conversations';
import { Handoffs } from './handoffs';
import { ChatSettings } from './chat-settings';
import { TestChat } from './test-chat';
import { Installations } from './installations';
import { ReferenceSites } from './reference-sites';
import { useEffect, useState, useRef, type FormEvent } from 'react';

export type AdminRequest = <T>(path: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
interface Bot {
  id: string;
  name: string;
}
interface Summary {
  kind?: string;
  id: string;
  title: string;
  version: number;
  published: boolean;
}
function PublicationStatus({ doc }: { doc: Summary }) {
  const { t } = useMessages();
  return doc.version
    ? t('第{version}版 · {status}', { version: doc.version, status: t(doc.published ? '公開中' : '公開停止中') })
    : t('公開待ち');
}

interface Doc extends Summary {
  sections?: { location: string; locationEn?: string; text: string }[];
  importId?: string;
  filename?: string | null;
  stopId?: string | null;
  sheetNames?: string[];
  text?: string;
}
const errorText = (e: unknown) => (e instanceof Error ? e.message : '通信に失敗しました。');

const tabs = [
  ['documents', '資料管理'], ['installations', '設置先設定'], ['test-chat', '回答テスト'],
  ['conversations', '進行中の問い合わせ'], ['chat-settings', '会話設定'], ['handoffs', '引き継ぎ依頼'],
] as const;

export function BotWorkspace({ request }: { request: AdminRequest }) {
  const { t } = useMessages();
  const [bots, setBots] = useState<Bot[]>([]);
  const [canCreate, setCanCreate] = useState(false),
    [creating, setCreating] = useState(false);
  const [name, setName] = useState(''),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  const [loaded, setLoaded] = useState(false),
    [generation, setGeneration] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const { bot: linkedBot, view, id, valid, home } = readAdminRoute(useSearchParams());
  const bot = home ? bots[0]?.id ?? '' : linkedBot;
  const selectedBot = bots.find(item => item.id === bot);
  const tab = ['imports', 'new-document', 'reference-sites'].includes(view) ? 'documents' : view;
  const unavailable = loaded && (!valid || (!home && !selectedBot));

  function goToView(botId: string, view: AdminView) {
    setMenuOpen(false);
    if (menuButton.current?.getClientRects().length) menuButton.current.focus({ preventScroll: true });
    navigateAdmin(adminHref(botId, view));
  }

  useEffect(() => {
    if (home && bot) navigateAdmin(adminHref(bot, 'documents'), true);
  }, [home, bot]);
  useEffect(() => {
    const abort = new AbortController();
    request<{ bots: Bot[]; canCreate: boolean }>('/admin/bots', undefined, abort.signal)
      .then((data) => {
        if (abort.signal.aborted) return;
        setBots(data.bots);
        setCanCreate(data.canCreate);
        setLoaded(true);
        setNotice('');
      })
      .catch((e) => {
        if (!abort.signal.aborted) setNotice(errorText(e));
      });
    return () => abort.abort();
  }, [request, generation]);

  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setNotice('');
    try {
      const { botId } = await request<{ botId: string }>('/admin/bots', { name });
      setBots((list) => [...list, { id: botId, name: name.trim() }]);
      goToView(botId, 'documents');
      setName('');
      setCreating(false);
    } catch (e) {
      setNotice(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="admin-main">
      {notice && (
        <p role="alert">
          {t(notice)} {!loaded && <button onClick={() => setGeneration((g) => g + 1)}>{t('再読み込み')}</button>}
        </p>
      )}
      {!loaded && !notice && <p>{t('ボットを読み込み中です。')}</p>}
      {loaded && valid && selectedBot && (
        <button ref={menuButton} type="button" className="secondary workspace-menu-toggle"
          aria-expanded={menuOpen} aria-controls="workspace-menu" onClick={() => setMenuOpen(open => !open)}>
          <span className="workspace-current"><small>{selectedBot.name}</small>
            <strong>{t(tabs.find(([value]) => value === tab)?.[1] ?? '')}</strong></span>
          <span className="workspace-menu-label">{t('管理メニュー')}</span>
        </button>
      )}
      <div id="workspace-menu" className={valid && selectedBot && !menuOpen ? 'workspace-menu-collapsed' : undefined}>
        {loaded && (
          <div className="bot-bar">
            <label>
              {t('管理するボット')}
              <select value={selectedBot?.id ?? ''} disabled={busy || !bots.length}
                onChange={e => goToView(e.target.value, tab)}>
                {bots.length > 0 && !selectedBot && <option value="">{t('ボットを選択してください')}</option>}
                {!bots.length && <option value="">{t('所属するボットがありません')}</option>}
                {bots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
            {canCreate && (
              <button className="secondary" disabled={busy} onClick={() => setCreating(!creating)}>
                {creating ? t('閉じる') : t('ボットを追加')}
              </button>
            )}
          </div>
        )}
        {creating && (
          <form className="card bot-form" onSubmit={create}>
            <label>
              {t('新しいボットの名前')}
              <input maxLength={100} required value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <button disabled={busy || !name.trim()}>{t('ボットを作成')}</button>
          </form>
        )}
        {loaded && valid && selectedBot && (
          <nav className="bot-navigation" aria-label={t('ボット管理')}>
            {tabs.map(([value, label]) => <button key={value}
              className={tab === value ? undefined : 'secondary'} aria-pressed={tab === value}
              onClick={() => goToView(bot, value)}>{t(label)}</button>)}
          </nav>
        )}
      </div>
      {unavailable && <p role="alert">{t('このリンク先を表示できません。')}{' '}
        {bots.length > 0 && <AdminLink className="button-link"
          href={selectedBot ? adminHref(bot, tab === 'handoffs' || tab === 'conversations' ? tab : 'documents') : '/admin/'}>
          {t('一覧に戻る')}
        </AdminLink>}
      </p>}
      {loaded && valid && selectedBot && (
        <CitationInspector.Provider value={source => <SourceSection key={view} bot={bot} source={source} request={request} />}>
          {tab === 'documents' ? (
            <Documents key={bot} bot={bot} view={view} selected={id} request={request} />
          ) : view === 'installations' ? (
            <Installations key={bot} bot={bot} request={request} />
          ) : view === 'conversations' ? (
            <ActiveConversations key={bot} bot={bot} selected={id} request={request} />
          ) : view === 'handoffs' ? (
            <Handoffs key={bot} bot={bot} selected={id} request={request} />
          ) : view === 'chat-settings' ? (
            <ChatSettings key={bot} bot={bot} request={request} />
          ) : null}
          <div hidden={view !== 'test-chat'}>
            <TestChat key={bot} bot={bot} request={request} expanded={view === 'test-chat'} />
          </div>
        </CitationInspector.Provider>
      )}
      {loaded && !bots.length && (
        <p>
          {canCreate
            ? t('管理するボットを追加してください。')
            : t('所属するボットがありません。運営者にお問い合わせください。')}
        </p>
      )}
    </div>
  );
}

function Documents({ bot, view, selected, request }: {
  bot: string; view: AdminView; selected: string; request: AdminRequest;
}) {
  const { t } = useMessages();
  const botPath = '/admin/bots/' + bot;
  const base = botPath + '/documents';
  const [docs, setDocs] = useState<Summary[]>([]);
  function saved(id: string, message: Message) {
    setRefresh(n => n + 1);
    const href = adminHref(bot, 'documents', id);
    setNotice({ href, message });
    navigateAdmin(href);
  }
  function removed(doc: Doc, stillOpen: boolean) {
    setDocs(items => items.filter(item => item.id !== doc.id));
    setRefresh(n => n + 1);
    if (!stillOpen) return;
    const href = adminHref(bot, 'documents');
    setNotice({ href, message: { message: '「{title}」を削除しました。', values: { title: doc.title } } });
    navigateAdmin(href, true);
  }
  const [listReady, setListReady] = useState(false),
    [refresh, setRefresh] = useState(0);
  const [listError, setListError] = useState('');
  const [notice, setNotice] = useState<{ href: string; message: Message } | null>(null);
  const href = adminHref(bot, view, selected);
  const working = !!selected || view !== 'documents';
  const listHeading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const previousWork = useRef(false);
  useEffect(() => {
    if (!working && previousWork.current && window.matchMedia('(max-width: 700px)').matches) {
      const target = opener.current?.isConnected ? opener.current : listHeading.current;
      target?.focus();
    }
    previousWork.current = working;
  }, [working]);
  useEffect(() => {
    setNotice(previous => previous?.href === href ? previous : null);
  }, [href]);
  useEffect(() => {
    const abort = new AbortController();
    request<Summary[]>(base, undefined, abort.signal)
      .then((items) => {
        if (abort.signal.aborted) return;
        setDocs(items);
        setListError('');
        setListReady(true);
      })
      .catch((e) => {
        if (!abort.signal.aborted) setListError(errorText(e));
      });
    return () => abort.abort();
  }, [base, request, refresh]);
  return (
    <div className={working ? 'documents-grid editing' : 'documents-grid'}>
      <section className="card document-list" onClickCapture={event => {
        if (event.target instanceof Element) opener.current = event.target.closest<HTMLElement>('a,button');
      }}>
        <div className="card-head">
          <h2 ref={listHeading} tabIndex={-1}>{t('案内資料')}</h2>
          <button className="secondary" onClick={() => navigateAdmin(adminHref(bot, 'imports'))}>
            {t('ファイル取り込み')}
          </button>
          <button className="secondary" onClick={() => navigateAdmin(adminHref(bot, 'new-document'))}>
            {t('新規登録')}
          </button>
          <button className="secondary" onClick={() => navigateAdmin(adminHref(bot, 'reference-sites'))}>{t('Web検索の優先参照先')}</button>
        </div>
        {listError && (
          <p role="alert">
            {t(listError)} <button onClick={() => setRefresh((n) => n + 1)}>{t('再読み込み')}</button>
          </p>
        )}
        {!listError && !docs.length && (
          <p>{listReady ? t('登録済みの資料はありません。') : t('読み込み中です。')}</p>
        )}
        <ul>
          {docs.map((d) => (
            <li key={d.id}>
              <AdminLink href={adminHref(bot, 'documents', d.id)} current={view === 'documents' && selected === d.id}>
                <strong>{d.title}</strong>
                <small>
                  <PublicationStatus doc={d} />
                </small>
              </AdminLink>
            </li>
          ))}
        </ul>
      </section>
      <section className="card document-editor">
        {notice?.href === href && <p role="status">{t(notice.message)}</p>}
        {working && <div className={selected ? undefined : 'mobile-document-back'}>
          <AdminLink className="button-link detail-back" href={adminHref(bot, 'documents')}>{t('資料一覧に戻る')}</AdminLink>
        </div>}
        {view === 'imports' && !selected ? (
          <FileImports base={botPath + '/imports'} target={null} request={request} onSaved={saved} />
        ) : view === 'reference-sites' ? (
          <ReferenceSites botPath={botPath} request={request} />
        ) : !selected && view !== 'new-document' ? (
          <p>{t('一覧から資料を選ぶと、詳細が表示されます。')}</p>
        ) : (
          <Editor
            key={view + selected}
            id={selected}
            base={base}
            importBase={botPath + '/imports'}
            importing={view === 'imports'}
            request={request}
            onSaved={saved}
            onImport={doc => navigateAdmin(adminHref(bot, 'imports', doc.id))}
            onDeleted={removed}
          />
        )}
      </section>
    </div>
  );
}

function Editor({
  id,
  base,
  request,
  onSaved,
  onImport,
  importBase,
  importing,
  onDeleted,
}: {
  id: string;
  base: string;
  request: AdminRequest;
  onSaved: (id: string, msg: Message) => void;
  onImport: (d: Doc) => void;
  importBase: string;
  importing: boolean;
  onDeleted: (d: Doc, stillOpen: boolean) => void;
}) {
  const { language, t } = useMessages();
  const [doc, setDoc] = useState<Doc | null>(null),
    [title, setTitle] = useState(''),
    [text, setText] = useState('');
  const [loading, setLoading] = useState(Boolean(id)),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [reload, setReload] = useState(0),
    [confirmAction, setConfirmAction] = useState<'stop' | 'delete' | null>(null);
  useEffect(() => {
    if (!id) return;
    const abort = new AbortController();
    setLoading(true);
    setError('');
    setConfirmAction(null);
    request<Doc>(base + '/' + id + '?view=summary', undefined, abort.signal)
      .then((d) => {
        if (abort.signal.aborted) return;
        setDoc(d);
        setTitle(d.title);
        setText(d.text ?? '');
        setLoading(false);
      })
      .catch((e) => {
        if (!abort.signal.aborted) {
          if (e instanceof AdminRequestFailure && (e.status === 403 || e.status === 404)) setDoc(null);
          setError(errorText(e));
          setLoading(false);
        }
      });
    return () => abort.abort();
  }, [base, id, request, reload]);

  // Ignore completions from an editor that the operator has already left.
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || (id && !doc)) return;
    setBusy(true);
    setError('');
    try {
      const saved = await request<{ documentId: string; version: number }>(base + '/direct', {
        title,
        text,
        publish: true,
        ...(doc ? { documentId: doc.id, expectedVersion: doc.version, resume: !doc.published } : {}),
      });
      if (!active.current) return;
      if (id) setReload(n => n + 1);
      onSaved(saved.documentId, { message: '第{version}版を公開しました。', values: { version: saved.version } });
    } catch (e) {
      if (active.current) setError(errorText(e));
    } finally {
      if (active.current) setBusy(false);
    }
  }
  async function applyAction(action: 'stop' | 'republish' | 'delete') {
    if (!doc || busy) return;
    setBusy(true);
    setError('');
    try {
      const path = base + '/' + id + '/' + action;
      if (action === 'delete') {
        await request(path, { expectedVersion: doc.version, confirmed: true, wasPublished: doc.published });
        onDeleted(doc, active.current);
        return;
      }
      const state = await request<{ published: boolean; stopId?: string }>(path, {
        expectedVersion: doc.version,
        ...(doc.kind === 'file' ? { expectedStopId: doc.stopId ?? null } : {}),
      });
      if (!active.current) return;
      setConfirmAction(null);
      setDoc({ ...doc, ...state });
      onSaved(id, state.published
        ? { message: '第{version}版を再公開しました。', values: { version: doc.version } }
        : '公開を停止しました。以降の回答には使われません。');
    } catch (e) {
      if (active.current) setError(errorText(e));
    } finally {
      if (active.current) setBusy(false);
    }
  }
  if (importing && doc) {
    return doc.kind === 'file'
      ? <FileImports base={importBase} target={doc} request={request} onSaved={onSaved} />
      : <p role="alert">{t('この資料にファイルを取り込むことはできません。')}</p>;
  }
  return (
    <>
      <DocumentHeading>{doc?.kind === 'file' ? doc.title : id ? t('資料の編集') : t('資料の新規登録')}</DocumentHeading>
      {error && (
        <p role="alert">
          {t(error)}{' '}
          {doc?.kind === 'file' && (
            <button className="secondary" disabled={busy} onClick={() => setReload(n => n + 1)}>{t('状態を更新')}</button>
          )}
        </p>
      )}
      {loading ? (
        <p>{t('資料を読み込み中です。')}</p>
      ) : (
        (!id || doc) && (
          <>
            {doc && (
              <p>
                <PublicationStatus doc={doc} />
              </p>
            )}
            {doc?.kind === 'file' ? (
              <>
                {doc.importId && (
                  <div className="document-original">
                    {doc.filename && <span>{t('原本ファイル名')} <bdi>{doc.filename}</bdi></span>}
                    <Original
                      path={importBase + '/' + doc.importId}
                      request={request}
                    />
                  </div>
                )}
                <div className="document-actions">
                  {!doc.published && doc.stopId && (
                    <button disabled={busy || !!confirmAction} onClick={() => applyAction('republish')}>
                      {t('この版を再公開する')}
                    </button>
                  )}
                  <button className={!doc.published && doc.stopId ? 'secondary' : undefined}
                    onClick={() => onImport(doc)} disabled={busy}>
                    {t('新しい版を取り込む')}
                  </button>
                </div>
                <SheetNames names={doc.sheetNames} />
              </>
            ) : (
              <form onSubmit={save}>
                <label htmlFor="document-title">{t('資料名')}</label>
                <input
                  id="document-title"
                  maxLength={120}
                  required
                  value={title}
                  disabled={busy}
                  onChange={(e) => setTitle(e.target.value)}
                />
                <label htmlFor="document-body">{t('本文')}</label>
                <textarea
                  id="document-body"
                  rows={9}
                  required
                  value={text}
                  disabled={busy}
                  onChange={(e) => setText(e.target.value)}
                />
                <small>{t('本文は256 KiBまで入力できます。Markdownの見出し（#、##など）は回答の出典に表示されます。')}</small>
                <button disabled={busy || !title.trim() || !text.trim()}>
                  {!doc ? t('公開する') : doc.published ? t('改定を公開') : t('再公開する')}
                </button>
              </form>
            )}
            {doc?.kind === 'direct' && doc.sections && (
              <details>
                <summary>{t('第{version}版の見出しと本文を確認', { version: doc.version })}</summary>
                <ol className="file-sections">
                  {doc.sections.map((section, i) => (
                    <li key={i}><strong>{sourceLocation(language, section)}</strong><pre>{section.text}</pre></li>
                  ))}
                </ol>
              </details>
            )}
            {doc && (
              <div className="stop">
                {confirmAction ? (
                  <>
                    <p>
                      {confirmAction === 'delete'
                        ? t(doc.kind === 'file'
                          ? '「{title}」のすべての版と、取り込み中の新版や原本を削除します。削除後は元に戻せません。'
                          : '「{title}」のすべての版を削除します。削除後は元に戻せません。', { title: doc.title })
                        : t('「{title}」を回答の対象から外しますか？', { title: doc.title })}
                    </p>
                    <button disabled={busy} className="danger" onClick={() => applyAction(confirmAction)}>
                      {confirmAction === 'delete' ? t('削除を確定') : t('公開停止を確定')}
                    </button>
                    <button disabled={busy} className="secondary" onClick={() => setConfirmAction(null)}>
                      {t('キャンセル')}
                    </button>
                  </>
                ) : (
                  <>
                    {doc.published && (
                      <button
                        className="secondary"
                        disabled={busy}
                        onClick={() => setConfirmAction('stop')}
                      >
                        {t('公開を停止')}
                      </button>
                    )}
                    <button
                      className="secondary"
                      disabled={busy}
                      onClick={() => setConfirmAction('delete')}
                    >
                      {t('資料を削除')}
                    </button>
                  </>
                )}
              </div>
            )}
          </>
        )
      )}
    </>
  );
}
