import { useMessages } from '../i18n';
import { useMemo, useRef, useState, type FormEvent } from 'react';
import { attemptedStepsDraft } from '../../supabase/functions/_shared/attempted-steps';
import type { ChatCall } from './conversation';
import type { Turn } from './turn';

export function Handoff({ path, call, turns, count, suggested, test, activity, refresh, ended }: {
  path: string; call: ChatCall; turns: Turn[]; count: number; suggested: boolean;
  test: boolean; activity: () => void; refresh: () => void; ended: () => void;
}) {
  const { t } = useMessages();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [summary, setSummary] = useState('');
  const [editedSteps, setEditedSteps] = useState<string | null>(null);
  const draft = useMemo(() => open ? attemptedStepsDraft(turns) : null, [open, turns]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  // An interrupted response can follow a committed request. Retry that exact
  // submission before allowing edits or starting another request.
  const pending = useRef<{ id: string; steps: string } | null>(null);
  const steps = pending.current?.steps ?? editedSteps ?? draft?.text ?? '';
  const lock = useRef(false);
  async function confirm(event: FormEvent) {
    event.preventDefault();
    if (lock.current || !summary.trim() || !email.trim()) return;
    lock.current = true;
    setBusy(true);
    setNotice('');
    pending.current ??= { id: crypto.randomUUID(), steps };
    try {
      const result = await call(path, 'POST', { requestId: pending.current.id, replyTo: email.trim(),
        summary: summary.trim(), attemptedSteps: pending.current.steps.trim(), consented: true });
      if (result.errorStatus === 410 || result.errorStatus === 404) return ended();
      if (result.errorStatus) {
        if (result.errorStatus < 500) pending.current = null;
        if (result.errorStatus === 409) refresh();
        setNotice(result.errorStatus === 429 ? '相談が集中しています。少し待ってから、もう一度送信してください。'
          : result.errorStatus === 409 ? 'ただいま、この相談を受け付けることができません。'
          : result.errorStatus < 500 ? '返信先と相談内容を確認してください。'
          : '相談が届いたか確認できませんでした。同じ内容でもう一度送れます。');
        return;
      }
      pending.current = null;
      setOpen(false);
      setEmail('');
      setSummary('');
      setNotice(test ? 'テスト用の相談を受け付けました。' : '担当者への相談を受け付けました。');
      refresh();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return <section className="handoff" aria-label={t('担当者への相談')}>
    {!open && <>
      {suggested && !count && <p>{t('「担当者に相談する」から、内容を確認して相談を送れます。')}</p>}
      <button type="button" className="secondary" onClick={() => {
        activity();
        setEditedSteps(null);
        setSummary(turns.at(-1)?.question ?? ''); setNotice(''); setOpen(true);
      }}>{count ? t('別の相談をする') : t('担当者に相談する')}</button>
    </>}
    {open && <form onSubmit={confirm} onChange={activity}>
      <label>{t('相談内容')}<textarea autoFocus required maxLength={4000} rows={2} value={summary}
        disabled={busy || !!pending.current} onChange={e => setSummary(e.target.value)} /></label>
      <label>{t('試した手順（任意）')}<textarea maxLength={4000} rows={3} value={steps}
        placeholder={t('試した操作と、その結果を入力してください')}
        disabled={busy || !!pending.current} onChange={e => setEditedSteps(e.target.value)} /></label>
      {editedSteps === null && !pending.current && <>
        {turns.some(t => t.status === 'pending' || t.status === 'working') &&
          <p role="status">{t('回答を準備しています。会話で伝えた訂正は、この欄を編集するまでは自動で反映されます。')}</p>}
        {draft?.limited && <p>{t('表示できるのは4,000文字までです。担当者に伝えたい手順を選んでください。')}</p>}
      </>}
      <label>{t('返信先メールアドレス')}<input required type="email" maxLength={254} value={email}
        disabled={busy || !!pending.current} onChange={e => setEmail(e.target.value)} /></label>
      <p>{test ? t('回答テストでは、相談の受付を試せます。') : t('送信すると、相談内容・返信先・このチャットの履歴が担当者に共有されます。')}</p>
      <div className="handoff-actions">
        <button type="submit" disabled={busy || !summary.trim() || !email.trim()}>{busy ? t('送信中…') : t('相談内容を送る')}</button>
        <button type="button" className="secondary" disabled={busy || !!pending.current} onClick={() => {
          activity();
          setOpen(false); setEmail(''); setSummary(''); setNotice('');
        }}>{t('キャンセル')}</button>
      </div>
    </form>}
    {notice && <p role="status">{t(notice)}</p>}
  </section>;
}
