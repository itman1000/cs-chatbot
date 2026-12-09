import { linkUrl, publicSearchLinks, type ChatTurnData, type SearchLink } from '../../supabase/functions/_shared/search-links';
import { createContext, Fragment, useContext, type ReactNode } from 'react';

export interface DocumentSource {
  title: string; version: number; location: string; kind?: 'document';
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
  const methods = {
    search_quote: { label: '一般Web検索の結果から引用', time: source.receivedAt, verb: '受信' },
    page_body: { label: '一般Web検索で見つけたページの本文', time: source.retrievedAt, verb: '取得' },
    site: { label: '優先参照先のページ', time: source.retrievedAt, verb: '取得' },
    unknown: { label: '一般Web検索・取得方法の記録なし', time: undefined, verb: '' },
  };
  const method = source.via === 'search' ? source.evidenceKind : 'site';
  const { label, time, verb } = methods[method ?? 'unknown'] ?? methods.unknown;
  const redirected = source.evidenceKind === 'page_body' && source.foundUrl && source.foundUrl !== source.url;
  return <>{source.title}（{label}）
    {redirected && <> 検索結果に表示されたURL <a href={source.foundUrl} target="_blank" rel="noreferrer">{source.foundUrl}</a> → 取得したページのURL</>}
    {' '}<a href={source.url} target="_blank" rel="noreferrer">{source.url}</a>
    {time && <> · <time dateTime={time}>{new Date(time).toLocaleString('ja-JP')}</time> {verb}</>}
  </>;
}

function AnswerText({ turn }: { turn: Turn }) {
  const text = turn.answer;
  if (text == null) {
    if (turn.status === 'cancelled') return '会話が終了したため、この質問への回答はありません。';
    if (turn.status === 'failed') return '回答を作成できませんでした。少し待ってから、もう一度質問してください。';
    return '回答を準備しています…';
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
      <a className="search-citation" href={link.url} target="_blank" rel="noopener noreferrer"
        aria-label={'出典 ' + link.title}>〔{link.title}〕</a>
    </Fragment>
  ))}{text.slice(links[links.length - 1].at)}</>;
}

export function ChatTurn({ turn, showSources, showSpeaker = false }: {
  turn: Turn; showSources: boolean; showSpeaker?: boolean;
}) {
  const inspect = useContext(CitationInspector);
  return (
    <article>
      <p className="question">{showSpeaker && <span className="turn-speaker">利用者</span>}{turn.question}</p>
      <p className="answer">{showSpeaker && <span className="turn-speaker">チャット</span>}<AnswerText turn={turn} /></p>
      {showSources && turn.status === 'answered' && (
        <div className="answer-details">
          {turn.sources?.length ? (
            <>
              <small>根拠に使った資料</small>
              <ul>
                {turn.sources.map((source, i) => (
                  <li key={source.kind === 'web' ? i : source.sectionId ?? i}>
                    {source.kind === 'web'
                      ? <WebSourceDetails source={source} />
                      : <>{source.title}（第{source.version}版・{source.location}）
                          {source.url && <a href={source.url} target="_blank" rel="noreferrer">{source.url}</a>}
                          {source.retrievedAt && ' · ' + new Date(source.retrievedAt).toLocaleString('ja-JP') + ' 取得'}
                          {source.documentId && source.sectionId && inspect?.(source)}</>}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <small>根拠に使った資料はありません。</small>
          )}
        </div>
      )}
    </article>
  );
}
