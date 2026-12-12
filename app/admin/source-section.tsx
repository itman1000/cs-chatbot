import { useMessages } from '../i18n';
import { useEffect, useState } from 'react';
import type { DocumentSource } from '../chat/turn';
import { Original } from './file-imports';
import type { AdminRequest } from './workspace';

interface SectionDetail {
  text?: string;
  filename?: string;
  importId?: string;
}

export function SourceSection({ bot, source, request }: { bot: string; source: DocumentSource; request: AdminRequest }) {
  const { t } = useMessages();
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<SectionDetail>();
  const [error, setError] = useState('');
  const base = '/admin/bots/' + bot;
  const path = base + '/documents/' + source.documentId + '/versions/' + source.version + '/sections/' + source.sectionId;
  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    request<SectionDetail>(path, undefined, abort.signal).then(data => {
      if (!abort.signal.aborted) setDetail(data);
    }).catch(e => {
      if (!abort.signal.aborted) setError(e instanceof Error ? e.message : '引用箇所を読み込めませんでした。');
    });
    return () => abort.abort();
  }, [open, path, request]);
  return <div className="source-section">
    <button type="button" className="secondary" aria-expanded={open} onClick={() => {
      setDetail(undefined);
      setError('');
      setOpen(!open);
    }}>{open ? t('引用箇所を閉じる') : t('引用箇所を確認')}</button>
    {open && <>
      {error && <p role="alert">{t(error)}</p>}
      {!error && !detail && <p role="status">{t('引用箇所を読み込み中です。')}</p>}
      {detail?.text && <blockquote>{detail.text}</blockquote>}
      {detail?.importId && <div>{detail.filename} <Original path={base + '/imports/' + detail.importId} request={request} /></div>}
      <details><summary>{t('照合用のID')}</summary><div>{t('資料ID')} {source.documentId}</div><div>{t('引用箇所のID')} {source.sectionId}</div></details>
    </>}
  </div>;
}
