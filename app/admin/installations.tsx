import { useMessages } from '../i18n';
import { useState, useEffect, useRef, type FormEvent } from 'react';
import type { AdminRequest } from './workspace';

interface Site {
  id: string;
  origin: string;
  version: number;
  revoked: boolean;
}
type Action = 'rotate' | 'revoke';
type Issued = { installationId: string; key: string | null };
const errorText = (e: unknown) => (e instanceof Error ? e.message : '設置先を更新できませんでした。');

export function Installations({ bot, request }: { bot: string; request: AdminRequest }) {
  const { t } = useMessages();
  const base = '/admin/bots/' + bot + '/installations';
  const [sites, setSites] = useState<Site[] | null>(null);
  const [origin, setOrigin] = useState(''),
    [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<{ origin: string; key: string } | null>(null);
  const [confirm, setConfirm] = useState<{ site: Site; action: Action } | null>(null);
  const [notice, setNotice] = useState(''),
    [error, setError] = useState(''),
    [listError, setListError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const requestId = useRef('');
  useEffect(() => {
    const controller = new AbortController();
    request<Site[]>(base, undefined, controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) {
          setSites(items);
          setListError('');
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setListError(errorText(e));
      });
    return () => controller.abort();
  }, [base, request, refresh]);

  async function register(event: FormEvent) {
    event.preventDefault();
    if (busy || !origin.trim()) return;
    setBusy(true);
    setNotice('');
    setError('');
    setConfirm(null);
    requestId.current ||= crypto.randomUUID();
    try {
      const result = await request<Issued>(base, {
        origin: origin.trim(),
        requestId: requestId.current,
      });
      if (result.key) setIssued({ origin: origin.trim(), key: result.key });
      setNotice(
        result.key
          ? '設置先を登録しました。'
          : 'この設置先は登録済みです。連携キーを保存できなかった場合は、一覧からキーを交換してください。',
      );
      setOrigin('');
      requestId.current = '';
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  }

  async function change(site: Site, action: Action) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await request<{ key?: string }>(base + '/' + site.id + '/' + action, {
        expectedVersion: site.version,
      });
      if (result.key) setIssued({ origin: site.origin, key: result.key });
      setNotice(action === 'rotate' ? '連携キーを交換しました。' : '連携キーを失効しました。');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setConfirm(null);
      setBusy(false);
      setRefresh((n) => n + 1);
    }
  }

  const snippet =
    '<script src="' +
    window.location.origin +
    '/embed.js"\n  data-bot="' +
    bot +
    '"\n  data-csrf="' + t('現在のセッションのCSRFトークン') + '"></script>';
  return (
    <section className="card installation-settings">
      <h2>{t('設置先設定')}</h2>
      <form onSubmit={register}>
        <label htmlFor="site-origin">{t('設置先オリジン')}</label>
        <input
          id="site-origin"
          type="url"
          placeholder="https://app.example.com"
          required
          value={origin}
          disabled={busy}
          onChange={(e) => {
            setOrigin(e.target.value);
            requestId.current = '';
          }}
        />
        <button disabled={busy || !origin.trim() || !!issued}>{t('登録して連携キーを発行')}</button>
      </form>
      {notice && <p role="status">{t(notice)}</p>}
      {error && <p role="alert">{t(error)}</p>}
      {issued && (
        <section className="issued-key">
          <label htmlFor="issued-key">{t('{origin}の連携キー', { origin: issued.origin })}</label>
          <input
            id="issued-key"
            autoComplete="off"
            spellCheck={false}
            readOnly
            value={issued.key}
            onFocus={(e) => e.currentTarget.select()}
          />
          <p>
            {t('キーの表示を閉じる前に、設置先サーバーの {variable} に保存してください。', { variable: 'INSTALLATION_KEY' })}
          </p>
          <button className="secondary" onClick={() => setIssued(null)}>
            {t('キーの表示を閉じる')}
          </button>
        </section>
      )}
      <h3>{t('登録済みの設置先')}</h3>
      {listError && (
        <p role="alert">
          {t(listError)}{' '}
          <button className="secondary" onClick={() => setRefresh((n) => n + 1)}>
            {t('一覧を再読み込み')}
          </button>
        </p>
      )}
      {!listError && !sites?.length && (
        <p>{sites ? t('登録済みの設置先はありません。') : t('設置先を読み込み中です。')}</p>
      )}
      <ul className="installation-list">
        {sites?.map((site) => (
          <li key={site.id}>
            <strong>{site.origin}</strong> · {site.revoked ? t('失効済み') : t('有効')}
            <small>{t('設置先ID')} {site.id}</small>
            {!site.revoked &&
              (confirm?.site.id === site.id ? (
                <>
                  <p>
                    {confirm.action === 'rotate'
                      ? t('キーを交換すると、現在のキーが使えなくなります。発行された新しいキーを、設置先サーバーに設定してください。')
                      : t('連携キーを失効させると、この設置先からチャットを利用できなくなります。失効したキーは復元できません。')}
                  </p>
                  <button
                    className="danger"
                    disabled={busy}
                    onClick={() => change(confirm.site, confirm.action)}
                  >
                    {confirm.action === 'rotate' ? t('交換を確定') : t('失効を確定')}
                  </button>
                  <button className="secondary" disabled={busy} onClick={() => setConfirm(null)}>
                    {t('キャンセル')}
                  </button>
                </>
              ) : (
                <>
                  <button
                    className="secondary"
                    disabled={busy || !!issued}
                    onClick={() => setConfirm({ site, action: 'rotate' })}
                  >
                    {t('キーを交換')}
                  </button>
                  <button
                    className="secondary"
                    disabled={busy || !!issued}
                    onClick={() => setConfirm({ site, action: 'revoke' })}
                  >
                    {t('キーを失効')}
                  </button>
                </>
              ))}
          </li>
        ))}
      </ul>
      <h3>{t('埋め込みコード')}</h3>
      <p>{t('利用者がログインした後に表示するページに、このコードを追加します。')} {' '}
        {t('{token} には、その利用者のセッションに発行したCSRFトークンを設定してください。設置先サーバーの {path} でログイン状態とトークンを確認し、チャットAPIへ中継します。', {
          token: 'data-csrf', path: '/support-api',
        })}
      </p>
      <pre>{snippet}</pre>
    </section>
  );
}
