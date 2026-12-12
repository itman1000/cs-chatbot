import { requestModel } from './model-calls.ts';
import { requestSignal } from '../../supabase/functions/_shared/deadline.ts';
import type { SearchWeb } from './research-client.ts';
import { searchUrl, type SearchHit } from '../../supabase/functions/_shared/web-research.ts';

const searchModel = 'gpt-6.2-sol';

interface Citation { type: string; url?: string; title?: string; start_index?: number; end_index?: number }

// Associate only the cited line with its source. If attribution is ambiguous,
// keep the URL so the normal page reader can still check the original.
function citedLines(text: string, annotations: Citation[], hits: Map<string, SearchHit>) {
  const refs = annotations.filter(ref => ref?.type === 'url_citation');
  const chars = Array.from(text);
  for (const ref of refs) {
    const url = searchUrl(ref.url);
    if (!url) continue;
    if (!hits.has(url)) hits.set(url, url);
    const start = ref.start_index, end = ref.end_index;
    if (typeof start !== 'number' || typeof end !== 'number' || !Number.isInteger(start) || !Number.isInteger(end) ||
        start < 0 || start >= end || end > chars.length) continue;
    const lineStart = chars.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
    const nextLine = chars.indexOf('\n', start);
    const lineEnd = nextLine < 0 ? chars.length : nextLine;
    if (end > lineEnd || refs.some(other => other !== ref && searchUrl(other.url) !== url &&
      (other.start_index === undefined || other.end_index === undefined ||
        (other.start_index < lineEnd && other.end_index > lineStart)))) continue;
    // The provider may mark either the supporting words themselves or a link
    // immediately following them. Do not attach uncited paragraphs to this URL.
    const anchor = chars.slice(start, end).join('').trim();
    const isMarker = /^(?:\(?\[[^\]]*\]\(https?:\/\/\S+\)\)?|https?:\/\/\S+|【[^】]*†[^】]*】|cite[^]+)$/u.test(anchor);
    const line = (isMarker ? chars.slice(lineStart, start).join('') : anchor).trim().replace(/^[-*]\s+/u, '');
    if (line.length < 2 || !/\p{L}/u.test(line) || /https?:\/\//i.test(line)) continue;
    const previous = hits.get(url);
    const lines = typeof previous === 'object' ? previous.text.split('\n') : [];
    if (!lines.includes(line)) lines.push(line);
    hits.set(url, { url, title: typeof ref.title === 'string' ? ref.title.slice(0, 200) : '', text: lines.join('\n') });
  }
}

export function solWebSearch(apiKey: string): SearchWeb {
  return async (terms, startCall, deadline, goal, targets, ownership) => {
    return requestModel(startCall, 'openai', searchModel, 'https://api.openai.com/v1/responses', {
      method: 'POST', headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: searchModel, tools: [{ type: 'web_search' }], tool_choice: 'required',
        instructions: [
          '公開の調査語を組み合わせ、利用者が知りたい製品仕様や操作をWebで調査してください。' + (goal ? '調査の目的は「' + goal + '」です。' : ''),
          '検索語の言い換え・翻訳・追加検索を行い、最も関連する公式ヘルプや一次情報を最大3件使えます。',
          'targets がある場合、context は共通条件、targets の各配列は今回確認すべき別々の項目です。項目ごとに条件に合う具体的な事実を調べ、必要な名称・値・単位・例外は原文どおり残してください。ある項目の情報だけで残りを推測しません。',
          goal === '比較'
            ? '各対象について、判断に使う必須条件と推奨条件を区別し、基準値・不等号・単位・算定式とその適用条件まで調べます。同じページに複数の基準があるときも項目別に1行ずつ記し、各行の末尾にその根拠のWeb引用を付けてください。'
            : '確認できた具体的な事実を出典ごとに1行にまとめ、各行の末尾にその1ページのWeb引用を付けてください。',
          '調査対象への回答に必要な事実と各行の引用だけを簡潔に返します。背景の説明、一般的な設定例、周辺機能の解説、見出し、参考文献一覧は省きます。選択肢は値を原文どおり列挙し、根拠がなければその旨だけを答えてください。',
        ].join('\n'),
        input: JSON.stringify(targets ? { context: terms, targets } : terms), max_tool_calls: 3, max_output_tokens: 2000, store: false,
      }),
      signal: requestSignal(45000, deadline, ownership), redirect: 'error',
    }, (res, data, report) => {
      if (res.status === 408 || res.status === 504) throw new DOMException('answer_timeout', 'TimeoutError');
      if (!res.ok) throw new Error('web_search_unavailable');
      if (!Array.isArray(data?.output)) {
        report.outcome = 'failed';
        return [];
      }
      const calls = data.output.filter((item: {type: string; action?: {type: string}}) =>
        item.type === 'web_search_call' && item.action?.type === 'search');
      report.usage.webSearchCalls = calls.length;
      if (data.status !== 'completed' || !calls.some((item: { status: string }) => item.status === 'completed')) {
        report.outcome = 'failed';
        return [];
      }
      const hits = new Map<string, SearchHit>();
      for (const item of data.output) {
        if (item.type !== 'message' || item.role !== 'assistant' || item.phase === 'commentary') continue;
        for (const part of item.content ?? []) {
          if (part.type === 'output_text' && typeof part.text === 'string' && Array.isArray(part.annotations))
            citedLines(part.text, part.annotations, hits);
        }
      }
      return [...hits.values()].sort((a, b) => Number(typeof b === 'object') - Number(typeof a === 'object')).slice(0, 3);
    });
  };
}
