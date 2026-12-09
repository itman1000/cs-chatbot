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
    '"\n  data-csrf="現在のセッションのCSRFトークン"></script>';
  return (
    <section className="card installation-settings">
      <h2>設置先設定</h2>
      <form onSubmit={register}>
        <label htmlFor="site-origin">設置先オリジン</label>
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
        <button disabled={busy || !origin.trim() || !!issued}>登録して連携キーを発行</button>
      </form>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
      {issued && (
        <section className="issued-key">
          <label htmlFor="issued-key">{issued.origin} の連携キー</label>
          <input
            id="issued-key"
            autoComplete="off"
            spellCheck={false}
            readOnly
            value={issued.key}
            onFocus={(e) => e.currentTarget.select()}
          />
          <p>
            キーの表示を閉じる前に、設置先サーバーの <code>INSTALLATION_KEY</code> に保存してください。
          </p>
          <button className="secondary" onClick={() => setIssued(null)}>
            キーの表示を閉じる
          </button>
        </section>
      )}
      <h3>登録済みの設置先</h3>
      {listError && (
        <p role="alert">
          {listError}{' '}
          <button className="secondary" onClick={() => setRefresh((n) => n + 1)}>
            一覧を再読み込み
          </button>
        </p>
      )}
      {!listError && !sites?.length && (
        <p>{sites ? '登録済みの設置先はありません。' : '設置先を読み込み中です。'}</p>
      )}
      <ul className="installation-list">
        {sites?.map((site) => (
          <li key={site.id}>
            <strong>{site.origin}</strong> · {site.revoked ? '失効済み' : '有効'}
            <small>設置先ID {site.id}</small>
            {!site.revoked &&
              (confirm?.site.id === site.id ? (
                <>
                  <p>
                    {confirm.action === 'rotate'
                      ? 'キーを交換すると、現在のキーが使えなくなります。発行された新しいキーを、設置先サーバーに設定してください。'
                      : '連携キーを失効させると、この設置先からチャットを利用できなくなります。失効したキーは復元できません。'}
                  </p>
                  <button
                    className="danger"
                    disabled={busy}
                    onClick={() => change(confirm.site, confirm.action)}
                  >
                    {confirm.action === 'rotate' ? '交換を確定' : '失効を確定'}
                  </button>
                  <button className="secondary" disabled={busy} onClick={() => setConfirm(null)}>
                    キャンセル
                  </button>
                </>
              ) : (
                <>
                  <button
                    className="secondary"
                    disabled={busy || !!issued}
                    onClick={() => setConfirm({ site, action: 'rotate' })}
                  >
                    キーを交換
                  </button>
                  <button
                    className="secondary"
                    disabled={busy || !!issued}
                    onClick={() => setConfirm({ site, action: 'revoke' })}
                  >
                    キーを失効
                  </button>
                </>
              ))}
          </li>
        ))}
      </ul>
      <h3>埋め込みコード</h3>
      <p>
        利用者がログインした後に表示するページに、このコードを追加します。<code>data-csrf</code>{' '}
        には、その利用者のセッションに発行したCSRFトークンを設定してください。設置先サーバーの{' '}
        <code>/support-api</code> でログイン状態とトークンを確認し、チャットAPIへ中継します。
      </p>
      <pre>{snippet}</pre>
    </section>
  );
}
