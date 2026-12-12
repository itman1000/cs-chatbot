import { useMessages } from '../i18n';
import { localeTag } from '../messages';
import { AdminLink } from './admin-link';
import { adminHref, navigateAdmin } from './navigation';
import { useEffect, useState, type FormEvent } from 'react';
import type { AdminRequest } from './workspace';
import { AdminRequestFailure, settingsLoadError } from './request-error';
import { mailStatus, type MailState } from '../chat/mail-status';
import { ChatTurn, type Turn } from '../chat/turn';
import { useActiveSnapshot, type Snapshot } from './use-active-snapshot';

interface Settings { email: string; days: number; version: number }
interface List extends Snapshot {
  items: { id: string; summary: string; acceptedAt: string }[];
  next: string | null;
}
interface Detail extends Snapshot {
  summary: string; attemptedSteps?: string; replyTo: string; acceptedAt: string; expiresAt: string; handledAt: string | null; turns: Turn[];
  recipient: string | null;
  mailAttempts: { id: string; number: number; state: MailState; simulated: boolean; createdAt: string; startedAt: string | null;
    finishedAt: string | null; reason: string | null; needsReview: boolean;
    review: { at: string; by: string; evidence: string } | null }[];
}


function HandoffSettings({ base, request }: { base: string; request: AdminRequest }) {
  const { t } = useMessages();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [email, setEmail] = useState(''), [days, setDays] = useState('');
  const [notice, setNotice] = useState<{ role: 'alert' | 'status'; text: string } | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'saving' | 'unavailable'>('loading');
  useEffect(() => {
    const controller = new AbortController();
    setStatus('loading');
    setNotice(null);
    request<Settings>(base, undefined, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setSettings(data); setEmail(data.email); setDays(String(data.days));
      setStatus('ready');
    }).catch(e => {
      if (controller.signal.aborted) return;
      setNotice({ role: 'alert', text: settingsLoadError(e, '受付設定') });
      setStatus('unavailable');
    });
    return () => controller.abort();
  }, [base, request]);
  async function save(e: FormEvent) {
    e.preventDefault();
    if (!settings || status !== 'ready') return;
    setStatus('saving'); setNotice(null);
    try {
      const saved = await request<Settings>(base, { email: email.trim(), days: Number(days), expectedVersion: settings.version });
      setSettings(saved); setEmail(saved.email); setDays(String(saved.days)); setNotice({ role: 'status', text: '受付設定を保存しました。' });
      setStatus('ready');
    } catch (e) {
      setStatus(e instanceof AdminRequestFailure && e.status === 409 ? 'unavailable' : 'ready');
      setNotice({ role: 'alert', text: e instanceof Error ? e.message : '受付設定を保存できませんでした。' });
    }
  }
  return <details className="card"><summary>{t('引き継ぎの受付設定')}</summary>
    <form onSubmit={save}>
      {status === 'loading' && <p>{t('受付設定を読み込み中です。')}</p>}
      {settings && <>
        <label>{t('担当者に通知するメールアドレス')}<input type="email" maxLength={254} value={email} disabled={status !== 'ready'}
          onChange={e => { setEmail(e.target.value); setNotice(null); }} /></label>
        <p>{t('利用者が「担当者に相談する」から相談を送ると、このアドレスに通知メールが届きます。')}</p>
        <p className={settings.email && !email.trim() ? 'form-warning' : undefined}>
          {settings.email && !email.trim() && <strong>{t('受付停止の確認')} </strong>}{t('通知先を空欄で保存すると、新しい相談の受付を停止します。')}
        </p>
        <label>{t('依頼を受け付けてから保存する日数')}<input type="number" required min="1" step="1" max="1491308"
          value={days} disabled={status !== 'ready'} onChange={e => { setDays(e.target.value); setNotice(null); }} /></label>
      </>}
      <button className="settings-submit" type="submit"
        disabled={status !== 'ready' || !settings || (email.trim() === settings.email && Number(days) === settings.days)}>
        {status === 'saving' ? t('保存中…') : t('受付設定を保存')}
      </button>
      {notice && <p role={notice.role}>{t(notice.text)}</p>}
    </form>
  </details>;
}
function HandoffList({ path, request, bot, emptyMessage, previous, next }: {
  path: string; request: AdminRequest; bot: string; emptyMessage: string; previous?: () => void; next: (cursor: string) => void;
}) {
  const { language, t } = useMessages();
  const date = (value: string) => new Date(value).toLocaleString(localeTag(language));
  const { data, error } = useActiveSnapshot<List>(path, request);
  return <>
    {error && <p role="alert">{t(error)}</p>}
    {!error && !data && <p>{t('依頼を読み込み中です。')}</p>}
    {data && (data.items.length ? <ul>{data.items.map(item =>
      <li key={item.id}><AdminLink href={adminHref(bot, 'handoffs', item.id)}>{item.summary}<small>{t('{date} 受付', { date: date(item.acceptedAt) })}</small></AdminLink></li>
    )}</ul> : <p>{emptyMessage}</p>)}
    <div className="conversation-pages">
      {previous && <button className="secondary" onClick={previous}>{t('前のページ')}</button>}
      {data?.next && <button className="secondary" onClick={() => next(data.next!)}>{t('次のページ')}</button>}
    </div>
  </>;
}
function MailReviewForm({ record }: { record: (outcome: string, evidence: string) => Promise<void> }) {
  const { t } = useMessages();
  const [outcome, setOutcome] = useState('');
  const [evidence, setEvidence] = useState('');
  const [saving, setSaving] = useState(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!outcome || !evidence.trim() || saving) return;
    setSaving(true);
    try { await record(outcome, evidence.trim()); }
    finally { setSaving(false); }
  }
  return <form onSubmit={submit}>
    <p>{t('配信サービスの記録を見て、このメールが受け付けられたか確認してください。判断できない場合も、配信結果を「要確認」のままにして、相談への対応を進められます。')}</p>
    <label>{t('配信サービスで確認した結果')}
      <select required value={outcome} onChange={e => setOutcome(e.target.value)} disabled={saving}>
        <option value="">{t('結果を選択')}</option>
        <option value="accepted">{t('受け付けられていた')}</option>
        <option value="not_accepted">{t('受け付けられていなかった')}</option>
      </select>
    </label>
    <label>{t('確認に使った記録（メールID、ログID、サポート回答の参照番号など）')}
      <input required maxLength={300} value={evidence} onChange={e => setEvidence(e.target.value)} disabled={saving} />
    </label>
    <button type="submit" disabled={saving || !outcome || !evidence.trim()}>{saving ? t('記録中…') : t('照合結果を記録する')}</button>
  </form>;
}

function HandoffDetail({ path, request, back }: { path: string; request: AdminRequest; back: () => void }) {
  const { language, t } = useMessages();
  const date = (value: string) => new Date(value).toLocaleString(localeTag(language));
  const { data, error, refresh } = useActiveSnapshot<Detail>(path, request);
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [mailNotice, setMailNotice] = useState('');
  const latest = data?.mailAttempts[0];
  async function recordReview(outcome: string, evidence: string) {
    if (!latest?.needsReview) return;
    setMailNotice('');
    try {
      await request(path + '/reconcile-mail', { attemptId: latest.id, outcome, evidence });
      setMailNotice('照合結果を記録しました。');
      refresh();
    } catch (error) {
      setMailNotice(error instanceof Error ? error.message : '照合結果を記録できませんでした。');
      if (error instanceof AdminRequestFailure && [404, 409].includes(error.status)) refresh();
    }
  }
  async function retryMail() {
    if (retrying || latest?.state !== 'failed') return;
    setRetrying(true); setMailNotice('');
    try {
      await request(path + '/retry-mail', { failedAttemptId: latest.id });
      setMailNotice('再送を受け付けました。');
    } catch (error) {
      setMailNotice(error instanceof Error ? error.message : '再送を受け付けられませんでした。');
    } finally {
      setRetrying(false); refresh();
    }
  }
  async function markHandled() {
    if (marking || !data || data.handledAt) return;
    setMarking(true); setMarkError('');
    try {
      await request(path + '/handled', {});
    } catch (e) {
      setMarkError(e instanceof Error ? e.message : '対応状況を更新できませんでした。');
    } finally {
      setMarking(false);
      refresh();
    }
  }
  return <section className="card active-conversation">
    <button type="button" className="secondary detail-back" onClick={back}>{t('依頼一覧に戻る')}</button>
    <h2>{t('引き継ぎ内容')}</h2>
    {error && <p role="alert">{t(error)}</p>}
    {!error && !data && <p>{t('依頼を読み込み中です。')}</p>}
    {data && <><div className="card-head">
      <p role="status">{data.handledAt ? t('対応済み（{date}）', { date: date(data.handledAt) }) : t('未対応')}</p>
      {!data.handledAt && <button type="button" disabled={marking} onClick={markHandled}>
        {marking ? t('更新中…') : t('対応済みにする')}
      </button>}
    </div>
    {markError && !data.handledAt && <p role="alert">{t(markError)}</p>}
    <dl>
      <dt>{t('返信先')}</dt><dd>{data.replyTo}</dd><dt>{t('相談内容')}</dt><dd className="handoff-text">{data.summary}</dd>
      {data.attemptedSteps && <><dt>{t('試した手順')}</dt><dd className="handoff-text">{data.attemptedSteps}</dd></>}
      <dt>{t('受付日時')}</dt><dd>{date(data.acceptedAt)}</dd><dt>{t('保存期限')}</dt><dd>{date(data.expiresAt)}</dd>
    </dl><h3>{t('担当者への通知メール')}</h3>
    {data.recipient && <p>{t('通知先')} {data.recipient}</p>}
    <ol>{data.mailAttempts.map(a => <li key={a.id}>
      {t('{number}回目 · {state}', { number: a.number, state: a.needsReview
        ? t('要確認（自動再試行終了）') + (a.simulated ? t('（テスト配信）') : '')
        : mailStatus(a.state, a.simulated, language) })}
      <dl>
        <dt>{t('配信試行ID')}</dt><dd>{a.id}</dd>
        {a.startedAt && <><dt>{t('最初に送信を試みた日時')}</dt><dd>{date(a.startedAt)}</dd></>}
        {a.review ? <>
          <dt>{t('照合結果を記録した日時')}</dt><dd>{date(a.review.at)}</dd>
          <dt>{t('確認者ID')}</dt><dd>{a.review.by}</dd>
          <dt>{t('確認に使った記録')}</dt><dd>{a.review.evidence}</dd>
        </> : <><dt>{a.finishedAt ? t('結果が確定した日時') : t('配信処理を登録した日時')}</dt><dd>{date(a.finishedAt ?? a.createdAt)}</dd></>}
      </dl>
    </li>)}</ol>
    {latest?.needsReview && <MailReviewForm key={latest.id} record={recordReview} />}
    {latest?.state === 'checking' && !latest.needsReview && <p>{t('配信サービスがメールを受け付けたか確認しています。二重に送らないよう、結果が分かるまで再送は保留します。')}</p>}
    {latest?.state === 'failed' && <>
      <p>{latest.reason === 'mailpit_offline' ? t('Mailpitを起動してから再送してください。')
        : latest.reason === 'confirmed_not_accepted' ? t('配信サービスがメールを受け付けていなかったことを確認しました。通知が必要な場合は、上記のアドレスに再送できます。')
        : latest.reason === 'worker_failed' ? t('メール配信の設定とワーカーの稼働状況を確認してください。')
        : t('配信サービスがメールを受け付けませんでした。宛先と送信元の設定を確認してください。')}</p>
      <button type="button" disabled={retrying} onClick={retryMail}>{retrying ? t('再送を依頼中…') : t('メールを再送する')}</button>
    </>}
    {mailNotice && <p role="status">{t(mailNotice)}</p>}
    <h3>{t('利用者との会話')}</h3>{data.turns.map(t => <ChatTurn key={t.jobId} turn={t} showSources showSpeaker />)}</>}
  </section>;
}
export function Handoffs({ bot, request, selected }: { bot: string; request: AdminRequest; selected: string }) {
  const { t } = useMessages();
  const base = '/admin/bots/' + bot;
  const [state, setState] = useState<'pending' | 'handled'>('pending');
  const [pages, setPages] = useState(['']);
  const cursor = pages[pages.length - 1];
  const params = new URLSearchParams({ state });
  if (cursor) params.set('before', cursor);
  return <>{selected ?
    <HandoffDetail key={selected} path={base + '/handoffs/' + selected} request={request} back={() => navigateAdmin(adminHref(bot, 'handoffs'))} /> :
    <><section className="card document-list">
      <div className="card-head">
        <h2>{t('引き継ぎ依頼')}</h2>
        <label>{t('対応状況')}
          <select value={state} onChange={e => {
            setState(e.target.value === 'handled' ? 'handled' : 'pending');
            setPages(['']);
          }}>
            <option value="pending">{t('未対応')}</option>
            <option value="handled">{t('対応済み')}</option>
          </select>
        </label>
      </div>
      <HandoffList key={params.toString()} path={base + '/handoffs?' + params} request={request}
        emptyMessage={cursor ? t('このページに依頼はありません。') : state === 'pending' ? t('未対応の依頼はありません。') : t('対応済みの依頼はありません。')}
        bot={bot} previous={pages.length > 1 ? () => setPages(p => p.slice(0, -1)) : undefined}
        next={c => setPages(p => [...p, c])} />
      </section>
      <HandoffSettings base={base + '/handoff-settings'} request={request} /></>}
  </>;
}
