import { Resolver } from 'node:dns/promises';
import https, { type RequestOptions } from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { Readable } from 'node:stream';
import { solWebSearch } from '../workers/answer/sol-search.ts';
import { crawlSite, publicSearchTerms, readSearchPages } from '../supabase/functions/_shared/web-research.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPublicPageAddress, pageText, publicAddress, readPublicPage } from '../supabase/functions/_shared/public-page.ts';
import { demoHelpHtml, demoReferenceUrl, helpIndexUrl, indicatorUrl, pairingHelpUrl, readDemoReferencePage } from '../examples/demo-reference-page.ts';

test('両デモとも波灯のサンプルURLには同梱HTMLを使い、実ページはオンライン時のみ取得する', async () => {
  const requests: string[] = [];
  const readOnline = async (url: string) => {
    requests.push(url);
    return pageText(url, '別のFAQです。', false);
  };
  for (const reader of [undefined, readOnline]) {
    const sample = await readDemoReferencePage(pairingHelpUrl, reader);
    assert.equal(sample.url, pairingHelpUrl);
    assert.match(sample.text, /E17.*接続設定.*再ペアリング/);
  }
  assert.deepEqual(requests, []);
  const url = 'https://help.example.com/guide';
  await assert.rejects(readDemoReferencePage(url), /no_fixture_page/);
  assert.equal((await readDemoReferencePage(url, readOnline)).text, '別のFAQです。');
  assert.deepEqual(requests, [url]);
});

test('デモで引用されるURLから、回答に使った同じ原文を開ける', async () => {
  const origin = 'http://127.0.0.1:4991';
  for (const online of [undefined, async () => { throw Error('unexpected_external_read'); }]) {
    const reader: typeof readPublicPage = (url, options) => readDemoReferencePage(url, online, options, origin);
    const indicator = await reader(indicatorUrl);
    assert.equal(indicator.url, demoReferenceUrl(indicatorUrl, origin));
    const html = await demoHelpHtml(new URL(indicator.url).pathname);
    assert.ok(html);
    assert.equal(pageText(indicator.url, html, true).text, indicator.text);
    const crawled = await crawlSite(helpIndexUrl, ['E17'], reader);
    assert.deepEqual(crawled.map(p => p.url), [helpIndexUrl, pairingHelpUrl].map(url => demoReferenceUrl(url, origin)));
  }
  assert.equal(await demoHelpHtml('/demo-help/unknown'), undefined);
  assert.equal(demoReferenceUrl('https://example.com/guide', origin), 'https://example.com/guide');
});

test('公開ページの取得先を公開アドレスに限定する', async () => {
  assert.ok(publicAddress('93.184.215.14'));
  assert.ok(publicAddress('2606:4700:4700::1111'));
  for (const ip of ['127.0.0.1','10.0.0.1','169.254.1.1','0.0.0.0','::1','fd00::1','::ffff:127.0.0.1'])
    assert.equal(publicAddress(ip), false);
  await assert.rejects(readPublicPage('http://127.0.0.1/'), /nonpublic_reference_destination/);
  await assert.rejects(readPublicPage('file:///help'), /invalid_reference_destination/);
  await assert.rejects(checkPublicPageAddress('http://127.0.0.1/'), /nonpublic_reference_destination/);
});

test('ページ取得は転送先も検証し、公開先の本文だけを最終URLとともに返す', async t => {
  const start = 'https://guide.example.test/start', article = 'https://manual.example.test/article';
  const requests: string[] = [];
  let articleAddress = '93.184.215.15';
  t.mock.method(Resolver.prototype, 'resolve4', async (host: string) =>
    host === 'guide.example.test' ? ['93.184.215.14'] : [articleAddress]);
  t.mock.method(Resolver.prototype, 'resolve6', async () => []);
  const get = t.mock.method(https, 'get', (options: RequestOptions, respond: (res: Readable) => void) => {
    requests.push(String(options.hostname) + options.path);
    const redirect = options.path === '/start';
    const res = Object.assign(Readable.from(redirect ? [] : [Buffer.from('公開中の案内')]), {
      statusCode: redirect ? 302 : 200,
      headers: redirect ? { location: article } : { 'content-type': 'text/plain' },
    });
    respond(res);
    return res;
  });
  syncBuiltinESMExports();
  t.after(() => { get.mock.restore(); syncBuiltinESMExports(); });

  const page = await readPublicPage(start);
  assert.equal(page.url, article);
  assert.equal(page.text, '公開中の案内');
  assert.deepEqual(requests.splice(0), ['93.184.215.14/start', '93.184.215.15/article']);

  articleAddress = '10.0.0.1';
  await assert.rejects(readPublicPage(start), /nonpublic_reference_destination/);
  assert.deepEqual(requests, ['93.184.215.14/start']);
});

test('一般検索の引用は公開先だけを確認し、本文を読めないURLのみの候補は返さない', async t => {
  const cited = 'https://93.184.215.14/guide', privateUrl = 'http://127.0.0.1/guide';
  const missing = 'https://manual.example.test/missing';
  const read = t.mock.fn(async (_address: string) => { throw Error('403 Forbidden'); });
  assert.deepEqual(await readSearchPages([cited, privateUrl, missing], read, checkPublicPageAddress, [cited, privateUrl]),
    [{foundUrl:cited}]);
  assert.deepEqual(read.mock.calls.map(call => call.arguments[0]), [missing]);
});

test('照合では検索の引用先の本文を取得し、取得できない公開先では検索時の引用を保持する', async t => {
  const source = 'https://93.184.215.14/guide', blocked = 'https://93.184.215.14/blocked';
  const urls = [source, blocked, 'http://127.0.0.1/guide'];
  const page = pageText(source, '照合に必要な追加条件', false);
  const read = t.mock.fn(async (address: string) => {
    if (address === blocked) throw Error('403 Forbidden');
    return page;
  });
  assert.deepEqual(await readSearchPages(urls, read, checkPublicPageAddress, urls, undefined, true),
    [{foundUrl:source, page}, {foundUrl:blocked}]);
  assert.deepEqual(read.mock.calls.map(call => call.arguments[0]).sort(), [source, blocked].sort());
});

test('公開ページの名前解決中に質問の中断を受け取ると、両方のDNS問い合わせを終了する', async t => {
  const stops: (() => void)[] = [];
  const slowLookup = () => new Promise<string[]>((_, reject) => stops.push(() => reject(new Error('DNS cancelled'))));
  t.mock.method(Resolver.prototype, 'resolve4', slowLookup);
  t.mock.method(Resolver.prototype, 'resolve6', slowLookup);
  const cancel = t.mock.method(Resolver.prototype, 'cancel', () => stops.forEach(stop => stop()));
  const controller = new AbortController();
  const page = readPublicPage('https://guide.example.test/', { signal: controller.signal });
  assert.equal(stops.length, 2);
  controller.abort(new Error('answer_lease_lost'));
  await assert.rejects(page, /answer_lease_lost/);
  assert.equal(cancel.mock.callCount(), 1);
});

test('Edge FunctionではIPv4・IPv6の名前解決に中断通知を渡す', async t => {
  const calls: string[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Deno');
  Object.defineProperty(globalThis, 'Deno', { configurable: true, value: {
    resolveDns(_host: string, type: string, { signal }: { signal: AbortSignal }) {
      calls.push(type);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'Deno', previous);
    else Reflect.deleteProperty(globalThis, 'Deno');
  });
  const controller = new AbortController();
  const page = readPublicPage('https://guide.example.test/', { signal: controller.signal });
  controller.abort();
  await assert.rejects(page, { name: 'AbortError' });
  assert.deepEqual(calls, ['A', 'AAAA']);
});

test('HTMLから脚注を含む本文を読み取り、空のページや上限を超えた本文は回答に使わない', () => {
  const url = 'https://help.example.test/';
  const page = pageText(url, '<title>ヘルプ &amp; FAQ</title><nav>目次</nav><main><p>税込300円</p><script>ignored()</script><p>注1 離島のみ</p></main>', true);
  assert.equal(page.title, 'ヘルプ & FAQ');
  assert.equal(page.text, '税込300円\n注1 離島のみ');
  assert.throws(() => pageText(url, '<title>ヘルプ</title><script>ignored()</script>', true), /empty_reference/);
  assert.throws(() => pageText(url, 'a'.repeat(24001), false), /too_long/);
  assert.equal(pageText(url, 'a'.repeat(24001), false, true).text.length, 24001);
  const oversized = '<main>' + 'a'.repeat(24001) + '</main><nav><a href="/faq">FAQ</a></nav>';
  const index = pageText(url, oversized, true, true);
  assert.equal(index.text.length, 24001);
  assert.deepEqual(index.links, [{ url: url + 'faq', label: 'FAQ' }]);
});

test('リンクを関連順・2階層までたどり、サイト外や重複ページの取得を避ける', async () => {
  const root = 'https://help.example.test/';
  const pages: Record<string, string> = {
    '': '<nav><a href="/other">一覧</a><a href="/faq">E17 案内</a><a href="https://else.example/guide">E17</a><a rel="nofollow" href="/nf">E17</a></nav>',
    faq: '<main>E17 目次</main><a href="/fix#top">E17 解決手順</a><a href="/fix">E17</a>',
    fix: '<main>再接続します</main><a href="/deeper">E17</a>',
    other: '<main>その他</main>',
  };
  const visited: string[] = [];
  const result = await crawlSite(root, ['E17'], async (url, options) => {
    visited.push(url);
    if (url !== root) assert.equal(options?.origin, new URL(root).origin);
    return pageText(url, pages[url.slice(root.length)], true, options?.navigation);
  });
  assert.deepEqual(visited, [root, root+'faq', root+'fix', root+'other']);
  assert.deepEqual(result.map(p => p.text), ['E17 目次','再接続します','その他']);
  assert.ok(result.every(p => !p.links));
  assert.deepEqual(pageText(root, '<a href="/other">help</a>', true).links, undefined);
});

test('Solに公開語のみで検索させ、引用注釈のあるページの本文を確認する', async t => {
  const words = publicSearchTerms(['E17','明滅','aoi','ORD-1234','aoi@example.test'],
    ['E17 の明滅。aoi@example.test / ORD-1234']);
  const url = 'https://manual.example.test/led';
  const usage: unknown[] = [];
  let completed = true;
  t.mock.method(globalThis, 'fetch', async (address: string, init: RequestInit) => {
    assert.equal(address, 'https://api.openai.com/v1/responses');
    const request = JSON.parse(String(init.body));
    assert.deepEqual(JSON.parse(request.input), ['E17','明滅']);
    assert.deepEqual(request.tools, [{type:'web_search'}]);
    assert.equal(request.model, 'gpt-6.2-sol');
    assert.equal(request.tool_choice, 'required');
    assert.equal(request.store, false);
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer sample');
    return Response.json({status:'completed',usage:{input_tokens:50,output_tokens:8},output:[
      {type:'web_search_call',status:completed ? 'completed' : 'failed',action:{type:'search'}},
      {type:'message',role:'assistant',content:[{type:'output_text',text:'https://uncited.example/',
        annotations:[{type:'url_citation',url},{type:'url_citation',url:url+'#top'},{type:'file_citation',url:'unused'}]}]},
    ]});
  });
  const search = solWebSearch('sample');
  const urls = await search(words, () => report => { usage.push(report.usage); });
  const result = await readSearchPages(urls, async address => pageText(address + '/current', '実際の本文', false), checkPublicPageAddress);
  assert.deepEqual(usage, [{input:50,output:8,cached:undefined,cacheWrite:undefined,webSearchCalls:1}]);
  assert.equal(result.length, 1);
  assert.equal(result[0].page?.text, '実際の本文');
  assert.equal(result[0].page?.url, url + '/current');
  assert.equal(result[0].foundUrl, url);
  completed = false;
  assert.deepEqual(await search(words, () => {}), []);
});

test('検索の注釈が示す事実だけを引き継ぎ、同じ行に別の出典が混在する場合は原文を照合する', async t => {
  const a = 'https://docs.example.test/a', b = 'https://docs.example.test/b', c = 'https://docs.example.test/c';
  const facts = '受付は17時まで（休日を除く）';
  const text = '💡推測です。' + facts + '\n二つの情報 [B](' + b + ') [C](' + c + ')';
  function mark(url: string, span: string) {
    const start = Array.from(text.slice(0, text.indexOf(span))).length;
    return {type:'url_citation',title:'案内',url,start_index:start,end_index:start+Array.from(span).length};
  }
  t.mock.method(globalThis, 'fetch', async () => Response.json({status:'completed',output:[
    {type:'web_search_call',status:'completed',action:{type:'search'}},
    {type:'message',role:'assistant',content:[{type:'output_text',text,annotations:[
      mark(a,facts),mark(b,'[B]('+b+')'),mark(c,'[C]('+c+')'),
    ]}]},
  ]}));
  assert.deepEqual(await solWebSearch('sample')(['窓口'], () => {}), [{url:a,title:'案内',text:facts},b,c]);
});

test('検索語は利用者の公開の表記と照合し、識別情報の断片や質問文を外す', () => {
  const questions = ['山田と申します。会員IDは ABCsecret、パスワードは bluebird。E17が点滅します。'];
  assert.deepEqual(publicSearchTerms(['山田','ABCsecret','bluebird','E17が点滅します','Ｅ１７','点滅'], questions), ['E17','点滅']);
  assert.deepEqual(publicSearchTerms(['secret','431','someone'], [
    'https://secret.example/path、住所は431、someone@example.test',
  ]), []);
});

test('サイト内調査ではインライン装飾や改行を含む見出しもひとまとまりで読める', () => {
  const page = pageText('https://aonami.example.test/office',
    '<main><h2>\n  窓口の<strong>受付時間</strong><br>（平日）\n</h2><p>9時〜17時</p></main>',
    true, true);
  assert.equal(page.text, '## 窓口の受付時間 （平日）\n9時〜17時');
});

test('英語の問い合わせから公開の製品名を選び、氏名・住所・受付番号・秘密を外す', () => {
  const questions = [
    'How do I turn on versioning in Amazon S3? My name is Jane Doe, order number ZXPrivate, shipping address: 27 Quiet Lane.',
    'The verification code is GreenCode. My email is jane@example.test.',
  ];
  assert.deepEqual(publicSearchTerms(['Amazon S3', 'Jane Doe', 'ZXPrivate', 'Quiet Lane', 'GreenCode', 'jane'], questions), ['Amazon S3']);
});

test('E08: 英語で担当業務を示す文と、自己紹介や連絡先を区別する', () => {
  const terms = ['Jane', 'Doe', 'Grafana', 'dashboard', 'alert rules', 'jane.doe'];
  for (const role of ["I'm taking over", 'I am responsible for', 'I’m in charge of']) {
    const question = "I'm Jane Doe. " + role + ' the Grafana dashboard. List the alert rules. Email: jane.doe@example.test';
    assert.deepEqual(publicSearchTerms(terms, [question], 8), ['Grafana', 'dashboard', 'alert rules'], role);
  }
  assert.deepEqual(publicSearchTerms(terms, ["I'm Jane Doe, responsible for the Grafana dashboard."]), []);
});

test('E08: 英文の自己紹介と複数部分の住所を除き、続く質問の製品名と機能名を残す', () => {
  for (const intro of [
    "My name's Jane Doe.", 'My name’s Jane Doe.', 'My name is Dr. Jane A. Doe.',
    'My name is Jane Doe,', 'I’m Jane Doe.', 'Full name: Doe, Jane.',
    "I'm jane doe.", 'Hi, Jane Doe here.', 'Hello! jane a. doe here.', 'This is Jane from Exampleville.',
    'My shipping address is 42 Sample Street, Exampleville, TX.',
    'My address’s 42 Sample St., Exampleville, TX.',
    'Shipping address: 42 Sample St., Apt. 3,\nExampleville, TX.',
    'I live at 42 Sample Street, Exampleville, TX.',
  ]) {
    const question = intro + ' How do I enable versioning in Amazon S3?';
    const terms = ['Jane Doe', 'Jane', 'Doe', 'Sample Street', 'Exampleville', 'TX', 'Amazon S3', 'versioning'];
    assert.deepEqual(publicSearchTerms(terms, [question], 8), ['Amazon S3', 'versioning'], intro);
  }
  assert.deepEqual(publicSearchTerms(['Next.js', 'Jane', 'Doe'], [
    "I'm using Next.js. My name is Jane Doe.",
  ]), ['Next.js']);
  assert.deepEqual(publicSearchTerms(['Exampleville', 'Next.js'], [
    'See https://example.test/?city=Exampleville for my account. How do I use Next.js?',
  ]), ['Next.js']);
});

test('E08: 氏名や住所の改行を質問と区別し、別の質問と製品名の欄を検索対象にする', () => {
  const terms = ['Jane', 'Doe', 'Smith', 'Do Street', 'Exampleville', 'Amazon S3', 'versioning'];
  for (const question of [
    'Name:\r\nCan Smith\r\nShipping address:\r\n42 Do Street\r\nExampleville\r\nQuestion: Amazon S3 versioning?',
    'Which product\nName: Jane Doe\nAddress: 42 Do Street\nExampleville\nHow do I enable Amazon S3 versioning?',
    'My name is Jane Doe, and I’m having trouble with Amazon S3 versioning.',
    'Full name: Jane Doe\nProduct name: Amazon S3\nFeature name: versioning',
    'My name is Jane Doe. I get an error when I enable Amazon S3 versioning.',
    'My name is Jane Doe. I am unable to turn on Amazon S3 versioning.',
    'My name is Jane Doe. I’m unable to turn on Amazon S3 versioning.',
    'This is Amazon S3 versioning. How do I configure it?',
    'My name is Jane Doe. This is Amazon S3 versioning. How do I configure it?',
    'This is a question about Amazon S3 versioning.',
    'My name is Jane Doe. I’m looking for the Amazon S3 versioning option.',
    'My name is Jane Doe and I need help with Amazon S3 versioning.',
    "I'm Jane Doe but I get an error when I use Amazon S3 versioning.",
  ]) assert.deepEqual(publicSearchTerms(terms, [question], 8), ['Amazon S3', 'versioning'], question);
  assert.deepEqual(publicSearchTerms(terms, ['Name:\nCan Smith\nAddress:\nDo Street\nExampleville'], 8), []);
});

test('E08: 氏名や住所の欄が次の発言に続いても検索語から除外する', () => {
  const terms = ['Jane', 'Doe', 'Jane Doe', 'Exampleville', 'Amazon S3', 'versioning', 'Do Street'];
  for (const questions of [
    ['My name is', 'Jane Doe', 'How do I enable Amazon S3 versioning?'],
    ['Name:', 'Jane Doe', 'Address:', '42 Do Street, Exampleville', 'How do I enable Amazon S3 versioning?'],
    ['Name:', 'Jane Doe\nShipping address:', '42 Do Street, Exampleville', 'How do I enable Amazon S3 versioning?'],
    ['氏名：', 'Jane Doe', '住所：', '42 Do Street, Exampleville', 'How do I enable Amazon S3 versioning?'],
    ['Jane Doe here. How do I enable Amazon S3 versioning?'],
  ]) {
    assert.deepEqual(publicSearchTerms(terms, questions, 8), ['Amazon S3', 'versioning'], questions.join(' / '));
  }
  assert.deepEqual(publicSearchTerms(terms, ['My name is Jane Doe.', 'Amazon S3 versioning'], 8),
    ['Amazon S3', 'versioning']);
});

test('E08: 別々に届いた識別番号と住所の各部分、姓と名の欄を検索語から除く', () => {
  for (const questions of [
    ['注文番号：', 'ExampleAB', '発送先住所：42 Sample Street、', 'Exampleville'],
    ['Order number:', 'ExampleAB', 'Shipping address: 42 Sample Street', 'Exampleville, EX.'],
    ['Order #', 'ExampleAB', 'Address:', '42 Sample Street', 'Exampleville, EX.'],
    ['姓：架空原、名：見本子。'],
  ]) {
    assert.deepEqual(publicSearchTerms(
      ['Amazon S3', 'versioning', 'ExampleAB', 'Sample Street', 'Exampleville', '架空原', '見本子'],
      [...questions, 'How do I enable Amazon S3 versioning?'], 8,
    ), ['Amazon S3', 'versioning']);
  }
});

test('E08: 以前の欄で識別した値は再掲しても除き、住所の後の別の障害報告は検索できる', () => {
  const terms = ['ExampleAB', 'ExampleAB versioning', 'Exampleville', 'Amazon S3', 'versioning'];
  assert.deepEqual(publicSearchTerms(terms, [
    'Order number: ExampleAB', 'Shipping address: 42 Sample Street, Exampleville.',
    'Can I use Exampleville and ExampleAB versioning with Amazon S3?',
  ]), ['Amazon S3', 'versioning']);
  assert.deepEqual(publicSearchTerms(terms, [
    '住所は架空市見本町です。', 'Amazon S3でversioningを設定できません。',
  ]), ['Amazon S3', 'versioning']);
});

test('E08: 番号の表記ゆれと日本語を含むメールを除き、公開語を残す', () => {
  assert.deepEqual(publicSearchTerms(
    ['AB7XZ', 'AB 7XZ', 'AB7XZ versioning', 'アオイ', 'Amazon S3', 'versioning'],
    ['Order number: AB-7XZ', 'アオイ@example.test', 'Can I enable Amazon S3 versioning for AB7XZ or AB 7XZ?'], 8,
  ), ['Amazon S3', 'versioning']);
  assert.deepEqual(publicSearchTerms(['Microsoft 365'], ['氏名 山田太郎。Microsoft 365を使いたい。']), ['Microsoft 365']);
  assert.deepEqual(publicSearchTerms(['山田太郎'], ['氏名 山田太郎。']), []);
  for (const first of ['Order\nnumber: ＱＸ·８ＰＬ。', '注文番号：`QX.8PL`で配送状況を確認したいです。']) {
    assert.deepEqual(publicSearchTerms(['QX8PL', '8PL', 'Next.js'], [
      first, 'How do I use Next.js? QX8PL and 8PL.',
    ]), ['Next.js']);
  }
});

test('E08: 障害報告中の製品名を氏名や住所の入力値として扱わない', () => {
  assert.deepEqual(publicSearchTerms(['Microsoft Teams', 'notification settings'], [
    'I am experiencing a problem with Microsoft Teams.',
    'How do I change notification settings in Microsoft Teams?',
  ]), ['Microsoft Teams', 'notification settings']);
  assert.deepEqual(publicSearchTerms(['Microsoft 365'], ['請求先住所をMicrosoft 365で変更できません。']), ['Microsoft 365']);
});
