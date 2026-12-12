import { useMessages } from '../i18n';
import { localeTag, sourceLocation, translate } from '../messages';
import { linkUrl, publicSearchLinks, type ChatTurnData, type SearchLink } from '../../supabase/functions/_shared/search-links';
import { createContext, Fragment, useContext, type ReactNode } from 'react';

export interface DocumentSource {
  title: string; version: number; location: string; locationEn?: string; kind?: 'document';
  documentId?: string; sectionId?: string; url?: string; retrievedAt?: string;
}
export const CitationInspector = createContext<((source: DocumentSource) => ReactNode) | null>(null);

interface WebSource {
  kind: 'web'; via?: 'search'; offsets?: number[]; title: string; url: string; foundUrl?: string;
  evidenceKind?: 'search_quote' | 'page_body'; receivedAt?: string; retrievedAt?: string;
}

export interface Turn extends ChatTurnData {
  links?: SearchLink[];
  sources?: (DocumentSource | WebSource)[];
}

function WebSourceDetails({ source }: { source: WebSource }) {
  const { language, t } = useMessages();
  const methods = {
    search_quote: { label: '一般Web検索の結果から引用', time: source.receivedAt, dateMessage: '{date} 受信' },
    page_body: { label: '一般Web検索で見つけたページの本文', time: source.retrievedAt, dateMessage: '{date} 取得' },
    site: { label: '優先参照先のページ', time: source.retrievedAt, dateMessage: '{date} 取得' },
    unknown: { label: '一般Web検索・取得方法の記録なし', time: undefined, dateMessage: '' },
  };
  const method = source.via === 'search' ? source.evidenceKind : 'site';
  const { label, time, dateMessage } = methods[method ?? 'unknown'] ?? methods.unknown;
  const redirected = source.evidenceKind === 'page_body' && source.foundUrl && source.foundUrl !== source.url;
  return <>{source.title}{t('（{method}）', { method: t(label) })}
    {redirected && <> {t('検索結果に表示されたURL')} <a href={source.foundUrl} target="_blank" rel="noreferrer">{source.foundUrl}</a> {t('→ 取得したページのURL')}</>}
    {' '}<a href={source.url} target="_blank" rel="noreferrer">{source.url}</a>
    {time && <> · <time dateTime={time}>{t(dateMessage, { date: new Date(time).toLocaleString(localeTag(language)) })}</time></>}
  </>;
}

function AnswerText({ turn }: { turn: Turn }) {
  const { language, t } = useMessages();
  const text = turn.answer;
  if (text == null) {
    if (turn.status === 'cancelled') return t('会話が終了したため、この質問への回答はありません。');
    if (turn.status === 'failed')
      return translate(turn.answerLanguage ?? language, '回答を作成できませんでした。少し待ってから、もう一度質問してください。');
    return t('回答を準備しています…');
  }
  const citations = turn.links ?? publicSearchLinks(text, turn.sources ?? []);
  const links = citations.flatMap(source => {
    const url = linkUrl(source.url);
    if (!url || !Array.isArray(source.offsets)) return [];
    return source.offsets.filter(at => Number.isInteger(at) && at > 0 && at <= text.length)
      .map(at => ({ at, url: url.href, title: source.title }));
  }).sort((a, b) => a.at - b.at);
  if (!links.length) return text;
  return <>{links.map((link, i) => (
    <Fragment key={i}>
      {text.slice(i ? links[i - 1].at : 0, link.at)}
      <a className="search-citation" href={link.url} target="_blank" rel="noopener noreferrer" lang={language}
        aria-label={t('出典') + ' ' + link.title}>{t('〔{title}〕', { title: link.title })}</a>
    </Fragment>
  ))}{text.slice(links[links.length - 1].at)}</>;
}

export function ChatTurn({ turn, showSources, showSpeaker = false }: {
  turn: Turn; showSources: boolean; showSpeaker?: boolean;
}) {
  const { language, t } = useMessages();
  const inspect = useContext(CitationInspector);
  const answerLanguage = turn.answer != null || turn.status === 'failed' ? turn.answerLanguage : undefined;
  return (
    <article>
      <p className="question">{showSpeaker && <span className="turn-speaker">{t('利用者')}</span>}{turn.question}</p>
      <p className="answer">
        {showSpeaker && <span className="turn-speaker">{t('チャット')}</span>}
        <span lang={answerLanguage}><AnswerText turn={turn} /></span>
      </p>
      {showSources && turn.status === 'answered' && (
        <div className="answer-details">
          {turn.sources?.length ? (
            <>
              <small>{t('根拠に使った資料')}</small>
              <ul>
                {turn.sources.map((source, i) => (
                  <li key={source.kind === 'web' ? i : source.sectionId ?? i}>
                    {source.kind === 'web'
                      ? <WebSourceDetails source={source} />
                      : <>{source.title}{t('（第{version}版・{location}）', { version: source.version, location: sourceLocation(language, source) })}
                          {source.url && <a href={source.url} target="_blank" rel="noreferrer">{source.url}</a>}
                          {source.retrievedAt && ' · ' + t('{date} 取得', { date: new Date(source.retrievedAt).toLocaleString(localeTag(language)) })}
                          {source.documentId && source.sectionId && inspect?.(source)}</>}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <small>{t('根拠に使った資料はありません。')}</small>
          )}
        </div>
      )}
    </article>
  );
}
