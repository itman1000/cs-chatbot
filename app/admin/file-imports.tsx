import { useMessages } from '../i18n';
import type { Message } from '../messages';
import { excelFormat, originalFormat, pdfFormat } from '../../supabase/functions/_shared/file-formats';
import { useEffect, useRef, useState, type ComponentPropsWithRef, type FormEvent, type ReactNode, type Ref } from 'react';
import { AdminRequestFailure } from './request-error';
import { DocumentHeading } from './document-heading';
import type { AdminRequest } from './workspace';

interface Target {
  id: string;
  title: string;
  version: number;
  published: boolean;
}
interface Draft {
  id: string;
  documentId: string;
  filename: string;
  title: string;
  version: number;
  size: number;
  status: string;
  error: string | null;
  sheetNames?: string[];
}
const states: Record<string, string> = {
  uploading: 'アップロード待ち',
  queued: '取り込み待ち',
  processing: '取り込み中',
  review: '公開待ち',
  failed: '取り込み失敗',
  published: '公開済み',
};
const textFileTypes = 'テキスト（.txt）・Markdown（.md）';
const imageFileTypes = 'PNG・JPEG・WebP';
const otherFileTypes = 'Word（.docx）・Excel（.xlsx）・PDF・{images}';
const errors: Record<string, string> = {
  invalid_image: '画像を読み取れませんでした。{formats}のいずれかの形式で保存し直してください。',
  animated_image: 'この画像はアニメーション形式です。案内に使うコマを静止画像として保存し、取り込んでください。',
  image_unreadable: '画像から案内に使える内容を読み取れませんでした。文字や図がはっきり見える画像を用意してください。',
  image_ocr_disabled:
    '画像の読み取りが無効になっています。取り込み用のOpenAI APIキーとモデル設定を確認し、もう一度お試しください。',
  image_ocr_unavailable: '画像の読み取りサービスを利用できませんでした。設定を確認し、もう一度お試しください。',
  image_ocr_incomplete: '画像の読み取りが途中で止まりました。もう一度お試しください。',
  invalid_image_ocr: '画像の読み取り結果を確認できませんでした。もう一度お試しください。',
  pdf_page_unreadable:
    '文字を読み取れないページがあります。取り込み用の文字認識（OCR）を設定するか、文字を選択できるPDFを用意してください。',
  pdf_ocr_unavailable: 'PDFの文字認識サービスに接続できませんでした。設定を確認し、もう一度お試しください。',
  pdf_ocr_incomplete: 'PDFの文字認識が途中で止まりました。もう一度お試しください。',
  invalid_pdf_ocr: 'PDFの文字認識結果を確認できませんでした。もう一度お試しください。',
  invalid_pdf: 'PDFを読み取れませんでした。パスワードで保護されている場合は、保護を解除して保存し直してください。',
  pdf_too_many_pages: 'PDFは{pages}ページまでです。分割して登録してください。',
  pdf_too_complex: 'PDFの文字情報が読み取り上限を超えています。PDFを分けて登録してください。',
  invalid_xlsx: 'Excelファイルを読み取れませんでした。パスワードで保護されている場合は、保護を解除してExcelブック（.xlsx）として保存し直してください。',
  xlsx_too_complex: 'Excelファイルの展開後のサイズか、内部ファイルの数が上限を超えています。ブックを分けて登録してください。',
  invalid_docx: 'Word文書を読み取れませんでした。パスワードで保護されている場合は、保護を解除してWord文書（.docx）として保存し直してください。',
  docx_too_complex: '文書の構造や内容が処理できる上限を超えています。文書を分けて登録してください。',
  docx_unsupported_content:
    '埋め込みオブジェクトや数式など、一部の要素を読み取れません。案内に必要な内容を文書の本文に書くか、画像として埋め込んでください。',
  docx_invalid_table: '表の構成を読み取れませんでした。変更履歴を確定したうえで、結合したセルの範囲を確認してください。',
  docx_unreadable_figure: '図の内容を読み取れませんでした。図に代替テキストを追加するか、図の表示範囲を{formats}のいずれかの形式で保存し、文書に埋め込んでください。',
  invalid_utf8: '文字コードをUTF-8にして保存し直してください。',
  binary_file: 'テキスト以外のデータが含まれています。',
  empty_text: '本文が空です。内容のあるファイルを選んでください。',
  too_many_sections: '本文を分割した後の節の数が、上限の512を超えています。ファイルを分けて登録してください。',
  heading_too_long: '見出しを階層順につないだときの文字数が上限を超えています。各見出しを短くしてください。',
  size_mismatch: 'アップロードしたファイルのサイズが、登録時のサイズと一致しません。',
};
const errorText = (e: unknown) => (e instanceof Error ? e.message : '処理できませんでした。');
type Translate = ReturnType<typeof useMessages>['t'];
function fileLimits(t: Translate) {
  return t('{textFormats}は256 KiBまで、{fileFormats}は2 MiBまで', {
    textFormats: t(textFileTypes), fileFormats: t(otherFileTypes, { images: t(imageFileTypes) }),
  });
}
function selectionError(file: File | null, t: Translate, joiner: string) {
  if (!file) return '';
  const format = originalFormat(file.name);
  if (!format)
    return t('このファイル形式には対応していません。{formats}のいずれかを選んでください。', {
      formats: [t(textFileTypes), t(otherFileTypes, { images: t(imageFileTypes) })].join(joiner),
    });
  if (!file.size) return 'ファイルが空です。内容のあるファイルを選んでください。';
  if (file.size > format.maxBytes) return t('ファイルサイズが上限を超えています。{limits}です。', { limits: fileLimits(t) });
  return '';
}
function FilePicker({ id, label, hint, file, ...input }: ComponentPropsWithRef<'input'> & {
  id: string;
  label: string;
  hint?: ReactNode;
  file: File | null;
}) {
  const { t } = useMessages();
  const labelId = id + '-label';
  const actionId = id + '-action';
  return (
    <>
      <label id={labelId} htmlFor={id}>{label}</label>
      {hint}
      <div className="file-picker">
        <input {...input} id={id} type="file" aria-labelledby={labelId + ' ' + actionId} />
        <label htmlFor={id} className="file-picker-control">
          <span id={actionId}>{t('ファイルを選択')}</span>
          <bdi aria-hidden="true">{file?.name ?? t('ファイルが選択されていません')}</bdi>
        </label>
      </div>
    </>
  );
}
async function upload(url: string, file: File) {
  const format = originalFormat(file.name);
  if (!format) throw new Error('対応するファイルを選んでください。');
  const res = await fetch(url, {
    method: 'PUT',
    body: file,
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    headers: { 'content-type': format.mime },
  }).catch(() => null);
  if (!res?.ok)
    throw new Error(
      'アップロードを確認できませんでした。ファイルが届いている場合は、そのファイルで取り込みを再開できます。',
    );
}
export function SheetNames({ names }: { names?: string[] }) {
  const { language, t } = useMessages();
  if (!names?.length) return null;
  return <p>{t('シート名')} {names.join(language === 'en' ? ', ' : '、')}</p>;
}
export function Original({ path, request }: { path: string; request: AdminRequest }) {
  const { t } = useMessages();
  const [error, setError] = useState('');
  async function download() {
    setError('');
    try {
      const { url } = await request<{ url: string }>(path + '/original', {});
      const a = document.createElement('a');
      a.href = url;
      a.download = '';
      a.rel = 'noreferrer';
      a.click();
    } catch (e) {
      setError(errorText(e));
    }
  }
  return (
    <>
      <button type="button" className="secondary" onClick={download}>
        {t('原本をダウンロード')}
      </button>
      {error && <p role="alert">{t(error)}</p>}
    </>
  );
}
type Saved = (id: string, message: Message) => void;
export function FileImports({
  base,
  target,
  request,
  onSaved,
}: {
  base: string;
  target: Target | null;
  request: AdminRequest;
  onSaved: Saved;
}) {
  const { language, t } = useMessages();
  const [file, setFile] = useState<File | null>(null),
    [title, setTitle] = useState(target?.title ?? '');
  const [selected, select] = useState(''),
    [list, setList] = useState<Draft[]>([]),
    [refresh, setRefresh] = useState(0);
  const [listLoading, setListLoading] = useState(true);
  const [loadingReviewHeight, setLoadingReviewHeight] = useState<number>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [listError, setListError] = useState(''),
    [notice, setNotice] = useState<Message>('');
  const fileInput = useRef<HTMLInputElement>(null);
  const reviewPanel = useRef<HTMLDivElement>(null);
  const id = useRef(''),
    active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    const a = new AbortController();
    setListLoading(true);
    setListError('');
    request<Draft[]>(base, undefined, a.signal)
      .then((items) => {
        if (!a.signal.aborted) setList(items);
      })
      .catch((e) => {
        if (!a.signal.aborted) setListError(errorText(e));
      })
      .finally(() => {
        if (!a.signal.aborted) setListLoading(false);
      });
    return () => a.abort();
  }, [base, request, refresh]);
  useEffect(() => {
    function refreshOnReturn() {
      if (!document.hidden) setRefresh(n => n + 1);
    }
    document.addEventListener('visibilitychange', refreshOnReturn);
    return () => document.removeEventListener('visibilitychange', refreshOnReturn);
  }, []);
  const fileError = selectionError(file, t, language === 'en' ? ', ' : '・');
  function selectDraft(draftId: string) {
    // Keep the previous panel's height until the newly selected details arrive.
    setLoadingReviewHeight(reviewPanel.current?.getBoundingClientRect().height);
    select(draftId);
  }
  async function start(e: FormEvent) {
    e.preventDefault();
    if (!file || fileError || busy) return;
    setBusy(true);
    setNotice('');
    setError('');
    id.current ||= crypto.randomUUID();
    const requestId = id.current;
    let reserved = '';
    try {
      const draft = await request<{ id: string; uploadUrl: string | null }>(base, {
        requestId,
        filename: file.name,
        title: title.trim(),
        size: file.size,
        documentId: target?.id,
        expectedVersion: target?.version ?? 0,
        wasPublished: target?.published ?? false,
      });
      reserved = draft.id;
      if (draft.uploadUrl) await upload(draft.uploadUrl, file);
      await request(base + '/' + draft.id + '/ingest', {});
    } catch (e) {
      if (active.current && id.current === requestId) setError(errorText(e));
    } finally {
      if (active.current) {
        setBusy(false);
        if (reserved && id.current === requestId) {
          selectDraft(reserved);
          setRefresh((n) => n + 1);
        }
      }
    }
  }
  function withdrawn(draft: Draft) {
    if (!active.current) return;
    setList(items => items.filter(item => item.id !== draft.id));
    select(current => current === draft.id ? '' : current);
    setRefresh(n => n + 1);
    setNotice({ message: '「{title}」の取り込みを取り下げました。', values: { title: draft.filename } });
    if (id.current === draft.id) {
      id.current = '';
      if (fileInput.current) fileInput.current.value = '';
      setFile(null);
      setTitle(target?.title ?? '');
      setError('');
    }
  }
  const visible = list.filter((d) => !target || d.documentId === target.id);
  return (
    <>
      <DocumentHeading>{target ? t('「{title}」の新版を取り込む', { title: target.title }) : t('ファイル取り込み')}</DocumentHeading>
      <form onSubmit={start}>
        <FilePicker
          id="import-file"
          label={t('原本ファイル')}
          hint={<small id="import-file-limits">{t('{limits}。PDFはスキャンページを含め、1ファイル{pages}ページまでです。', { limits: fileLimits(t), pages: pdfFormat.maxPages })}</small>}
          file={file}
          ref={fileInput}
          required
          aria-invalid={!!fileError}
          aria-describedby={fileError ? 'import-file-limits import-file-error' : 'import-file-limits'}
          disabled={busy}
          onChange={(e) => {
            const f = e.target.files?.[0] ?? null;
            setFile(f);
            setNotice('');
            setError('');
            id.current = '';
            if (f && !target) setTitle(f.name);
          }}
        />
        {fileError && (
          <p id="import-file-error" role="alert">
            {t(fileError)}
          </p>
        )}
        <label htmlFor="import-title">{t('資料名')}</label>
        <input
          id="import-title"
          maxLength={120}
          required
          disabled={busy}
          value={title}
          onChange={(e) => {
            setTitle(e.target.value);
            id.current = '';
          }}
        />
        <button disabled={!file || !!fileError || !title.trim() || busy}>{t('取り込みを開始')}</button>
      </form>
      {error && <p role="alert">{t(error)}</p>}
      <h3>{t('未公開の取り込み')}</h3>
      {listError && (
        <p role="alert">
          {t(listError)}{' '}
          <button type="button" className="secondary" disabled={listLoading} onClick={() => setRefresh(n => n + 1)}>
            {t('一覧を再読み込み')}
          </button>
        </p>
      )}
      {!visible.length && (listLoading ? <p role="status">{t('取り込み一覧を読み込み中です。')}</p>
        : !listError && <p>{t('未公開の取り込みはありません。')}</p>)}
      {notice && <p role="status">{t(notice)}</p>}
      {visible.length > 0 && (
        <ul className="import-list" role="list">
          {visible.map((d) => {
            const current = selected === d.id;
            return (
              <li key={d.id}>
                <button
                  type="button"
                  className="secondary"
                  aria-current={current || undefined}
                  aria-disabled={current || undefined}
                  tabIndex={current ? -1 : undefined}
                  onClick={() => {
                    if (current) return;
                    selectDraft(d.id);
                    setError('');
                    setNotice('');
                  }}
                >
                  {d.title} · {t('第{version}版 · {status}', { version: d.version, status: t(states[d.status] ?? d.status) })}
                  {current && <strong className="import-current">{t('選択中')}</strong>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {selected && (
        <Review
          key={selected}
          panelRef={reviewPanel}
          loadingHeight={loadingReviewHeight}
          path={base + '/' + selected}
          request={request}
          onSaved={onSaved}
          onWithdrawn={withdrawn}
          onStateChange={() => setRefresh((n) => n + 1)}
        />
      )}
    </>
  );
}
function Review({
  panelRef,
  loadingHeight,
  path,
  request,
  onSaved,
  onWithdrawn,
  onStateChange,
}: {
  panelRef: Ref<HTMLDivElement>;
  loadingHeight: number | undefined;
  path: string;
  request: AdminRequest;
  onSaved: Saved;
  onWithdrawn: (draft: Draft) => void;
  onStateChange: () => void;
}) {
  const { language, t } = useMessages();
  const [draft, setDraft] = useState<Draft | null>(null),
    [error, setError] = useState(''),
    [reload, setReload] = useState(0),
    [busy, setBusy] = useState(false);
  const [confirmWithdraw, setConfirmWithdraw] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const oldStatus = useRef(''),
    onChange = useRef(onStateChange),
    active = useRef(true);
  onChange.current = onStateChange;
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    const a = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const d = await request<Draft>(path + '?view=summary', undefined, a.signal);
        if (a.signal.aborted) return;
        setDraft(d);
        if (d.status === 'published') setConfirmWithdraw(false);
        if (oldStatus.current !== d.status) {
          oldStatus.current = d.status;
          onChange.current();
        }
        if (['queued', 'processing'].includes(d.status)) timer = setTimeout(load, 1000);
      } catch (e) {
        if (a.signal.aborted) return;
        setError(errorText(e));
        if (e instanceof AdminRequestFailure && e.status === 404) {
          setDraft(null);
          onChange.current();
        }
      }
    }
    void load();
    return () => {
      a.abort();
      clearTimeout(timer);
    };
  }, [path, request, reload]);
  const fileError =
    selectionError(file, t, language === 'en' ? ', ' : '・') ||
    (file && draft && (file.name !== draft.filename || file.size !== draft.size)
      ? '登録時と同じファイル名・サイズの原本を選んでください。'
      : '');
  async function act(action: 'ingest' | 'publish' | 'withdraw', resend = false) {
    if (!draft || busy || (resend && (!file || fileError))) return;
    setBusy(true);
    setError('');
    try {
      if (resend && file) {
        const { uploadUrl } = await request<{ uploadUrl: string | null }>(path + '/upload', {});
        if (uploadUrl) await upload(uploadUrl, file);
      }
      if (action === 'withdraw') {
        await request(path + '/withdraw', { confirmed: true });
        onWithdrawn(draft);
      } else if (action === 'publish') {
        const result = await request<{ documentId: string; version: number }>(path + '/publish', {
          confirmed: true,
        });
        if (active.current) onSaved(result.documentId, { message: '第{version}版を公開しました。', values: { version: result.version } });
      } else {
        await request(path + '/ingest', {});
        if (active.current) setReload((n) => n + 1);
      }
    } catch (e) {
      if (active.current) {
        setError(errorText(e));
        if (action === 'withdraw' && e instanceof AdminRequestFailure && e.status === 409) {
          setConfirmWithdraw(false);
          setReload(n => n + 1);
        }
      }
    } finally {
      if (active.current) setBusy(false);
    }
  }
  const isExcel = draft && originalFormat(draft.filename) === excelFormat;
  const loading = !draft && !error;
  const [beforeWithdrawFilename, afterWithdrawFilename] =
    t('「{title}」の取り込みを取り下げますか？ 取り下げると、原本と取り込んだデータが削除されます。').split('{title}');
  return (
    <div ref={panelRef} className="import-review" aria-label={t('取り込み結果')} style={loading ? { minHeight: loadingHeight } : undefined}>
      {loading && <p role="status">{t('取り込み結果を読み込み中です。')}</p>}
      {error && (
        <p role="alert">
          {t(error)}{' '}
          <button
            className="secondary"
            onClick={() => {
              setError('');
              setReload((n) => n + 1);
            }}
          >
            {t('状態を更新')}
          </button>
        </p>
      )}
      {draft && (
        <>
          <h3>{draft.title}</h3>
          <p role="status">
            {t(states[draft.status] ?? draft.status)} · {draft.filename} · {t('第{version}版', { version: draft.version })}
          </p>
          {!confirmWithdraw && draft.status === 'uploading' && (
            <>
              <button disabled={busy} onClick={() => act('ingest')}>
                {t('アップロード済みの原本で取り込みを再開')}
              </button>
              <FilePicker
                id="retry-file"
                label={t('アップロードする原本を選び直す')}
                file={file}
                disabled={busy}
                aria-invalid={!!fileError}
                aria-describedby={fileError ? 'retry-file-error' : undefined}
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  setError('');
                }}
              />
              {fileError && (
                <p id="retry-file-error" role="alert">
                  {t(fileError)}
                </p>
              )}
              <button disabled={!file || !!fileError || busy} onClick={() => act('ingest', true)}>
                {t('再アップロード')}
              </button>
            </>
          )}
          {!confirmWithdraw && draft.status === 'failed' && (
            <p role="alert">
              {t(errors[draft.error ?? ''] ?? '原本を取り込めませんでした。', { formats: t(imageFileTypes), pages: pdfFormat.maxPages })}
              {[
                'retry_limit',
                'storage_unavailable',
                'pdf_ocr_unavailable',
                'pdf_ocr_incomplete',
                'invalid_pdf_ocr',
                'pdf_page_unreadable',
                'image_ocr_disabled',
                'image_ocr_unavailable',
                'image_ocr_incomplete',
                'invalid_image_ocr',
              ].includes(draft.error ?? '') && (
                <button disabled={busy} onClick={() => act('ingest')}>
                  {t('再試行')}
                </button>
              )}
            </p>
          )}
          {!confirmWithdraw && draft.status === 'review' && (
            <>
              {isExcel && <p>{t('公開すると、回答モデルは非表示のシート・行・列を含むExcelファイル全体を参照できます。')}</p>}
              <SheetNames names={draft.sheetNames} />
              <div className="document-actions">
                <Original path={path} request={request} />
                <button disabled={busy} onClick={() => act('publish')}>
                  {t('資料を公開')}
                </button>
              </div>
            </>
          )}
          {draft.status !== 'published' && (
            <div className="stop">
              {confirmWithdraw ? (
                <>
                  <p>{beforeWithdrawFilename}<bdi>{draft.filename}</bdi>{afterWithdrawFilename}</p>
                  <button disabled={busy} className="danger" onClick={() => act('withdraw')}>{t('取り下げを確定')}</button>
                  <button disabled={busy} className="secondary" onClick={() => setConfirmWithdraw(false)}>{t('キャンセル')}</button>
                </>
              ) : (
                <button disabled={busy} className="secondary" onClick={() => setConfirmWithdraw(true)}>
                  {t('この取り込みを取り下げる')}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
