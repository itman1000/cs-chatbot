import { useMessages } from '../i18n';
import { useEffect, useRef, useState } from 'react';
import { DocumentHeading } from './document-heading';
import { settingsLoadError } from './request-error';
import type { AdminRequest } from './workspace';

interface Site {
  id: string;
  url: string;
}

export function ReferenceSites({ botPath, request }: {
  botPath: string;
  request: AdminRequest;
}) {
  const { t } = useMessages();
  const sitesPath = botPath + '/reference-sites';
  const [url, setUrl] = useState('');
  const [sites, setSites] = useState<Site[] | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [pending, setPending] = useState<'register' | 'remove' | null>(null);
  const busy = pending !== null;
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [listError, setListError] = useState('');
  const mutation = useRef<AbortController | null>(null);
  useEffect(() => () => mutation.current?.abort(), []);

  useEffect(() => {
    const abort = new AbortController();
    request<Site[]>(sitesPath, undefined, abort.signal)
      .then(items => {
        if (!abort.signal.aborted) { setSites(items); setListError(''); }
      })
      .catch(e => {
        if (!abort.signal.aborted) setListError(settingsLoadError(e, '登録済みのサイト'));
      });
    return () => abort.abort();
  }, [sitesPath, request, refresh]);

  async function apply(site?: Site) {
    if (mutation.current) return;
    const abort = new AbortController();
    mutation.current = abort;
    setPending(site ? 'remove' : 'register');
    setNotice('');
    setError('');
    try {
      if (site) {
        const { removed } = await request<{ removed: boolean }>(sitesPath + '/' + site.id + '/remove', {}, abort.signal);
        if (!abort.signal.aborted) setNotice(removed ? '優先参照先の登録を解除しました。' : 'このサイトの登録はすでに解除されています。');
      } else {
        const { added } = await request<{ added: boolean }>(sitesPath, { url }, abort.signal);
        if (abort.signal.aborted) return;
        setNotice(added ? '優先参照先に登録しました。' : 'このサイトは登録済みです。');
        setUrl('');
      }
    } catch (e) {
      if (!abort.signal.aborted) setError(e instanceof Error ? e.message : '通信に失敗しました。');
    } finally {
      mutation.current = null;
      if (!abort.signal.aborted) {
        setPending(null);
        setRefresh(n => n + 1);
      }
    }
  }

  return (
    <div>
      <DocumentHeading>{t('Web検索の優先参照先')}</DocumentHeading>
      <form onSubmit={event => { event.preventDefault(); void apply(); }}>
        <label>{t('サイトのURL')}
          <input type="url" required value={url} disabled={busy} onChange={e => setUrl(e.target.value)} />
        </label>
        <p>{t('案内資料だけでは回答できないときや、最新情報を確認するときに、質問に関連する登録先のページを優先して調べます。')}</p>
        <button disabled={busy || !url.trim()}>{pending === 'register' ? t('登録中…') : t('サイトを登録')}</button>
      </form>
      {error && <p role="alert">{t(error)}</p>}
      {notice && <p role="status">{t(notice)}</p>}
      <section className="research-sites">
        <h3>{t('登録済みのサイト')}</h3>
        {listError ? <p role="alert">{t(listError)}</p> : sites === null ? <p>{t('読み込み中です。')}</p> : sites.length ? (
          <ul className="installation-list">
            {sites.map(site => (
              <li key={site.id}>
                <span>{site.url}</span>
                <button className="secondary" disabled={busy} onClick={() => apply(site)}
                  aria-label={t('{url}の登録を解除', { url: site.url })}>{t('登録を解除')}</button>
              </li>
            ))}
          </ul>
        ) : <p>{t('サイトはまだ登録されていません。')}</p>}
      </section>
    </div>
  );
}
