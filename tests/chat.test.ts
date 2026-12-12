import { createServer } from 'node:http';
import { once } from 'node:events';
import { deliverMail, resend, type SendMail } from '../workers/mail/deliver.ts';
import { mailpit } from '../examples/mailpit.ts';
import { fixtureEnglishAnswer, fixtureLookup } from '../examples/fixture-lookup.ts';
import { localOriginals } from '../examples/local-originals.ts';
import { ingest, type Readers } from '../workers/ingest/ingest.ts';
import { removeRetiredOriginals } from '../workers/ingest/cleanup.ts';
import { originalKey, originals } from '../supabase/functions/_shared/originals.ts';
import { originalFormat } from '../supabase/functions/_shared/file-formats.ts';
import importWorker from '../workers/ingest/index.ts';
import answerWorker from '../workers/answer/index.ts';
import { after, before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createApi } from '../supabase/functions/api/handler.ts';
import { sourceLocation } from '../app/messages.ts';
import { serverAnswerDefault, type AnswerRoute } from '../supabase/functions/_shared/answer-models.ts';
import { database, HttpError, type Rpc } from '../supabase/functions/_shared/db.ts';
import {
  answerJob as runAnswerJob,
  conversation as modelConversation,
  type ReadPage,
  type SearchPages,
  defaultAnswerModel,
  openai,
  type Claim,
  type Generate,
} from '../workers/answer/answer.ts';
import { answerEngines } from '../workers/answer/models.ts';
import { answerInstructions, resolveAnswer } from '../workers/answer/corpus.ts';
import { ModelRequestError, workbookInstructions } from '../workers/answer/workbooks.ts';
import { solWebSearch } from '../workers/answer/sol-search.ts';
import { generalSearch, researchClient, type SearchWeb } from '../workers/answer/research-client.ts';
import type { AddressCheck, PageReader } from '../supabase/functions/_shared/web-research.ts';
import { demoReferenceUrl, officeUrl, helpIndexUrl, pairingHelpUrl, indicatorUrl, readDemoReferencePage } from '../examples/demo-reference-page.ts';
import { pageText } from '../supabase/functions/_shared/public-page.ts';
import { attemptedStepsDraft } from '../supabase/functions/_shared/attempted-steps.ts';
import { readFixture } from './support/fixture-file.ts';
import { localDatabase } from './support/local-db.ts';
import { simplePdf } from './support/pdf-file.ts';
import { citedShippingCells } from './support/a13-shipping.ts';
import { illustratedWord, warehouseGuide } from './support/word-file.ts';
import { OcrError } from '../workers/ingest/vision.ts';

// Most chat scenarios run one fixed test model regardless of server configuration.
function answerJob(job: string, rpc: Rpc, generate: Generate, model: string, read?: ReadPage, search?: SearchPages) {
  return runAnswerJob(job, rpc, () => ({ model, generate }), read, search);
}

let local: Awaited<ReturnType<typeof localDatabase>>;
const actor = randomUUID(),
  other = randomUUID(),
  site = 'https://example.test';
const fixture = await readFile(new URL('./fixtures/支払方法.md', import.meta.url), 'utf8');
before(async () => {
  local = await localDatabase();
  await local.db.query('insert into auth.users values ($1),($2)', [actor, other]);
});
after(async () => {
  await local.db.close();
});

async function setup(failSend = false, database = local, readReferencePage?: PageReader, searchWeb?: SearchWeb,
  serverDefault: AnswerRoute = serverAnswerDefault({}), checkSearchAddress: AddressCheck = async () => {}) {
  const jobs: string[] = [], mailJobs: string[] = [];
  const { rpc } = database;
  const storage = localOriginals(site),
    imports: string[] = [];
  const api = createApi({
    serverDefault,
    readReferencePage, checkSearchAddress, researchKey: 'internal-test',
    storage,
    dispatchMail: async id => {
      if (failSend) throw new Error('queue_offline');
      mailJobs.push(id);
    },
    dispatchImport: async (id) => {
      if (failSend) throw new Error('queue_offline');
      imports.push(id);
    },
    // Migration fixtures emulate the intake RPC arguments of that release.
    rpc: database.lastMigration && database.lastMigration < '202612080001_pin_answer_model.sql'
      ? (name, { server_default, ...args }) => rpc(name, args) : rpc,
    adminRead: database.adminRead,
    adminOrigin: site,
    creators: new Set([actor]),
    async verifyAdmin(token) {
      if (token === actor || token === other) return token;
      throw new HttpError(401, 'unauthorized');
    },
    async dispatch(job) {
      if (failSend) throw new Error('queue_offline');
      jobs.push(job);
    },
  });
  function call(path: string, token: string, body?: unknown, subject = 'member-a', origin = site) {
    return api(
      new Request('https://api.example/api' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
          'x-chat-subject': subject,
          'x-chat-origin': origin,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  }
  const { botId } = await (await call('/admin/bots', actor, { name: '青波便' })).json();
  const install = '/admin/bots/' + botId + '/installations';
  const documents = '/admin/bots/' + botId + '/documents/direct';
  const { key } = await (await call(install, actor, { origin: site })).json();
  const publication = { title: '青波便の支払方法', text: fixture, publish: true };
  let published: { documentId: string; version: number };
  if (database.lastMigration && database.lastMigration < '202612060012_direct_sections.sql') {
    published = await rpc('cs_publish', {
      actor, bot: botId, document: null, expected_revision: 0, title: publication.title, body: fixture.trim(),
    });
  } else {
    const response = await call(documents, actor, publication);
    assert.equal(response.status, 201);
    published = await response.json();
  }
  const { conversationId } = await (await call('/chat/conversations', key, {})).json();
  const chat = '/chat/conversations/' + conversationId;
  async function post(text = '請求書の支払期限はいつですか？', requestId = randomUUID()) {
    const res = await call(chat + '/messages', key, { requestId, text });
    assert.equal(res.status, 202, JSON.stringify(await res.clone().json()));
    return (await res.json()).jobId as string;
  }
  async function turns() {
    return (await (await call(chat, key)).json()).turns;
  }
  async function adminTurns() {
    const reply = await call('/admin/bots/' + botId + '/conversations/' + conversationId, actor);
    assert.equal(reply.status, 200);
    return (await reply.json()).turns;
  }
  const web = researchClient('https://test.example/api', api, 'internal-test');
  return {
    web: { crawl: web.crawl, search: generalSearch(rpc, searchWeb ?? (async () => []), web.readResults) },
    storage,
    imports,
    mailJobs,
    api,
    botId,
    rpc,
    jobs,
    call,
    key,
    install,
    documents,
    publication,
    published,
    chat,
    conversationId,
    post,
    turns,
    adminTurns,
  };
}
const model: Generate = async (_model, input) => ({
  kind: 'answer',
  text: '支払期限は翌月20日です。',
  cited: [input.sources[0].id],
});

function citationLabel({ title, version, location }: { title: string; version: number; location: string }) {
  return { title, version, location };
}

interface SavedCitation { documentId: string; version: number; sectionId: string }
function citationPath(bot: string, source: SavedCitation) {
  return '/admin/bots/' + bot + '/documents/' + source.documentId + '/versions/' + source.version + '/sections/' + source.sectionId;
}

test('優先サイトはボット単位で登録・解除でき、再試行や古い一覧からの解除で新しい登録を壊さない', async () => {
  const a = await setup(), b = await setup();
  const path = '/admin/bots/' + a.botId + '/reference-sites';
  const otherPath = '/admin/bots/' + b.botId + '/reference-sites';
  const url = 'https://help.example.test/guide?lang=ja';
  const list = async (base = path): Promise<{ id: string; url: string }[]> => {
    const response = await a.call(base, actor);
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await list(), []);
  const replies = await Promise.all([
    a.call(path, actor, { url: 'https://HELP.example.test:443/guide?lang=ja#start' }),
    a.call(path, actor, { url }),
  ]);
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 201]);
  for (const reply of replies) assert.deepEqual(await reply.json(), { added: reply.status === 201 });
  const [entry] = await list();
  assert.deepEqual(await list(), [{ id: entry.id, url }]);
  assert.equal((await a.call(path, actor, { url: url + '&topic=payment' })).status, 201);
  assert.equal((await list()).length, 2);
  assert.deepEqual(await list(otherPath), []);
  assert.equal((await a.call(otherPath, actor, { url })).status, 201);
  const remove = '/' + entry.id + '/remove';
  assert.deepEqual(await (await a.call(otherPath + remove, actor, {})).json(), { removed: false });
  for (const reply of [await a.call(path, other), await a.call(path, other, { url }), await a.call(path + remove, other, {})]) {
    assert.equal(reply.status, 404);
    assert.deepEqual(await reply.json(), { error: 'reference_bot_unavailable' });
  }
  assert.equal((await a.call(path, a.key)).status, 401);
  assert.equal((await a.call(path, a.key, { url })).status, 401);
  assert.deepEqual(await (await a.call(path + remove, actor, {})).json(), { removed: true });
  assert.equal((await a.call(path, actor, { url })).status, 201);
  assert.deepEqual(await (await a.call(path + remove, actor, {})).json(), { removed: false });
  const replacement = (await list()).find(s => s.url === url);
  assert.ok(replacement && replacement.id !== entry.id);
  assert.equal((await list(otherPath)).length, 1);

  const claim = await a.rpc<Claim>('cs_claim', { job: await a.post() });
  assert.deepEqual(claim.sources.map(s => s.title), [a.publication.title]);
});

test('優先参照先にはURLだけを登録し、必要になった時点のページを読む', async () => {
  const html = await readFile(new URL('./fixtures/web/office.html', import.meta.url), 'utf8');
  let closes = '17時', reads = 0;
  const s = await setup(false, local, async (url, options) => {
    reads++;
    return pageText(url, html.replace('17時', closes), true, options?.navigation);
  });
  const base = '/admin/bots/' + s.botId, sites = base + '/reference-sites';
  const root = { url: officeUrl + '#hours' };
  const oldPaths = ['/web', '/web/register', '/web/' + randomUUID() + '/fetch', '/web/' + randomUUID() + '/publish'];
  for (const path of oldPaths)
    assert.equal((await s.call(base + '/documents' + path, actor, root)).status, 404);
  assert.deepEqual(await (await s.call(sites, actor)).json(), []);
  assert.equal((await s.call(sites, actor, root)).status, 201);
  const [site] = await (await s.call(sites, actor)).json();
  assert.deepEqual(site, { id: site.id, url: officeUrl });
  assert.deepEqual((await (await s.call(base + '/documents', actor)).json()).map((d: {id:string}) => d.id), [s.published.documentId]);
  await answerJob(await s.post(), s.rpc, model, 'fixture', s.web.crawl);
  assert.equal(reads, 0);
  const generate: Generate = async (_, input) => {
    assert.deepEqual(input.sources.map(source => source.documentId), [s.published.documentId]);
    if (!input.pages) {
      assert.deepEqual(input.referenceSites?.map(entry => entry.id), [site.id]);
      const sites = closes === '17時' ? ['R1', officeUrl] : [officeUrl, officeUrl + '?other', 'https://other.example.test/'];
      return { kind:'research', sites, terms:['窓口'] };
    }
    return { kind:'answer', text:input.pages[0].text, cited:[input.pages[0].id] };
  };
  for (closes of ['17時', '18時']) {
    await answerJob(await s.post('窓口の受付時間は？'), s.rpc, generate, 'fixture', s.web.crawl);
    const answer = (await s.adminTurns()).at(-1);
    assert.ok(answer.answer.includes(closes));
    assert.equal(answer.sources[0].registeredUrl, officeUrl);
  }
  assert.equal(reads, 2);
});

test('長い優先ページは質問に関連する末尾の抜粋だけで回答できる', async () => {
  const exception = '離島への配送には追加で300円かかります。';
  const html = '<main><h1>配送条件</h1><p>冒頭限定の文。' + '通常の条件。'.repeat(5000) +
    '</p><h2>離島</h2><p>' + exception + '</p></main>';
  const s = await setup(false, local, async (url, options) =>
    pageText(url, html, true, options?.navigation));
  assert.equal((await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, {url:officeUrl})).status, 201);
  let searches = 0;
  await answerJob(await s.post('離島への追加送料は？'), s.rpc, async (_, input) => {
    assert.ok(input.sources.every(source => !source.text.includes(exception)));
    if (!input.pages) return {kind:'research',sites:['R1'],items:[{label:'追加送料',terms:['離島']}]};
    const page = input.pages[0];
    assert.ok(page.text.includes(exception) && !page.text.includes('冒頭限定'));
    assert.ok(page.text.length < 5000);
    return {kind:'findings',findings:[{item:1,text:exception,evidence:[{source:'W1',quote:exception}]}]};
  }, 'fixture', s.web.crawl, async () => { searches++; return []; });
  const [turn] = await s.adminTurns();
  assert.equal(turn.answer, exception);
  assert.equal(turn.sources[0].registeredUrl, officeUrl);
  assert.equal(searches, 0);
});

test('旧DBを移行すると公開URLと回答の出典を引き継ぎ、保存本文と下書きは現行資料から外れる', async () => {
  const old = await localDatabase('202612060014_answer_models.sql');
  try {
    await old.db.query('insert into auth.users values ($1)', [actor]);
    const s = await setup(false, old);
    const base = '/admin/bots/' + s.botId, docs = base + '/documents', sites = base + '/reference-sites';
    const finalUrl = officeUrl + '/current';
    async function oldPage(url: string, destination: string, publish: boolean) {
      const draft = await s.rpc<{documentId:string; draftId:string}>('cs_save_web_draft', {
        actor, bot:s.botId, document:null, expected_version:0, was_published:false, expected_draft:null,
        site_url:url, preview:{url:destination, retrievedAt:new Date().toISOString(), title:'窓口案内',
          sections:[{location:'営業時間', text:'平日17時まで'}]},
      });
      if (publish) await s.rpc('cs_publish_web', {actor, bot:s.botId, document:draft.documentId, draft:draft.draftId});
      return draft.documentId;
    }
    const active = await oldPage(officeUrl, finalUrl, true);
    const stopped = await oldPage(indicatorUrl, indicatorUrl + '/guide', true);
    const draft = await oldPage(pairingHelpUrl, pairingHelpUrl, false);
    await old.rpc('cs_stop_direct', { actor, bot: s.botId, document: stopped, expected_revision: 1 });
    await s.call(sites, actor, {url:helpIndexUrl});
    const before: {id:string;url:string}[] = await (await s.call(sites, actor)).json();
    const oldJob = await s.post('窓口の受付時間は？');
    const oldClaim = await s.rpc<Claim>('cs_claim', { job: oldJob });
    const saved = oldClaim.sources.find(src => src.documentId === active)!;
    assert.equal(await s.rpc('cs_complete', { job: oldJob, token: oldClaim.token,
      body: saved.text, cited: [saved.id], route: { models: ['fixture'], outcome: 'answer' } }), true);
    const [past] = await s.adminTurns();
    assert.equal(past.sources[0].url, finalUrl);
    const job = await s.post(), prior = await s.rpc<Claim>('cs_claim', {job});
    for (const file of ['202612070001_priority_web_sites.sql', '202612070002_retire_web_imports.sql',
      '202612070003_file_display_summary.sql', '202612070004_answer_lease_recovery.sql', '202612080001_pin_answer_model.sql'])
      await old.db.exec(await readFile(new URL('../supabase/migrations/' + file, import.meta.url), 'utf8'));

    assert.deepEqual(await (await s.call(sites, actor)).json(), before.map(({id,url}) => ({id,url})));
    for (const id of [active, stopped, draft])
      assert.equal((await s.call(docs + '/' + id, actor)).status, 404);
    assert.deepEqual((await (await s.call(docs, actor)).json()).map((d: {id:string}) => d.id), [s.published.documentId]);
    assert.deepEqual((await s.adminTurns())[0], past);
    assert.equal(await s.rpc('cs_complete', {job,token:prior.token,body:'旧回答',cited:[],route:{}}), false);
    const migrated = await s.rpc<Claim>('cs_claim', {job});
    assert.deepEqual(migrated.sources.map(src => src.documentId), [s.published.documentId]);
    assert.deepEqual(migrated.referenceSites, before.map(({id,url}) => ({id,url})));
    assert.deepEqual((await s.rpc<string[]>('cs_web_exclusions', {job,token:migrated.token})).sort(),
      [indicatorUrl, indicatorUrl + '/guide']);
    const archives = await old.db.query<{body:string}>(`select snapshot->'sections'->0->>'body' as body
      from cs_private.archived_web_imports where document_id=$1 and revision=1`, [active]);
    assert.equal(archives.rows[0].body, '平日17時まで');
    const pending = await old.db.query<{body:string}>(`select snapshot->'web_draft'->'sections'->0->>'text' as body
      from cs_private.archived_web_imports where document_id=$1 and revision=0`, [draft]);
    assert.equal(pending.rows[0].body, '平日17時まで');
    const retired = await old.db.query(`select proname from pg_proc where pronamespace='public'::regnamespace
      and proname in ('cs_register_web_site','cs_web_registration_state','cs_save_web_draft','cs_publish_web')`);
    assert.deepEqual(retired.rows, []);
    const site = before.find(entry => entry.url === officeUrl)!;
    // Simulate a pre-upgrade client removing an imported registration and its redirect.
    assert.equal(await s.rpc('cs_stop_web_site', {actor, bot:s.botId, site:site.id}), true);
    await s.rpc('cs_retry', {job,token:migrated.token});
    const removed = await s.rpc<Claim>('cs_claim', {job});
    const exclusions = await s.rpc<string[]>('cs_web_exclusions', {job,token:removed.token});
    assert.ok(exclusions.includes(officeUrl) && exclusions.includes(finalUrl));
    const registrations = await (await s.call(sites, actor)).json();
    await old.db.exec(await readFile(new URL('../supabase/migrations/202612080002_reference_site_priority_only.sql', import.meta.url), 'utf8'));
    assert.equal(await s.rpc('cs_complete', {job,token:removed.token,body:'移行前の検索結果',cited:[],route:{}}), false);
    const fresh = await s.rpc<Claim>('cs_claim', {job});
    assert.deepEqual(await (await s.call(sites, actor)).json(), registrations);
    assert.deepEqual(await s.rpc('cs_web_exclusions', {job,token:fresh.token}), []);
    assert.equal(await s.rpc('cs_web_exclusions', {job,token:randomUUID()}), null);
    const webSources = [[officeUrl, finalUrl], [indicatorUrl, indicatorUrl + '/guide']].map(([foundUrl,url]) =>
      ({via:'search', foundUrl, url, retrievedAt:new Date().toISOString(), title:'公開ページ'}));
    assert.equal(await s.rpc('cs_complete', {job,token:fresh.token,body:'一般検索の結果',cited:[],route:{webSources}}), true);
    const [historicalAnswer, newAnswer] = await s.adminTurns();
    assert.deepEqual(historicalAnswer, past);
    assert.deepEqual(newAnswer.sources.map((source: {url:string;via:string}) => [source.url,source.via]),
      [[finalUrl,'search'], [indicatorUrl + '/guide','search']]);
  } finally { await old.db.close(); }
});

test('優先参照先を解除したボットでは同じURLを一般検索の出典にでき、再登録すると優先調査に戻る', async () => {
  const calls: string[] = [];
  const read: PageReader = async (url, options) => {
    assert.equal(url, officeUrl);
    calls.push(options?.navigation ? '優先調査' : '検索結果の確認');
    return pageText(url, '窓口は17時までです。', false);
  };
  const search: SearchWeb = async () => {
    calls.push('一般検索');
    return [{url:officeUrl, title:'公式の窓口案内', text:'平日の受付は17時までです。'}];
  };
  const a = await setup(false, local, read, search), b = await setup(false, local, read, search);
  const path = (bot: typeof a) => '/admin/bots/' + bot.botId + '/reference-sites';
  const generate: Generate = async (_, input) => {
    const page = input.pages?.[0];
    if (page) return {kind:'answer', text:page.text, cited:[page.id]};
    return {kind:'research', sites:input.referenceSites?.length ? ['R1'] : [], terms:['窓口']};
  };
  async function ask(bot: typeof a) {
    calls.length = 0;
    await answerJob(await bot.post('窓口の受付時間は？'), bot.rpc, generate, 'fixture', bot.web.crawl, bot.web.search);
    return (await bot.adminTurns()).at(-1);
  }
  for (const bot of [a,b]) assert.equal((await bot.call(path(bot), actor, {url:officeUrl})).status, 201);
  const initial = await ask(a);
  assert.deepEqual(calls, ['優先調査']);
  assert.equal(initial.sources[0].registeredUrl, officeUrl);
  for (const body of [{}, {stop:true}, {stop:false}]) {
    const [site] = await (await a.call(path(a), actor)).json();
    const remove = path(a) + '/' + site.id + '/remove';
    assert.deepEqual(await (await a.call(remove, actor, body)).json(), {removed:true});
    assert.deepEqual(await (await a.call(path(a), actor)).json(), []);
    const answer = await ask(a);
    assert.deepEqual(calls, ['一般検索']);
    assert.match(answer.answer, /平日の受付は17時まで/);
    assert.equal(answer.sources.length, 1);
    assert.equal(answer.sources[0].via, 'search');
    assert.equal(answer.sources[0].foundUrl, officeUrl);
    assert.equal(answer.sources[0].url, officeUrl);
    assert.equal(answer.sources[0].registeredUrl, undefined);
    const other = await ask(b);
    assert.deepEqual(calls, ['優先調査']);
    assert.equal(other.sources[0].registeredUrl, officeUrl);
    assert.equal((await a.call(path(a), actor, {url:officeUrl})).status, 201);
    assert.deepEqual(await (await a.call(remove, actor, body)).json(), {removed:false});
  }
  const restored = await ask(a);
  assert.deepEqual(calls, ['優先調査']);
  assert.equal(restored.sources[0].registeredUrl, officeUrl);
});

test('優先サイトは必要なときだけ取得し、登録URL・最終URL・取得日時を回答時の根拠として残す', async (t) => {
  const registered = 'https://help.namihi.example.test/pairing';
  const final = registered + '/guide';
  const html = await readFile(new URL('./fixtures/web/pairing.html', import.meta.url), 'utf8');
  const retrieved = pageText(final, html, true);
  const fetched: string[] = [];
  const s = await setup(false, local, async url => { fetched.push(url); return retrieved; });
  const path = '/admin/bots/' + s.botId + '/reference-sites';
  await s.call(path, actor, { url: registered });
  const question = '波灯リーダーの E17 の直し方は？ 連絡先は aoi@example.test、注文番号は ORD-0099';
  const messages: { history: unknown; referenceSites?: unknown; pages?: { id: string; text: string }[] }[] = [];
  const prefixes: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const data = JSON.parse(String(init.body));
    prefixes.push(JSON.stringify(data.input.slice(0, 2)));
    const input = JSON.parse(data.input[2].content);
    messages.push(input);
    const step = '「接続設定」で「再ペアリング」を選んでください。';
    const result = input.pages
      ? { kind: 'findings', findings: [{ item: 1, text: step, evidence: [{ source: 'W1', quote: step }] }] }
      : { kind: 'research', sites: ['R1', 'R1', 'https://unregistered.example.test/'],
          terms: ['波灯リーダー'], items: [{ label: 'E17 の直し方', terms: ['E17'] }] };
    return Response.json({ status: 'completed', usage: { input_tokens: 100, output_tokens: 5 },
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
  });
  const read = async (job: string, token: string, site: {id: string}) => {
    const response = await s.call('/internal/reference-page', token, { job, site: site.id });
    assert.equal(response.status, 200);
    return response.json();
  };
  await answerJob(await s.post(), s.rpc, model, 'fixed', read);
  assert.deepEqual(fetched, []);
  const job = await s.post(question);
  await answerJob(job, s.rpc, openai('test'), 'gpt-6.2-sol', read);
  assert.deepEqual(fetched, [registered]);
  assert.deepEqual(messages[0].referenceSites, [{ id: 'R1', url: registered }]);
  assert.equal(messages[0].pages, undefined);
  assert.match(messages[1].pages![0].text, /再ペアリング/);
  assert.equal(prefixes[0], prefixes[1]);
  assert.ok(!prefixes[0].includes('再ペアリング'));
  const turn = (await s.adminTurns()).at(-1);
  assert.match(turn.answer, /再ペアリング/);
  assert.deepEqual(turn.sources, [{kind:'web', title:retrieved.title, registeredUrl:registered, url:final, retrievedAt:retrieved.retrievedAt}]);
  const totals = await local.db.query('select known_input_tokens, known_output_tokens from cs_private.answer_model_usage where job_id=$1', [job]);
  assert.deepEqual(totals.rows, [{ known_input_tokens: '200', known_output_tokens: '10' }]);
});

test('優先調査の取得権限を確認し、回答確定前に解除されたら一般検索で得た根拠で再評価する', async () => {
  const url = 'https://help.namihi.example.test/pairing';
  const updated = '接続設定を開いてから再ペアリングします。';
  const s = await setup(false, local, async address => pageText(address, updated, false), async () => [url]);
  const b = await setup();
  const path = '/admin/bots/' + s.botId + '/reference-sites';
  const otherPath = '/admin/bots/' + b.botId + '/reference-sites';
  await s.call(path, actor, {url});
  await b.call(otherPath, actor, {url});
  const [own] = await (await s.call(path, actor)).json();
  const [otherSite] = await (await b.call(otherPath, actor)).json();
  const generate: Generate = async (_model, input) => input.pages?.length
    ? {kind:'answer', text:input.pages[0].text, cited:[input.pages[0].id]}
    : {kind:'research', sites:input.referenceSites?.length ? ['R1'] : [], terms:['再接続']};
  await answerJob(await s.post('再接続の手順は？'), s.rpc, generate, 'fixed', async () => { throw Error('unavailable'); });
  const failed = (await s.adminTurns()).at(-1);
  assert.deepEqual(failed.sources, []);
  assert.match(failed.answer, /参照先のページを読み込めませんでした/);
  const job = await s.post('再接続の手順は？');
  await answerJob(job, s.rpc, generate, 'fixed', async (job, token, site) => {
    assert.equal(await s.rpc('cs_reference_page_url',{job,token,site:otherSite.id}), null);
    assert.equal(await s.rpc('cs_reference_page_url',{job,token:randomUUID(),site:site.id}), null);
    assert.equal(site.id, own.id);
    await s.call(path + '/' + own.id + '/remove', actor, {});
    assert.equal(await s.rpc('cs_reference_page_url',{job,token,site:site.id}), null);
    return pageText(url, '再ペアリングします。', false);
  });
  assert.equal((await s.adminTurns()).at(-1).status, 'pending');
  await answerJob(job, s.rpc, generate, 'fixed', s.web.crawl, s.web.search);
  const revised = (await s.adminTurns()).at(-1);
  assert.equal(revised.answer, updated);
  assert.equal(revised.sources[0].foundUrl, url);
  assert.equal(revised.sources[0].via, 'search');
});

test('登録トップから回答ページをたどり、不足時のみ安全な語で一般検索し、採用した根拠を保存する', async () => {
  const demoOrigin = 'http://127.0.0.1:4991';
  const pairingPage = demoReferenceUrl(pairingHelpUrl, demoOrigin), indicatorPage = demoReferenceUrl(indicatorUrl, demoOrigin);
  const calls: (string | string[])[] = [];
  const s = await setup(false, local, async (url, options) => {
    calls.push(url);
    return readDemoReferencePage(url, undefined, options, demoOrigin);
  }, async terms => {
    calls.push(terms);
    return [indicatorUrl, indicatorUrl + '#top', 'https://missing.example.test/'];
  });
  const { web } = s;
  await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, { url: helpIndexUrl });
  const generate: Generate = async (_, input) => {
    const pairing = input.question.includes('E17');
    const page = input.pages?.find(p => p.url === (pairing ? pairingPage : indicatorPage));
    if (page) return { kind: 'answer',
      text: page.text + (page.foundUrl ? '[[W' + (input.pages!.indexOf(page) + 1) + ']]' : ''), cited: [page.id] };
    if (input.pages) return { kind: 'insufficient' };
    return { kind: 'research', sites: pairing ? ['R1'] : [],
      terms: pairing ? ['波灯リーダー', 'E17'] : ['凪色センサー', '点滅', 'aoi', 'ORD-0099', '00011112222', '資料だけの単語'] };
  };
  await answerJob(await s.post(), s.rpc, model, 'fixed', web.crawl, web.search);
  assert.deepEqual(calls, []);
  await answerJob(await s.post('波灯リーダーの E17 の直し方は？ 連絡先は aoi@example.test、注文番号は ORD-0099'),
    s.rpc, generate, 'fixed', web.crawl, web.search);
  assert.deepEqual(calls.splice(0), [helpIndexUrl, pairingPage]);
  const priority = (await s.adminTurns()).at(-1);
  assert.match(priority.answer, /再ペアリング/);
  assert.equal(priority.sources.length, 1);
  assert.equal(priority.sources[0].registeredUrl, helpIndexUrl);
  assert.equal(priority.sources[0].url, pairingPage);

  const question = '凪色センサーの点滅。連絡先は aoi@example.test、注文番号は ORD-0099、電話は00011112222。';
  await answerJob(await s.post(question), s.rpc, generate, 'fixed', web.crawl, web.search);
  assert.deepEqual(calls, [['凪色センサー', '点滅'], indicatorUrl, 'https://missing.example.test/']);
  const general = (await s.adminTurns()).at(-1);
  assert.match(general.answer, /校正開始/);
  assert.deepEqual(general.sources, [{kind:'web', via:'search', evidenceKind:'page_body', title:'凪色センサーのランプ表示',
    url:indicatorPage, foundUrl:indicatorUrl, offsets:[general.answer.length], retrievedAt:general.sources[0].retrievedAt}]);
  assert.ok(Number.isFinite(Date.parse(general.sources[0].retrievedAt)));
  const [internalOnly, siteOnly, searchOnly] = await s.turns();
  assert.deepEqual(internalOnly.sources, []);
  assert.deepEqual(siteOnly.sources, []);
  assert.deepEqual(searchOnly.sources, [{title:'凪色センサーのランプ表示', url:indicatorPage, offsets:[searchOnly.answer.length]}]);
});

test('一般検索は登録ゼロでも実行でき、失効した実行権・安全な語のない依頼・取得障害を扱う', async () => {
  let calls = 0;
  const s = await setup(false, local, async () => { throw Error('unreadable'); }, async () => {
    calls++;
    if (calls === 1) return [indicatorUrl];
    throw Error('unavailable');
  });
  const { web } = s;
  const plan: Generate = async () => ({kind:'research', terms:['点滅']});
  const job = await s.post('点滅について。返信先は aoi@example.test');
  const {token} = await s.rpc<Claim>('cs_claim', { job });
  assert.deepEqual(await web.search(job, randomUUID(), ['点滅'], () => {}), []);
  assert.equal((await s.call('/internal/search-pages', token, {job,urls:[indicatorUrl]})).status, 403);
  assert.deepEqual(await web.search(job, token, ['質問にない語','aoi','aoi@example.test'], () => {}), []);
  assert.equal(calls, 0);
  assert.deepEqual(await web.search(job, token, ['点滅'], () => {}), []);
  await s.rpc('cs_retry', {job,token});
  assert.deepEqual(await web.search(job, token, ['点滅'], () => {}), []);
  await answerJob(job, s.rpc, plan, 'fixed', web.crawl, web.search);
  assert.equal(calls, 2);
  const turn = (await s.turns()).at(-1);
  assert.equal(turn.status, 'answered');
  assert.deepEqual(turn.sources, []);
  assert.deepEqual((await s.adminTurns()).at(-1).sources, []);
});

test('優先サイト未登録の一般検索と、取得後に設定が変わった回答の再評価', async () => {
  const redirected = indicatorUrl + '/current';
  const retrievedAt = '2026-12-08T03:45:00.000Z';
  const s = await setup(false, local, async () => ({...pageText(redirected, '校正開始を選択します。', false), retrievedAt}),
    async () => [indicatorUrl]);
  const { web } = s;
  const generate: Generate = async (_, input) => {
    const page = input.pages?.find(p => p.foundUrl === indicatorUrl);
    return page ? { kind:'answer', text:page.text, cited:[page.id] } : { kind:'research', terms:['凪色センサー'] };
  };
  const job = await s.post('凪色センサーの表示は？');
  await answerJob(job, s.rpc, generate, 'fixed', web.crawl, async (...args) => {
    const pages = await web.search(...args);
    await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, {url:helpIndexUrl});
    return pages;
  });
  assert.equal((await s.adminTurns()).at(-1).status, 'pending');
  const [entry] = await (await s.call('/admin/bots/' + s.botId + '/reference-sites', actor)).json();
  await s.call('/admin/bots/' + s.botId + '/reference-sites/' + entry.id + '/remove', actor, {});
  await answerJob(job, s.rpc, generate, 'fixed', web.crawl, web.search);
  const turn = (await s.adminTurns()).at(-1);
  assert.match(turn.answer, /校正開始/);
  assert.equal(turn.sources[0].evidenceKind, 'page_body');
  assert.equal(turn.sources[0].retrievedAt, retrievedAt);
  assert.ok(!('receivedAt' in turn.sources[0]));
  assert.equal((await s.turns()).at(-1).sources[0].url, redirected);
  assert.equal(turn.sources[0].url, redirected);
  assert.equal(turn.sources[0].foundUrl, indicatorUrl);
  assert.equal(turn.sources[0].via, 'search');
});

test('自社資料・優先サイト・一般検索を組み合わせた回答は採用した一般検索の位置だけを保存する', async () => {
  const first = 'https://manual.example.test/light', second = 'https://manual.example.test/reset';
  const unused = 'https://manual.example.test/unused';
  const s = await setup(false, local, async url => pageText(url, '公式の製品案内です。', false),
    async () => [first, second, unused]);
  await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, {url:helpIndexUrl});
  // This registered URL is discovered by general search in this answer.
  await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, {url:first});
  const one = '青い点滅💡は校正待ちです。', two = '設定から校正を始めます。', own = 'お問い合わせは受付時間内にお願いします。';
  const generate: Generate = async (_, input) => {
    if (!input.pages) return {kind:'research',sites:['R1'],terms:['点滅']};
    if (!input.pages.some(p => p.foundUrl)) return {kind:'insufficient'};
    const [priority, light, reset] = input.pages;
    if (input.question.includes('再確認')) return {kind:'answer',
      text:one + '[[W2]]' + two + '[[W2]]' + own, cited:[input.sources[0].id,light.id]};

    return {kind:'answer',text:one + '[[W2]]' + two + '[[W3]][[W2]]' + own,
      cited:[input.sources[0].id,priority.id,light.id,reset.id]};
  };
  await answerJob(await s.post('点滅について'), s.rpc, generate, 'fixed', s.web.crawl, s.web.search);
  const turn = (await s.adminTurns()).at(-1);
  assert.equal(turn.answer, one + two + own);
  assert.equal(turn.sources.length, 4);
  assert.equal(turn.sources[1].url, helpIndexUrl);
  assert.equal(turn.sources[1].offsets, undefined);
  assert.deepEqual(turn.sources.slice(2).map((p: {url:string; offsets:number[]}) => [p.url,p.offsets]),
    [[first,[one.length,one.length + two.length]],[second,[one.length + two.length]]]);
  const customer = (await s.turns()).at(-1);
  assert.equal(customer.answer, turn.answer);
  assert.deepEqual(customer.sources, [
    { title: turn.sources[2].title, url: first, offsets: [one.length, one.length + two.length] },
    { title: turn.sources[3].title, url: second, offsets: [one.length + two.length] },
  ]);
  assert.deepEqual((await s.turns()).at(-1), customer);

  await answerJob(await s.post('点滅について再確認'), s.rpc, generate, 'fixed', s.web.crawl, s.web.search);
  const mixed = (await s.turns()).at(-1);
  assert.deepEqual(mixed.sources, [{ title: turn.sources[2].title, url: first, offsets: [one.length, one.length + two.length] }]);
  assert.equal((await s.adminTurns()).at(-1).sources.length, 2);
  assert.deepEqual((await s.turns()).at(-1), mixed);
});

test('引用箇所を特定できない検索結果は取得した原文で確認し、公開リンクと利用量を確定する', async t => {
  const url = 'https://manual.example.test/indicator';
  const seen: string[] = [];
  const s = await setup(false, local, async address => {
    assert.equal(address, url);
    seen.push('read');
    return pageText(url, '青ランプは校正待ちです。', false);
  }, solWebSearch('test'));
  const external = '青ランプは校正待ちです。', internal = '支払期限は翌月20日です。';
  t.mock.method(globalThis, 'fetch', async (address: string, init: RequestInit) => {
    assert.equal(address, 'https://api.openai.com/v1/responses');
    const req = JSON.parse(String(init.body));
    const output = (content: object, calls: object[] = []) => Response.json({status:'completed',
      usage:{input_tokens:100,output_tokens:10},
      output:[...calls,{type:'message',role:'assistant',content:[{type:'output_text',...content}]}]});
    if (req.tools?.[0].type === 'web_search') {
      seen.push('search');
      assert.deepEqual(JSON.parse(req.input), {context:['青ランプ'],targets:[['意味']]});
      return output({text:'未検証の説明です。',annotations:[{type:'url_citation',url}]},
        [{type:'web_search_call',status:'completed',action:{type:'search'}}]);
    }
    const input = JSON.parse(req.input.at(-1).content);
    if (!input.pages?.length) {
      if (!input.requestItemPlan) {
        seen.push('partial');
        return output({text:JSON.stringify({kind:'answer',text:internal,cited:['S1']})});
      }
      seen.push('plan');
      return output({text:JSON.stringify({kind:'research',terms:['青ランプ','aoi','ORD-0099'],
        items:[{label:'ランプの意味',terms:['意味']},{label:'支払期限',terms:['支払期限']}],
        findings:[{item:2,text:internal,evidence:[{source:'S1',quote:'支払期限は翌月20日'}]}]})});
    }
    seen.push('answer');
    assert.deepEqual(input.pages.map((p: {text:string}) => p.text), [external]);
    assert.deepEqual(input.checkItems,[{item:1,label:'ランプの意味'}]);
    return output({text:JSON.stringify({kind:'findings',findings:[
      {item:1,text:external,evidence:[{source:'W1',quote:'青ランプは校正待ちです。'}]},
    ]})});
  });
  const job = await s.post('青ランプの意味と支払期限は？ 連絡先は aoi@example.test、注文番号は ORD-0099');
  await answerJob(job, s.rpc, openai('test'), 'gpt-6.2-astra', s.web.crawl, s.web.search);
  assert.deepEqual(seen, ['partial','plan','search','read','answer']);
  const turn = (await s.adminTurns()).at(-1);
  assert.equal(turn.answer, external + '\n' + internal);
  assert.deepEqual(turn.sources[1].offsets, [external.length]);
  assert.equal(turn.sources[1].url, url);
  assert.deepEqual((await s.turns()).at(-1).sources, [
    { title: turn.sources[1].title, url, offsets: [external.length] },
  ]);
  const calls = await local.db.query('select attempt, ordinal, purpose, model, outcome from cs_private.answer_model_calls where job_id=$1 order by ordinal', [job]);
  assert.deepEqual(calls.rows, ['answer','research_plan','web_search','evidence_check'].map((purpose, i) => ({
    attempt: 1, ordinal: i + 1, purpose, model: purpose === 'web_search' ? 'gpt-6.2-sol' : 'gpt-6.2-astra', outcome: 'succeeded',
  })));
  const totals = await local.db.query('select known_input_tokens, known_output_tokens, known_web_search_calls from cs_private.answer_model_usage where job_id=$1', [job]);
  assert.deepEqual(totals.rows, [{ known_input_tokens: '400', known_output_tokens: '40', known_web_search_calls: 1 }]);
});

for (const searchEnabled of [false, true]) {
  test('A16: Claudeで資料と登録サイトを使い、一般検索用キー' + (searchEnabled ? 'ありならSolで補う' : 'なしなら一般検索を呼ばない'), async t => {
    const answerModel = 'claude-sonnet-5-5';
    const due = '支払期限は翌月20日です。', hours = '窓口は平日営業です。', lamp = '青ランプは校正待ちです。';
    const s = await setup(false, local, async url => pageText(url, url === helpIndexUrl ? hours : lamp, false),
      undefined, serverAnswerDefault({ ANSWER_MODEL: answerModel }));
    await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, { url: helpIndexUrl });
    const job = await s.post('支払期限、窓口、青ランプの意味を教えてください');
    const requests: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string | Request, init?: RequestInit) => {
      if (url instanceof Request) return s.api(url);
      const body = JSON.parse(String(init?.body));
      if (url.startsWith('https://db.test/rest/v1/rpc/'))
        return Response.json(await s.rpc(url.split('/').pop()!, body) ?? null);
      requests.push(url);
      if (url === 'https://api.openai.com/v1/responses') {
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer search-key');
        assert.equal(body.model, 'gpt-6.2-sol');
        assert.equal(body.tools[0].type, 'web_search');
        return Response.json({ status: 'completed', output: [
          { type: 'web_search_call', status: 'completed', action: { type: 'search' } },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: lamp, annotations: [
            { type: 'url_citation', url: indicatorUrl, start_index: 0, end_index: lamp.length },
          ] }] },
        ] });
      }
      assert.equal(url, 'https://api.anthropic.com/v1/messages');
      assert.equal(new Headers(init?.headers).get('x-api-key'), 'answer-key');
      assert.equal(body.model, answerModel);
      const input = JSON.parse(body.messages[0].content.at(-1).text);
      function finding(item: number, text: string, source: string) {
        return { item, text, evidence: [{ source, quote: text }] };
      }
      let result;
      if (!input.pages) {
        assert.equal(!!input.canSearch, searchEnabled);
        result = { kind: 'research', sites: ['R1'], terms: ['青ランプ'], items: [
          { label: '支払期限', terms: [] }, { label: '窓口', terms: ['窓口'] }, { label: '青ランプ', terms: ['青ランプ'] },
        ], findings: [finding(1, due, 'S1')] };
      } else {
        result = { kind: 'findings', findings: input.pages.length === 1
          ? [finding(2, hours, 'W1')] : [finding(3, lamp, 'W2')] };
      }
      return Response.json({ content: [{ type: 'text', text: JSON.stringify(result) }] });
    });
    await answerWorker.queue({ queue: 'cs-chat-answers', messages: [
      { body: { jobId: job }, ack() {}, retry() { assert.fail('回答の再試行'); } },
    ] }, { SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'internal-test',
      ANTHROPIC_API_KEY: 'answer-key', OPENAI_API_KEY: searchEnabled ? 'search-key' : undefined,
      ANSWERS: { async sendBatch() {} } });
    const turn = (await s.adminTurns()).at(-1);
    assert.ok(turn.answer.includes(due) && turn.answer.includes(hours));
    assert.equal(turn.answer.includes(lamp), searchEnabled);
    if (!searchEnabled) assert.match(turn.answer, /「青ランプ」については、参照した情報で裏付けを確認できませんでした/);
    const customer = (await s.turns()).at(-1);
    assert.deepEqual(customer.sources.map((source: {url: string}) => source.url), searchEnabled ? [indicatorUrl] : []);
    assert.equal(requests.filter(url => url === 'https://api.openai.com/v1/responses').length, searchEnabled ? 1 : 0);
    const calls = await local.db.query('select purpose, provider, model, outcome from cs_private.answer_model_calls where job_id=$1 order by ordinal', [job]);
    const purposes = searchEnabled ? ['answer', 'evidence_check', 'web_search', 'evidence_check'] : ['answer', 'evidence_check'];
    assert.deepEqual(calls.rows, purposes.map(purpose => ({ purpose, outcome: 'succeeded',
      provider: purpose === 'web_search' ? 'openai' : 'anthropic', model: purpose === 'web_search' ? 'gpt-6.2-sol' : answerModel })));
  });
}

test('CloudWatchの設定値をWeb引用から回答し、再取得が403になるページにも根拠リンクを残す', async t => {
  t.mock.timers.enable({apis:['Date'], now:Date.now()});
  const url = 'https://docs.aws.amazon.com/ja_jp/AmazonCloudWatch/latest/monitoring/alarms-and-missing-data.html';
  const fact = '欠落データの設定値は breaching、notBreaching、ignore、missing の4つです。';
  const marker = '([AWS](' + url + '))';
  const citation = {type:'url_citation',url,title:'CloudWatch アラームの欠落データ',
    start_index:fact.length + 1, end_index:fact.length + 1 + marker.length};
  const reads = t.mock.fn(async () => { throw Error('403 Forbidden'); });
  let receivedAt: string | undefined;
  const check = t.mock.fn(async (address: string) => {
    assert.equal(address, url);
    t.mock.timers.tick(1000);
  });
  const s = await setup(false, local, reads, solWebSearch('test'), undefined, check);
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    t.mock.timers.tick(100);
    receivedAt = new Date().toISOString();
    const req = JSON.parse(String(init.body));
    assert.deepEqual(JSON.parse(req.input), ['CloudWatch','欠落データ']);
    assert.match(req.instructions, /設定値・選択肢/);
    assert.doesNotMatch(JSON.stringify(req), /aoi@example|ORD-0099/);
    return Response.json({status:'completed', output:[
      {type:'web_search_call',status:'completed',action:{type:'search'}},
      {type:'message',role:'assistant',content:[{type:'output_text',text:fact+' '+marker+'\n引用のない推測',
        annotations:[citation]}]},
    ]});
  });
  const generate: Generate = async (_, input) => {
    const page = input.pages?.[0];
    if (!page) return {kind:'research',terms:['CloudWatch','欠落データ','aoi','ORD-0099'],goal:'設定値・選択肢'};
    assert.equal(page.text, fact);
    return {kind:'answer',text:page.text+'[[W1]]',cited:[page.id]};
  };
  const job = await s.post('CloudWatchの欠落データの設定値は？ 連絡先は aoi@example.test、注文番号は ORD-0099');
  await answerJob(job, s.rpc, generate, 'fixed', s.web.crawl, s.web.search);
  const turn = (await s.adminTurns()).at(-1);
  assert.equal(turn.answer, fact);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(check.mock.callCount(), 1);
  const [source] = turn.sources;
  assert.equal(source.evidenceKind, 'search_quote');
  assert.equal(source.foundUrl, url);
  assert.ok(receivedAt);
  assert.equal(source.receivedAt, receivedAt);
  assert.ok(!('retrievedAt' in source));
  assert.deepEqual((await s.turns()).at(-1).sources, [{title:citation.title, url, offsets:[fact.length]}]);
  assert.deepEqual(turn.sources.map((p: {url:string;via:string;offsets:number[]}) => [p.url,p.via,p.offsets]),
    [[url,'search',[fact.length]]]);
});

test('一般検索の出典は種類に対応するURLと日時がそろった場合だけDBに確定する', async () => {
  const s = await setup();
  const now = new Date().toISOString();
  const quote = {via:'search', evidenceKind:'search_quote', foundUrl:indicatorUrl, url:indicatorUrl,
    title:'点滅の説明', receivedAt:now};
  const body = {via:'search', evidenceKind:'page_body', foundUrl:indicatorUrl, url:indicatorUrl + '/current',
    title:'マニュアル', retrievedAt:now};
  for (const invalid of [
    {...quote, url:body.url}, {...quote, receivedAt:null}, {...quote, retrievedAt:now},
    {...body, retrievedAt:null}, {...body, receivedAt:now}, {...body, evidenceKind:'unknown'},
  ]) {
    const job = await s.post();
    const {token} = await s.rpc<Claim>('cs_claim', {job});
    assert.equal(await s.rpc('cs_complete', {job, token, cited:[], body:'回答', route:{webSources:[invalid]}}), false);
    const retry = await s.rpc<Claim>('cs_claim', {job});
    assert.equal(await s.rpc('cs_complete', {job, token:retry.token, cited:[], body:'回答', route:{webSources:[quote, body]}}), true);
  }
  const turn = (await s.adminTurns()).at(-1);
  assert.deepEqual(turn.sources, [quote,body].map(source => ({...source,kind:'web'})));
});

test('公開仕様を項目ごとに照合し、不足分だけを再検索して確認済みの記述とリンクを残す', async () => {
  const url = 'https://museum.example.test/visiting';
  const opening = '開館時刻は9時です。', closure = '休館日は水曜日です。';
  const question = 'みなと美術館の開館時刻と休館日を教えて。連絡先は aoi@example.test。';
  for (const scenario of ['初回で完了','追加で完了','本文で完了','追加でも不明']) {
    const calls: { context: string[]; targets?: string[][] }[] = [];
    const checks: number[][] = [];
    const s = await setup(false, local, async address => pageText(address,closure,false),
      async (context, _usage, _deadline, _goal, targets) => {
        calls.push({ context, targets });
        if (scenario === '本文で完了' && calls.length === 2) return [url];
        const text = calls.length === 1 ? (scenario === '初回で完了' ? opening + closure : opening) :
          scenario === '追加で完了' ? closure : 'アクセスは中央口からです。';
        return [{url,title:'みなと美術館の利用案内',text}];
      });
    const generate: Generate = async (_, input) => {
      if (!input.checkItems) return { kind:'research', terms:['みなと美術館','aoi'],
        items:[{label:'開館時刻',terms:['開館時刻'],ifUnresolved:{kind:'clarify',text:'どの展示室ですか？'}},
          {label:'休館日',terms:['休館日','aoi@example.test']}] };
      checks.push(input.checkItems.map(x => x.item));
      const findings = input.checkItems.map(({item}) => {
        const fact = item === 1 ? opening : closure;
        // A valid page ID alone must not substantiate a made-up quote.
        const index = input.pages!.findIndex(page => page.text.includes(fact));
        return {item, text:fact, evidence:[{source:index < 0 ? 'W1' : 'W' + (index + 1),quote:index < 0 ? '毎週水曜日' : fact}]};
      });
      return {kind:'findings',findings,terms:['外部ページ由来の検索語']};
    };
    const job = await s.post(question);
    await answerJob(job,s.rpc,generate,'fixed',s.web.crawl,s.web.search);
    const turn = (await s.adminTurns()).at(-1);
    const expectedCalls = [{context:['みなと美術館'],targets:[['開館時刻'],['休館日']]}];
    if (scenario !== '初回で完了') expectedCalls.push({context:['みなと美術館'],targets:[['休館日']]});
    assert.deepEqual(calls, expectedCalls);
    assert.deepEqual(checks, scenario === '初回で完了' ? [[1,2]] : [[1,2],[2]]);
    const second = scenario === '追加で完了' || scenario === '本文で完了';
    assert.equal(turn.sources.length,second ? 2 : 1);
    assert.equal(turn.sources[0].url,url);
    assert.equal(turn.sources[0].evidenceKind,'search_quote');
    if (second) {
      const source = turn.sources[1];
      assert.equal(source.url,url);
      assert.equal(source.evidenceKind,scenario === '本文で完了' ? 'page_body' : 'search_quote');
      assert.deepEqual(source.offsets,[turn.answer.length]);
    }
    assert.equal(turn.answer, opening + '\n' + (scenario === '追加でも不明' ?
      '「休館日」については、参照した情報で裏付けを確認できませんでした。' : closure));
    assert.deepEqual(turn.sources[0].offsets, scenario === '初回で完了' ? [opening.length,turn.answer.length] : [opening.length]);
    const visitor = (await s.turns()).at(-1);
    assert.deepEqual(visitor.sources, [{ title: 'みなと美術館の利用案内', url,
      offsets: [scenario === '追加でも不明' ? opening.length : visitor.answer.length] }]);
  }
});

test('E09: 一般検索の引用で複数項目が未解決なら、追加検索で本文も照合する', async () => {
  const url = 'https://museum.example.test/guide';
  const facts = ['開館は9時です。', '閉館は18時です。', '休館は水曜日です。'];
  let reads = 0;
  const s = await setup(false, local, async address => {
    reads++;
    return pageText(address, facts.join(''), false);
  }, async () => [{ url, title: '利用案内', text: facts[0] }]);
  await answerJob(await s.post('美術館の開館と閉館と休館を教えてください。'), s.rpc, async (_, input) => {
    if (!input.checkItems) return { kind: 'research', items: ['開館', '閉館', '休館'].map(label => ({ label, terms: [label] })) };
    return { kind: 'findings', findings: input.checkItems.flatMap(({ item }) => {
      const text = facts[item - 1];
      const index = input.pages!.findIndex(page => page.text.includes(text));
      return index < 0 ? [] : [{ item, text, evidence: [{ source: 'W' + (index + 1), quote: text }] }];
    }) };
  }, 'fixed', s.web.crawl, s.web.search);
  const [turn] = await s.adminTurns();
  assert.equal(reads, 1);
  assert.equal(turn.answer, facts.join('\n'));
  assert.deepEqual(turn.sources.map((source: { evidenceKind: string }) => source.evidenceKind), ['search_quote', 'page_body']);
});

test('複数項目の根拠が公開資料でそろえばサイト内調査や一般検索をせずに確定する', async () => {
  const s = await setup();
  const job = await s.post('法人契約の締日と支払期限は？');
  let attempts = 0;
  const unexpected = async () => { attempts++; return []; };
  await answerJob(job,s.rpc,async () => ({kind:'research',terms:['法人契約'],
    items:[{label:'締日',terms:['締日']},{label:'期限',terms:['支払期限']}],
    findings:[{item:1,text:'月末締めです。',evidence:[{source:'S1',quote:'月末締め'}]},
      {item:2,text:'支払期限は翌月20日です。',evidence:[{source:'S1',quote:'支払期限は翌月20日'}]}],
  }),'fixed',unexpected,unexpected);
  assert.equal(attempts,0);
  const turn = (await s.adminTurns()).at(-1);
  assert.equal(turn.answer,'月末締めです。\n支払期限は翌月20日です。');
  assert.equal(turn.sources.length,1);
});

test('社内台帳の集計は未確認項目を資料で再照合し、回答案の計算結果と確認済みセルを引き継ぐ', async t => {
  const s = await setup();
  for (const name of ['出荷通知障害の受付手順.docx', '再処理受付台帳.xlsx']) {
    const bytes = await readFile(new URL('./fixtures/aws-support-advanced/取込用/' + name, import.meta.url));
    const upload = await uploadFixture(s, name, name, undefined, 0, undefined, bytes);
    assert.equal((await upload.publish()).status, 200);
  }
  const question = 'IR-1204で再処理の対象になる出荷通知は合計何件ですか？ 採用した明細キーと内訳を示してください。AK-01の古い行、AK-03、別環境の行をどう扱ったかも教えてください。';
  const total = '再処理対象は520件です。';
  const detailLines = ['AK-01は改訂2の290件、AK-02は210件、AK-07は20件。', 'AK-01の旧版、最新が取消のAK-03、大阪待機と東京検証は対象外です。'];
  const details = detailLines.join('');
  const items = [{ label: '対象件数', terms: [] }, { label: '採用した明細と除外理由', terms: [] }];
  let scenario: '計画のみ' | '回答案あり' = '計画のみ';
  const phases: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/files')) return Response.json({ id: 'file-ir' });
    assert.ok(url.endsWith('/v1/responses'));
    const req = JSON.parse(String(init.body));
    const corpus = req.input[1].content[0].text;
    const source = corpus.match(/\[(S\d+)\] Excel原本/)[1];
    const section = corpus.match(/\[(S\d+)\] [^\n]*対象件数の確定順序/)[1];
    const excelCells = [{ source, sheet: '対象明細', range: 'A5:I14' }, { source, sheet: '対象明細', range: 'A22:I22' }];
    const input = JSON.parse(req.input[2].content);
    const output = (result: object, tool = false) => Response.json({ status: 'completed', output: [
      ...(tool ? [{ type: 'code_interpreter_call', status: 'completed' }] : []),
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(result) }] },
    ] });
    if (scenario === '回答案あり' && !input.requestItemPlan && !input.checkItems) {
      phases.push('draft');
      return output({ kind: 'answer', text: total, cited: [source], excelCells }, true);
    }
    if (scenario === '回答案あり') assert.deepEqual(input.answerDraft, { text: total, cited: [source], excelCells });
    if (!input.checkItems) {
      phases.push('plan');
      return output({ kind: 'research', sites: [], items, findings: [] });
    }
    phases.push('check');
    assert.deepEqual(input.pages, []);
    assert.deepEqual(input.checkItems.map((item: { label: string }) => item.label), items.map(item => item.label));
    return output({ kind: 'findings', excelCells, findings: [
      { item: 1, text: total, evidence: [{ source }] },
      { item: 2, text: details, evidence: [
        ...detailLines.map(claim => ({ source, claim })),
        { source: section, claim: detailLines[0], quote: '改訂番号が最大の行を採用する。' },
      ] },
    ] }, true); // 明細と除外理由は合計件数だけの回答案からは引き継げない。
  });
  const external = async () => assert.fail('社内台帳の値を外部に照会した');
  for (scenario of ['計画のみ', '回答案あり'] as const) {
    phases.length = 0;
    await answerJob(await s.post(question), s.rpc, openai('test', '30m', s.storage), defaultAnswerModel, external, external);
    const turn = (await s.adminTurns()).at(-1);
    assert.deepEqual(phases, scenario === '回答案あり' ? ['draft', 'plan', 'check'] : ['plan', 'check']);
    assert.equal(turn.answer, total + '\n' + details);
    assert.equal(turn.sources.length, 2);
    assert.ok(turn.sources.some((src: { location: string }) => src.location === '対象明細 A5:I14、対象明細 A22:I22'));
  }
});

test('資料内の未確認項目だけを再照合し、根拠がない項目は推測せず部分回答にする', async () => {
  const s = await setup();
  const deadline = '支払期限は翌月20日です。';
  let checks = 0;
  const generate: Generate = async (_, input) => {
    const supported = { item: 1, text: deadline, evidence: [{ source: 'S1', quote: '翌月20日' }] };
    const unsupported = { item: 2, text: '処理済みです。', evidence: [{ source: 'S1', quote: '処理済み' }] };
    if (!input.checkItems) return { kind: 'research', sites: [], items: [
      { label: '支払期限', terms: [] }, { label: '個別の処理状況', terms: [] },
    ], findings: [supported, unsupported] };
    checks++;
    assert.deepEqual(input.checkItems, [{ item: 2, label: '個別の処理状況' }]);
    return { kind: 'findings', findings: [unsupported] };
  };
  const external = async () => assert.fail('外部照会は不要');
  await answerJob(await s.post('支払期限と、この請求の処理状況は？'), s.rpc, generate, 'fixed', external, external);
  assert.equal(checks, 1);
  assert.equal((await s.turns())[0].answer, deadline + '\n「個別の処理状況」については、参照した情報で裏付けを確認できませんでした。');
});

test('E09: 同じ資料で根拠の対応を再確認したら、同じ照合を繰り返さずに設定モデルへ渡す', async () => {
  const s = await setup();
  const primary = 'gpt-6.1-terra', retry = 'gpt-6.2-sol';
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, {
    expectedVersion: 1, answerModel: primary, retryModel: retry,
  })).status, 200);
  const calls: string[] = [];
  const terms = { item: 1, text: '請求書払いを選べます。', evidence: [{ source: 'S1', quote: '請求書払い' }] };
  const unscoped = { item: 2, text: '締め日は月末です。お支払いは翌月20日までです。',
    evidence: [{ source: 'S1', quote: '月末締めで、支払期限は翌月20日です。' }] };
  const verified = { item: 2, text: '月末締めで、翌月20日までにお支払いください。', evidence: unscoped.evidence };
  await runAnswerJob(await s.post('請求書払いの可否と日程は？'), s.rpc, model => ({
    model, generate: async (_, input) => {
      calls.push(model);
      if (!input.checkItems) return { kind: 'research', items: [{ label: '可否' }, { label: '日程' }],
        findings: [terms, unscoped] };
      assert.deepEqual(input.checkItems, [{ item: 2, label: '日程' }]);
      return { kind: 'findings', findings: [model === retry ? verified : unscoped] };
    },
  }));
  assert.deepEqual(calls, [primary, primary, retry]);
  assert.equal((await s.turns())[0].answer, terms.text + '\n' + verified.text);
});

test('優先サイトの登録では形式・認証情報・変換後のURL長を検証する', async () => {
  const a = await setup();
  const path = '/admin/bots/' + a.botId + '/reference-sites';
  for (const url of [null, '/guide', 'ftp://help.test/', 'https:///guide', 'https://user:pass@help.test/',
    'https://help.test/a b', 'https://help.test/' + 'あ'.repeat(230)]) {
    const result = await a.call(path, actor, { url });
    assert.equal(result.status, 400);
    assert.equal((await result.json()).error, 'invalid_reference_url');
  }
  const url = 'http://help.example.test/案内';
  assert.equal((await a.call(path, actor, { url })).status, 201);
  assert.equal((await (await a.call(path, actor)).json())[0].url, new URL(url).href);
});

test('進行中の問い合わせを所属管理者が読み取り、終了・期限到達時には定期削除の前でも閲覧できない', async () => {
  const s = await setup();
  const base = '/admin/bots/' + s.botId + '/conversations';
  const detail = base + '/' + s.conversationId;
  const list = async () => (await (await s.call(base, actor)).json()).items;
  assert.deepEqual(await list(), []);
  const job = await s.post();
  const [item] = await list();
  assert.deepEqual(item, {
    id: s.conversationId, origin: site, lastActive: item.lastActive, question: '請求書の支払期限はいつですか？',
    firstQuestion: '請求書の支払期限はいつですか？', turnCount: 1, status: 'pending',
  });
  assert.equal((await (await s.call(detail, actor)).json()).turns[0].status, 'pending');
  await answerJob(job, s.rpc, model, 'fixed');
  await s.call(s.documents, actor, {
    ...s.publication, text: '新版の支払期限は翌月25日です。', documentId: s.published.documentId, expectedVersion: 1,
  });
  const reply = await s.call(detail, actor);
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  const data = await reply.json();
  assert.equal(data.lastActive, item.lastActive);
  const cited = data.turns[0].sources[0];
  const original = await (await s.call(citationPath(s.botId, cited), actor)).json();
  assert.match(original.text, /翌月20日/);
  assert.deepEqual(data.turns, [{
    jobId: job, question: item.question, answer: '支払期限は翌月20日です。', answerLanguage: 'ja', status: 'answered',
    sources: [{ documentId: s.published.documentId, sectionId: cited.sectionId, title: s.publication.title, version: 1, location: '青波便の支払方法 › 請求書払い' }],
  }]);
  assert.ok(data.remainingMs > 0);
  assert.equal((await s.call(base, other)).status, 404);
  assert.equal((await s.call(detail, other)).status, 404);
  assert.equal((await s.call(detail, s.key)).status, 401);
  assert.equal((await s.call(detail, actor, {})).status, 404);

  const second = await setup();
  await second.post();
  assert.equal((await s.call(base + '/' + second.conversationId, actor)).status, 404);
  const preview = '/admin/bots/' + s.botId + '/test-chat/conversations';
  const testId = (await (await s.call(preview, actor, {})).json()).conversationId;
  await s.call(preview + '/' + testId + '/messages', actor, { requestId: randomUUID(), text: '管理者のテスト' });
  assert.equal((await s.call(base + '/' + testId, actor)).status, 404);
  assert.deepEqual((await list()).map((c: { id: string }) => c.id), [s.conversationId]);

  await s.call(s.chat + '/close', s.key, {});
  assert.deepEqual(await list(), []);
  assert.equal((await s.call(detail, actor)).status, 404);
  await local.db.query("update cs_private.conversations set last_active=now()-interval '30 minutes' where id=$1", [second.conversationId]);
  const secondBase = '/admin/bots/' + second.botId + '/conversations';
  assert.deepEqual((await (await s.call(secondBase, actor)).json()).items, []);
  assert.equal((await s.call(secondBase + '/' + second.conversationId, actor)).status, 404);
  const stored = await local.db.query<{ closed_at: string | null }>(
    'select closed_at from cs_private.conversations where id=$1', [second.conversationId],
  );
  assert.equal(stored.rows[0].closed_at, null);
});

test('問い合わせ一覧は同時刻の会話を重複なくページ分けし、キー失効後は表示を閉じる', async () => {
  const s = await setup();
  const base = '/admin/bots/' + s.botId + '/conversations';
  const [installation] = await (await s.call(s.install, actor)).json();
  await local.db.query('update cs_private.bots set answer_model=$1 where id=$2', [defaultAnswerModel, s.botId]);
  await local.db.query(`
    with chats as (
      insert into cs_private.conversations(installation_id,subject)
        select $1,'viewer-' || n from generate_series(1,28) n returning id
    ) insert into cs_private.turns(conversation_id,request_id,position,question)
      select id,gen_random_uuid(),1,'お問い合わせ' from chats`, [installation.id]);
  const first = await (await s.call(base, actor)).json();
  assert.equal(first.items.length, 25);
  assert.ok(first.next);
  const anchor = first.items[24].id;
  await local.db.query('update cs_private.conversations set closed_at=now() where id=$1', [anchor]);
  const second = await (await s.call(base + '?before=' + encodeURIComponent(first.next), actor)).json();
  assert.equal(second.items.length, 3);
  assert.equal(second.next, null);
  const ids = [...first.items, ...second.items].map(c => c.id);
  assert.equal(new Set(ids).size, 28);
  assert.equal((await s.call(base + '?before=invalid', actor)).status, 400);
  await s.call(s.install + '/' + installation.id + '/revoke', actor, { expectedVersion: 1 });
  assert.deepEqual((await (await s.call(base, actor)).json()).items, []);
  assert.equal((await s.call(base + '/' + ids[0], actor)).status, 404);
});

test('C11: 100会話の一覧で、追質問後も件名を保ち、全ページの過去の質問と最新の回答状況で検索する', async () => {
  const s = await setup();
  const base = '/admin/bots/' + s.botId + '/conversations';
  const [installation] = await (await s.call(s.install, actor)).json();
  // PGlite can create the initial chat and the next batch in the same millisecond.
  await local.db.query("update cs_private.conversations set created_at=now()-interval '1 minute' where id=$1", [s.conversationId]);
  await local.db.query('update cs_private.bots set answer_model=$1 where id=$2', [defaultAnswerModel, s.botId]);
  await local.db.query(`
    with chats as (
      insert into cs_private.conversations(installation_id,subject)
        select $1,'viewer-' || n from generate_series(1,99) n returning id
    ) insert into cs_private.turns(conversation_id,request_id,position,question,status,answer)
      select id,gen_random_uuid(),1,'配送案内','answered','発送済みです' from chats`, [installation.id]);
  const questions = ['請求書払いは可能ですか？','割引率は10%_ですか？','それはいつまで？'];
  for (const question of questions.slice(0, 2)) await answerJob(await s.post(question), s.rpc, model, 'fixed');
  const lastJob = await s.post(questions[2]);

  const search = async (body: object, token = actor) => {
    const res = await s.call(base + '/search', token, body);
    assert.equal(res.status, 200);
    return (await res.json()).items;
  };
  let cursor = '';
  const listed: string[] = [];
  do {
    const page = await (await s.call(base + (cursor ? '?before=' + encodeURIComponent(cursor) : ''), actor)).json();
    assert.equal(page.items.length, 25);
    listed.push(...page.items.map((row: { id: string }) => row.id));
    cursor = page.next;
  } while (cursor);
  assert.equal(listed.length, 100);
  assert.equal(new Set(listed).size, 100);
  assert.equal(listed.at(-1), s.conversationId);

  const [thread] = await search({ keyword: '10%_', state: 'waiting' });
  assert.equal(thread.id, s.conversationId);
  assert.equal(thread.firstQuestion, questions[0]);
  assert.equal(thread.question, questions[2]);
  assert.equal(thread.turnCount, 3);
  assert.equal(thread.status, 'pending');
  assert.equal('turns' in thread, false);
  assert.deepEqual(await search({ keyword: '10%_', state: 'answered' }), []);
  assert.equal((await search({ keyword: s.conversationId.slice(0,8) }))[0].id, s.conversationId);
  await answerJob(lastJob, s.rpc, model, 'fixed');
  assert.deepEqual(await search({ keyword: '10%_', state: 'waiting' }), []);
  assert.equal((await search({ keyword: '10%_', state: 'answered' }))[0].status, 'answered');
  const detail = await (await s.call(base + '/' + s.conversationId, actor)).json();
  assert.deepEqual(detail.turns.map((turn: { question: string }) => turn.question), questions);
  assert.equal((await s.call(base + '/search', other, { keyword: '10%_' })).status, 404);
  assert.equal((await s.call(base + '/search', s.key, {})).status, 401);
  assert.equal((await s.call(base + '/search', actor, { state: 'unknown' })).status, 400);
  await s.call(s.chat + '/close', s.key, {});
  assert.deepEqual(await search({ keyword: '10%_' }), []);
});

async function expectRateLimited(response: Response) {
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), { error: 'rate_limited' });
}

for (const scope of ['利用者', 'ボット'] as const) {
  test('C17: ' + scope + '単位で過去1分の会話開始を制限し、枠が空くと開始できる', async () => {
    const s = await setup();
    const otherOrigin = 'https://second.example.test';
    const { key } = await (await s.call(s.install, actor, { origin: otherOrigin })).json();
    const limit = scope === '利用者' ? 10 : 120;
    // setup already started one conversation for member-a.
    for (let i = 1; i < limit; i++) {
      const subject = scope === '利用者' ? 'member-a' : 'visitor-' + i;
      assert.equal((await s.call('/chat/conversations', s.key, {}, subject)).status, 201);
    }
    const startHere = () => s.call('/chat/conversations', s.key, {});
    const startElsewhere = () => s.call('/chat/conversations', key, {}, 'member-a', otherOrigin);
    await expectRateLimited(await startHere());
    if (scope === '利用者') assert.equal((await startElsewhere()).status, 201);
    else await expectRateLimited(await startElsewhere());
    await local.db.query("update cs_private.conversations set created_at=now()-interval '1 minute' where id=$1", [s.conversationId]);
    assert.equal((await startHere()).status, 201);
    await expectRateLimited(await startHere());
  });

  test('C17: ' + scope + '単位で過去1分の新規質問を制限し、同じ要求の再送は回答1件になる', async () => {
    const s = await setup();
    const limit = scope === '利用者' ? 20 : 120;
    const chats = [{ path: s.chat, subject: 'member-a' }];
    // The user limit spans multiple conversations; the bot limit spans users.
    const count = scope === '利用者' ? 2 : 8;
    for (let i = 1; i < count; i++) {
      const subject = scope === '利用者' ? 'member-a' : 'visitor-' + i;
      const response = await s.call('/chat/conversations', s.key, {}, subject);
      assert.equal(response.status, 201);
      chats.push({ path: '/chat/conversations/' + (await response.json()).conversationId, subject });
    }
    function send(i: number, requestId = randomUUID()) {
      const chat = chats[i % chats.length];
      return s.call(chat.path + '/messages', s.key, { requestId, text: '支払期限は？' }, chat.subject);
    }
    for (let i = 0; i < limit; i++) {
      const accepted = await send(i);
      assert.equal(accepted.status, 202);
      await answerJob((await accepted.json()).jobId, s.rpc, model, 'fixed');
    }
    const requestId = randomUUID();
    await expectRateLimited(await send(0, requestId));
    assert.equal(s.jobs.length, limit);
    assert.deepEqual((await local.db.query('select id from cs_private.turns where request_id=$1', [requestId])).rows, []);
    await local.db.query("update cs_private.turns set created_at=now()-interval '1 minute' where id=$1", [s.jobs[0]]);
    const accepted = await send(0, requestId);
    assert.equal(accepted.status, 202);
    const { jobId } = await accepted.json();
    assert.deepEqual(await (await send(0, requestId)).json(), { jobId });
    assert.equal(s.jobs.length, limit + 1);
    await answerJob(jobId, s.rpc, model, 'fixed');
    assert.deepEqual((await local.db.query('select id, status from cs_private.turns where request_id=$1', [requestId])).rows,
      [{ id: jobId, status: 'answered' }]);

    const otherOrigin = 'https://second.example.test';
    const { key } = await (await s.call(s.install, actor, { origin: otherOrigin })).json();
    const { conversationId } = await (await s.call('/chat/conversations', key, {}, 'member-a', otherOrigin)).json();
    const fromOtherSite = await s.call('/chat/conversations/' + conversationId + '/messages', key,
      { requestId: randomUUID(), text: '同じ利用者の別設置先での質問' }, 'member-a', otherOrigin);
    if (scope === '利用者') assert.equal(fromOtherSite.status, 202);
    else await expectRateLimited(fromOtherSite);
  });
}

test('C17: 異なる利用者の同時投稿はボットの未完了20件まで受け付け、空きができたら再送できる', async () => {
  const s = await setup();
  const requests = await Promise.all(Array.from({ length: 21 }, async (_, i) => {
    const subject = 'concurrent-' + i;
    const { conversationId } = await (await s.call('/chat/conversations', s.key, {}, subject)).json();
    const path = '/chat/conversations/' + conversationId + '/messages';
    const message = { requestId: randomUUID(), text: '請求書について' };
    return () => s.call(path, s.key, message, subject);
  }));
  const replies = await Promise.all(requests.map(send => send()));
  assert.equal(replies.filter(res => res.status === 202).length, 20);
  assert.equal(replies.filter(res => res.status === 429).length, 1);
  assert.equal(s.jobs.length, 20);
  await answerJob(s.jobs[0], s.rpc, model, 'fixed');
  const rejected = replies.findIndex(res => res.status === 429);
  await expectRateLimited(replies[rejected]);
  const accepted = await requests[rejected]();
  assert.equal(accepted.status, 202);
  const { jobId } = await accepted.json();
  assert.deepEqual(await (await requests[rejected]()).json(), { jobId });
  assert.equal(s.jobs.length, 21);
  await answerJob(jobId, s.rpc, model, 'fixed');
  assert.deepEqual((await local.db.query('select status from cs_private.turns where id=$1', [jobId])).rows, [{ status: 'answered' }]);
});

test('回答テストは設置先未登録でも公開資料と固定モデルで回答し、同じ会話で追質問できる', async () => {
  const s = await setup();
  const { botId } = await (await s.call('/admin/bots', actor, { name: '設置前' })).json();
  const base = '/admin/bots/' + botId;
  const published = await (await s.call(base + '/documents/direct', actor, s.publication)).json();
  const { conversationId } = await (await s.call(base + '/test-chat/conversations', actor, {})).json();
  const chat = base + '/test-chat/conversations/' + conversationId;
  const message = { text: '請求書の支払期限はいつですか？', requestId: randomUUID() };
  const send = async (body: typeof message) => {
    const res = await s.call(chat + '/messages', actor, body);
    assert.equal(res.status, 202, JSON.stringify(await res.clone().json()));
    return (await res.json()).jobId;
  };
  const job = await send(message);
  assert.equal(await send(message), job);
  assert.deepEqual(s.jobs, [job]);
  assert.deepEqual(await (await s.call(base + '/installations', actor)).json(), []);
  await answerJob(job, s.rpc, model, 'test-model');
  const turn = (await (await s.call(chat, actor)).json()).turns[0];
  assert.equal(turn.answer, '支払期限は翌月20日です。');
  assert.deepEqual(turn.models, ['test-model']);
  const cited = turn.sources[0];
  assert.match((await (await s.call(citationPath(botId, cited), actor)).json()).text, /翌月20日/);
  assert.deepEqual(turn.sources, [{ documentId: published.documentId, sectionId: cited.sectionId, title: s.publication.title, version: 1, location: '青波便の支払方法 › 請求書払い' }]);

  const next = await send({ text: '対象の契約は？', requestId: randomUUID() });
  await answerJob(next, s.rpc, async (name, input) => {
    assert.equal(name, 'test-model');
    assert.equal(input.bot, botId);
    assert.deepEqual(input.history, [{ question: message.text, answer: turn.answer }]);
    assert.equal(input.sources.length, 1);
    return { kind: 'answer', text: '法人契約です。', cited: [input.sources[0].id] };
  }, 'test-model');
  assert.equal((await (await s.call(chat, actor)).json()).turns[1].answer, '法人契約です。');
  assert.equal((await s.call(chat + '/close', actor, {})).status, 200);
  assert.equal((await s.call(chat, actor)).status, 410);
});

test('回答テストは管理者本人とボットに限定し、利用者と設置先管理から分離する', async (t) => {
  const s = await setup();
  const base = '/admin/bots/' + s.botId + '/test-chat/conversations';
  assert.equal((await s.call(base, other, {})).status, 404);
  assert.equal((await s.call(base, s.key, {})).status, 401);
  const { conversationId } = await (await s.call(base, actor, {})).json();
  const chat = base + '/' + conversationId;
  await local.db.query('insert into cs_private.bot_members values ($1,$2)', [s.botId, other]);
  t.after(async () => {
    await local.db.query('delete from cs_private.bot_members where bot_id=$1 and user_id=$2', [s.botId, other]);
  });
  const { conversationId: otherId } = await (await s.call(base, other, {})).json();
  assert.ok(otherId && otherId !== conversationId);
  assert.equal((await s.call(chat, other)).status, 404);
  assert.equal((await s.call(chat + '/messages', other, { requestId: randomUUID(), text: '質問' })).status, 404);
  assert.equal((await s.call(chat + '/close', other, {})).status, 404);
  assert.equal((await s.call('/chat/conversations/' + conversationId, s.key, undefined, actor)).status, 404);
  assert.equal((await s.call(base + '/' + s.conversationId, actor)).status, 404);
  const otherBot = await (await s.call('/admin/bots', actor, { name: '別のボット' })).json();
  const otherBase = '/admin/bots/' + otherBot.botId + '/test-chat/conversations';
  await s.call(otherBase, actor, {});
  assert.equal((await s.call(otherBase + '/' + conversationId, actor)).status, 404);
  const testSite = await local.db.query<{ id: string }>(
    'select installation_id as id from cs_private.conversations where id=$1', [conversationId],
  );
  for (const op of ['rotate', 'revoke']) {
    assert.equal((await s.call(s.install + '/' + testSite.rows[0].id + '/' + op, actor, { expectedVersion: 1 })).status, 404);
  }
  assert.equal((await (await s.call(s.install, actor)).json()).length, 1);
  assert.deepEqual((await (await s.call(chat, actor)).json()).turns, []);
  await local.db.query('delete from cs_private.bot_members where bot_id=$1 and user_id=$2', [s.botId, actor]);
  assert.equal((await s.call(chat, actor)).status, 404);
});

test('設置先の一覧を所属で分離し、キーの交換で会話を維持、失効で当該設置先の利用を停止する', async () => {
  const s = await setup();
  const list = async () => (await s.call(s.install, actor)).json();
  const [siteA] = await list();
  assert.deepEqual(siteA, { id: siteA.id, origin: site, version: 1, revoked: false });
  assert.equal((await s.call(s.install, other)).status, 404);
  assert.equal((await s.call(s.install, s.key)).status, 401);
  assert.equal(
    (
      await local.db.query<{ allowed: boolean }>(
        "select has_column_privilege('authenticated','cs_private.installations','key_hash','select') as allowed",
      )
    ).rows[0].allowed,
    false,
  );

  const requestId = randomUUID(),
    originB = 'https://second.example.test';
  const registration = { requestId, origin: originB + '/' };
  assert.equal((await s.call(s.install, actor, { origin: originB + '/page' })).status, 400);
  assert.equal((await s.call(s.install, actor, { origin: 'http://second.example.test' })).status, 400);
  const registered = await s.call(s.install, actor, registration);
  assert.equal(registered.status, 201);
  const siteB = await registered.json();
  assert.equal(siteB.installationId, requestId);
  assert.match(siteB.key, /^[0-9a-f]{64}$/);
  assert.deepEqual(await (await s.call(s.install, actor, registration)).json(), {
    installationId: requestId,
    key: null,
  });
  assert.equal((await s.call(s.install, actor, { requestId, origin: site })).status, 409);
  assert.equal((await list()).length, 2);
  assert.equal((await s.call(s.chat, siteB.key, undefined, 'member-a', originB)).status, 404);

  const path = s.install + '/' + siteA.id;
  const version1 = { expectedVersion: 1 };
  assert.equal((await s.call(path + '/rotate', other, version1)).status, 404);
  assert.equal((await s.call(path + '/revoke', s.key, version1)).status, 401);
  const differentBot = await (await s.call('/admin/bots', actor, { name: '別のボット' })).json();
  assert.equal(
    (
      await s.call(
        '/admin/bots/' + differentBot.botId + '/installations/' + siteA.id + '/rotate',
        actor,
        version1,
      )
    ).status,
    404,
  );

  const rotated = await s.call(path + '/rotate', actor, version1);
  assert.equal(rotated.status, 200);
  const { key } = await rotated.json();
  assert.notEqual(key, s.key);
  assert.equal((await s.call(path + '/rotate', actor, version1)).status, 409);
  assert.equal((await s.call(path + '/revoke', actor, version1)).status, 409);
  assert.equal((await s.call(s.chat, s.key)).status, 401);
  assert.equal((await s.call(s.chat, key, undefined, 'member-b')).status, 404);
  assert.equal((await s.call(s.chat, key)).status, 200);
  assert.equal(
    (await s.call(s.chat + '/messages', key, { requestId: randomUUID(), text: '質問' })).status,
    202,
  );
  assert.equal((await s.call(path + '/revoke', actor, { expectedVersion: 2 })).status, 200);
  assert.equal((await s.call(path + '/revoke', actor, { expectedVersion: 2 })).status, 200);
  assert.equal((await s.call(path + '/rotate', actor, { expectedVersion: 3 })).status, 409);
  assert.equal((await s.call(s.chat, key)).status, 401);
  assert.equal(
    (await s.call(s.chat + '/messages', key, { requestId: randomUUID(), text: '新しい質問' })).status,
    401,
  );
  assert.equal((await s.call('/chat/conversations', key, {})).status, 401);
  assert.equal((await s.call('/chat/conversations', siteB.key, {}, 'member-a', originB)).status, 201);
  assert.deepEqual(
    (await list()).find((i: typeof siteA) => i.id === siteA.id),
    { ...siteA, version: 3, revoked: true },
  );
});

test('招待・所属・連携キー・設置元・利用者の境界を適用する', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots', other, { name: '無許可' })).status, 403);
  assert.equal((await s.call(s.documents, other, s.publication)).status, 404);
  assert.equal((await s.call(s.documents, s.key, s.publication)).status, 401);
  assert.equal((await s.call(s.chat, s.key, undefined, 'member-b')).status, 404);
  assert.equal(
    (await s.call(s.chat, s.key, undefined, 'member-a', 'https://elsewhere.test')).status,
    401,
  );
  const { key: secondKey } = await (await s.call(s.install, actor, { origin: site })).json();
  assert.equal((await s.call(s.chat, secondKey)).status, 404);
  assert.equal((await s.call(s.documents, actor, { ...s.publication, publish: false })).status, 400);
  assert.deepEqual(
    (
      await local.db.query(
        "select has_function_privilege('authenticated','public.cs_claim(uuid,boolean)','execute') as rpc, has_schema_privilege('anon','cs_private','usage') as tables",
      )
    ).rows,
    [{ rpc: false, tables: false }],
  );
});

test('C01: 同じ設置先の別利用者と、別設置先の同じ仮名IDからの操作を拒否する', async () => {
  const s = await setup();
  const originA2 = 'https://second.example.test';
  const { key: keyA2 } = await (await s.call(s.install, actor, { origin: originA2 })).json();
  assert.equal((await s.call('/chat/conversations', keyA2, {}, 'member-a', originA2)).status, 201);
  assert.equal((await s.call('/chat/conversations', s.key, {}, 'member-b')).status, 201);
  assert.equal((await s.call('/admin/bots/' + s.botId + '/handoff-settings', actor,
    { expectedVersion: 1, email: 'staff@example.test', days: 30 })).status, 200);

  const operations = [
    { suffix: '', status: 200, body: undefined },
    { suffix: '/messages', status: 202, body: { requestId: randomUUID(), text: '追加の質問' } },
    { suffix: '/handoffs', status: 202, body: { requestId: randomUUID(), summary: '個別相談', replyTo: 'aoi@example.test', consented: true } },
    { suffix: '/close', status: 200, body: {} },
  ];
  for (const { suffix, body, status } of operations) {
    const { conversationId } = await (await s.call('/chat/conversations', s.key, {})).json();
    const chat = '/chat/conversations/' + conversationId;
    const question = 'あおいの質問' + conversationId;
    const seed = await s.call(chat + '/messages', s.key, { requestId: randomUUID(), text: question });
    await answerJob((await seed.json()).jobId, s.rpc, model, defaultAnswerModel);
    const snapshot = () => local.db.query(
      `select c.closed_at, (select jsonb_agg(to_jsonb(t) order by position) from cs_private.turns t
         where t.conversation_id=c.id) as turns,
         (select count(*) from cs_private.handoffs where conversation_id=c.id) as receipts
       from cs_private.conversations c where c.id=$1`, [conversationId]);
    const before = (await snapshot()).rows;
    for (const [key, subject, origin] of [[s.key, 'member-b', site], [keyA2, 'member-a', originA2]]) {
      const denied = await s.call(chat + suffix, key, body, subject, origin);
      assert.equal(denied.status, 404, suffix);
      assert.deepEqual(await denied.json(), { error: 'not_found' });
      assert.deepEqual((await snapshot()).rows, before);
    }
    const accepted = await s.call(chat + suffix, s.key, body);
    assert.equal(accepted.status, status, suffix);
    if (!suffix) assert.equal((await accepted.json()).turns[0].question, question);
  }
});

test('再送は同じ質問にまとまり、根拠付きの回答が一度だけ確定する', async () => {
  const s = await setup(),
    request = randomUUID();
  const job = await s.post('請求書の支払期限はいつですか？', request);
  assert.equal(await s.post('請求書の支払期限はいつですか？', request), job);
  assert.deepEqual(s.jobs, [job]);
  assert.equal(
    (await s.call(s.chat + '/messages', s.key, { requestId: request, text: '別の質問' })).status,
    409,
  );
  const models: string[] = [];
  const generate: Generate = async (name, input, usage) => {
    models.push(name);
    return model(name, input, usage);
  };
  await answerJob(job, s.rpc, generate, 'fixed');
  await answerJob(job, s.rpc, generate, 'fixed');
  assert.deepEqual(models, ['fixed']);
  const turns = await s.adminTurns();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].answer, '支払期限は翌月20日です。');
  assert.deepEqual(turns[0].sources.map(citationLabel), [{ title: '青波便の支払方法', version: 1, location: '青波便の支払方法 › 請求書払い' }]);
});

test('キュー送信失敗・順不同の配信から元の順序で復旧する', async () => {
  const s = await setup(true),
    first = await s.post(),
    last = await s.post('請求書を選択できますか？');
  assert.deepEqual(s.jobs, []);
  assert.ok((await s.rpc<string[]>('cs_maintenance', {})).includes(first));
  await answerJob(last, s.rpc, async () => assert.fail('先行処理待ち'), 'high');
  await answerJob(first, s.rpc, model, 'high');
  await answerJob(
    last,
    s.rpc,
    async (name, input) => {
      assert.deepEqual(input.history.map(turn => turn.question), ['請求書の支払期限はいつですか？']);
      return model(name, input, () => {});
    },
    'high',
  );
  assert.deepEqual(
    (await s.turns()).map((t: { status: string }) => t.status),
    ['answered', 'answered'],
  );
});

test('回答確定前の版切り替えを検出し、再試行では現行版だけを使う', async () => {
  const s = await setup(),
    job = await s.post();
  const revision = {
    ...s.publication,
    text: '請求書の支払期限は翌月25日です。',
    documentId: s.published.documentId,
    expectedVersion: 1,
  };
  await answerJob(
    job,
    s.rpc,
    async (name, input) => {
      assert.equal((await s.call(s.documents, actor, revision)).status, 201);
      return model(name, input, () => {});
    },
    'high',
  );
  assert.equal((await s.adminTurns())[0].status, 'pending');
  assert.equal((await s.call(s.documents, actor, revision)).status, 409);
  await answerJob(
    job,
    s.rpc,
    async (_, input) => {
      assert.equal(input.sources.length, 1);
      return { kind: 'answer', text: input.sources[0].text, cited: [input.sources[0].id] };
    },
    'high',
  );
  const [turn] = await s.adminTurns();
  assert.match(turn.answer, /翌月25日/);
  assert.equal(turn.sources[0].version, 2);
});

test('C05: 実行権取得直後に停止しても、予約済みの再配信で10秒の期限内に同じ質問を1回確定する', async t => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerTimeoutSeconds: 10 })).status, 200);
  const id = randomUUID(), job = await s.post('窓口の受付時間は？', id);
  assert.equal(await s.post('窓口の受付時間は？', id), job);
  const message = { body: { jobId: job }, ack() {}, retry() { assert.fail('予約済みの再配信を使う'); } };
  const scheduled: number[] = [];
  const claims: (Claim & { leaseUntil: string })[] = [];
  const env = { SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'test', OPENAI_API_KEY: 'test',
    ANSWERS: { async sendBatch(batch: unknown[], options?: { delaySeconds: number }) {
      assert.deepEqual(batch, [{ body: { jobId: job }, contentType: 'json' }]);
      scheduled.push(Date.now() + options!.delaySeconds * 1000);
    } } };
  const deliver = () => answerWorker.queue({ queue: 'cs-chat-answers', messages: [message] }, env);
  let modelCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/responses')) {
      modelCalls++;
      return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: '{"kind":"clarify","text":"どの窓口ですか？"}' }] }] });
    }
    const name = new URL(url).pathname.split('/').pop()!;
    const value = await s.rpc(name, JSON.parse(String(init.body)));
    if (name === 'cs_claim_answer' && value) {
      claims.push(value as typeof claims[number]);
      if (claims.length === 1) {
        assert.ok(scheduled.length, 'DBで取得した時点ですでに再配信が予約されている');
        throw new Error('worker stopped after claim committed');
      }
      await s.rpc('cs_fail_answer', { job, token: claims[0].token, reason: 'answer_timeout' });
      await s.rpc('cs_retry', { job, token: claims[0].token });
    }
    return Response.json(value ?? null);
  });
  await deliver();
  assert.equal(claims.length, 1);
  assert.ok(Date.parse(claims[0].leaseUntil) < Date.parse(claims[0].answerDeadline!));
  assert.equal(await s.rpc('cs_claim_answer', { job }), null);
  // Use the actual delayed messages and DB clock. Do not shorten lease_until in the fixture.
  for (let n = 0; n < 3 && !modelCalls; n++) {
    const due = scheduled.shift();
    assert.ok(due);
    await new Promise(resolve => setTimeout(resolve, Math.max(0, due - Date.now())));
    await deliver();
  }
  assert.equal(claims.length, 2);
  assert.notEqual(claims[0].token, claims[1].token);
  assert.equal(claims[0].answerDeadline, claims[1].answerDeadline);
  assert.equal(await s.rpc('cs_renew_answer', { job, token: claims[0].token }), null);
  assert.equal(await s.rpc('cs_complete', { job, token: claims[0].token, body: '古い回答', cited: [], route: {} }), false);
  await deliver();
  assert.equal(modelCalls, 1);
  assert.equal(await s.rpc('cs_answer_wakeup', { job }), null);
  assert.deepEqual((await local.db.query('select id,status,attempts,answer from cs_private.turns where id=$1', [job])).rows,
    [{ id: job, status: 'answered', attempts: 2, answer: 'どの窓口ですか？' }]);
});

test('モデル応答待ちの間は同じ実行権を更新し、初回の期限を過ぎても二重に開始しない', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerTimeoutSeconds: 10 })).status, 200);
  const job = await s.post();
  let calls = 0;
  await answerJob(job, s.rpc, async () => {
    calls++;
    const { rows: [first] } = await local.db.query<{ until: Date }>('select lease_until as until from cs_private.turns where id=$1', [job]);
    await new Promise(resolve => setTimeout(resolve, first.until.getTime() - Date.now() + 100));
    const wake = await s.rpc<{ ready: boolean }>('cs_answer_wakeup', { job });
    assert.equal(wake.ready, false);
    assert.equal(await s.rpc('cs_claim_answer', { job }), null);
    return { kind: 'clarify', text: 'どの請求書ですか？' };
  }, 'fixture');
  assert.equal(calls, 1);
  assert.deepEqual((await local.db.query('select status,attempts,answer from cs_private.turns where id=$1', [job])).rows,
    [{ status: 'answered', attempts: 1, answer: 'どの請求書ですか？' }]);
});

test('古い実行権の完了・実行失敗通知は確定済み回答を変更しない', async () => {
  const s = await setup(),
    job = await s.post();
  const stale = await s.rpc<Claim>('cs_claim', { job });
  await local.db.query("update cs_private.turns set lease_until=now()-interval '1 second' where id=$1", [
    job,
  ]);
  await answerJob(job, s.rpc, model, 'high');
  assert.equal(
    await s.rpc('cs_complete', { job, token: stale.token, body: '古い結果', cited: [], route: {} }),
    false,
  );
  await s.rpc('cs_dead_letter', { job });
  await s.rpc('cs_fail_answer', { job, token: stale.token, reason: 'openai_http_400' });
  assert.equal((await s.turns())[0].answer, '支払期限は翌月20日です。');
});

test('OpenAIの不正リクエストは1回で失敗を確定する', async (t) => {
  const s = await setup();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return Response.json({ error: { type: 'test_error' } }, { status: 400 });
  });
  const rejected = await s.post();
  const logged = t.mock.method(console, 'error', () => {});
  await answerJob(rejected, s.rpc, openai('test'), defaultAnswerModel);
  await answerJob(rejected, s.rpc, openai('test'), defaultAnswerModel);
  assert.equal(calls, 1);
  assert.equal((await s.turns())[0].status, 'failed');
  assert.deepEqual(logged.mock.calls[0].arguments.slice(1), [rejected, 'openai_http_400']);
  assert.deepEqual(
    (
      await local.db.query('select failure_reason, attempts from cs_private.turns where id=$1', [
        rejected,
      ])
    ).rows,
    [{ failure_reason: 'openai_http_400', attempts: 1 }],
  );
});

test('A12: キャッシュの実測0・正の値・未取得を区別し、不完全な回答でも利用量を残す', async t => {
  const s = await setup();
  const select = answerEngines({ ANTHROPIC_API_KEY: 'test' }, s.storage);
  await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, { expectedVersion: 1, answerModel: 'claude-opus-5-5' });
  const responses = [
    { stop_reason: 'end_turn', usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 80 } },
    { stop_reason: 'end_turn', usage: { input_tokens: 13, output_tokens: 3, cache_read_input_tokens: 80, cache_creation_input_tokens: 0 } },
    { stop_reason: 'max_tokens', usage: { input_tokens: 17, output_tokens: 4 } },
  ];
  const requests = t.mock.method(globalThis, 'fetch', async () => Response.json({ ...responses.shift(),
    content: [{ type: 'text', text: '{"kind":"clarify","text":"どの窓口ですか？"}' }] }));
  const jobs = [];
  for (const question of ['いつですか？', '翌月ですか？', '窓口ごとの違いは？']) {
    const job = await s.post(question);
    jobs.push(job);
    await runAnswerJob(job, s.rpc, select);
    await runAnswerJob(job, s.rpc, select);
  }
  assert.equal(requests.mock.callCount(), 3);
  const { rows } = await local.db.query(`select outcome, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, input_partial
    from cs_private.answer_model_calls where job_id=any($1::uuid[]) and attempt=1 and ordinal=1 and purpose='answer'
    and provider='anthropic' and model='claude-opus-5-5' order by started_at`, [jobs]);
  assert.deepEqual(rows, [
    { outcome:'succeeded', input_tokens:92, output_tokens:3, cache_read_tokens:0, cache_write_tokens:80, input_partial:false },
    { outcome:'succeeded', input_tokens:93, output_tokens:3, cache_read_tokens:80, cache_write_tokens:0, input_partial:false },
    { outcome:'failed', input_tokens:17, output_tokens:4, cache_read_tokens:null, cache_write_tokens:null, input_partial:true },
  ]);
  assert.equal((await s.turns()).at(-1).status, 'failed');
});

test('A12: 同じ記録の再送は1件にまとまり、503・応答断・復旧は別の試行として集計される', async t => {
  const s = await setup(), job = await s.post();
  const select = answerEngines({ OPENAI_API_KEY: 'test' }, s.storage);
  const writes = new Map<string, number>();
  const rpc: Rpc = async <T>(name: string, args: Record<string, unknown>) => {
    const result = await s.rpc<T>(name, args);
    if (name === 'cs_start_model_call' || name === 'cs_finish_model_call') {
      const key = name + '/' + args.call_id;
      const count = (writes.get(key) ?? 0) + 1;
      writes.set(key, count);
      if (count === 1) throw new Error('ack_lost_after_commit');
    }
    return result;
  };
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json({ status:'completed',
    usage:{ input_tokens:10, output_tokens:3, input_tokens_details:{ cached_tokens:0 } },
    output:[{ type:'message', role:'assistant', content:[{ type:'output_text', text:'{"kind":"clarify","text":"どの窓口ですか？"}' }] }] }));
  send.mock.mockImplementationOnce(async () => Response.json({
    usage:{ input_tokens:7, output_tokens:0, input_tokens_details:{ cache_write_tokens:0 } },
  }, { status:503 }));
  await assert.rejects(runAnswerJob(job, rpc, select), /openai_http_503/);
  send.mock.mockImplementationOnce(async () => { throw new TypeError('response_lost'); });
  await assert.rejects(runAnswerJob(job, rpc, select), /response_lost/);
  await runAnswerJob(job, rpc, select);
  await runAnswerJob(job, rpc, select);
  assert.equal(send.mock.callCount(), 3);
  assert.deepEqual([...writes.values()], Array(6).fill(2));
  const { rows } = await local.db.query(`select attempt, ordinal, http_status, outcome, input_tokens, output_tokens
    from cs_private.answer_model_calls where job_id=$1 order by attempt`, [job]);
  assert.deepEqual(rows, [
    { attempt:1, ordinal:1, http_status:503, outcome:'failed', input_tokens:7, output_tokens:0 },
    { attempt:2, ordinal:1, http_status:null, outcome:'unknown', input_tokens:null, output_tokens:null },
    { attempt:3, ordinal:1, http_status:200, outcome:'succeeded', input_tokens:10, output_tokens:3 },
  ]);
  const totals = await local.db.query(`select calls, known_input_tokens, complete_input_calls, known_output_tokens,
    known_cache_read_tokens, reported_cache_read_calls, known_cache_write_tokens, reported_cache_write_calls
    from cs_private.answer_model_usage where job_id=$1`, [job]);
  assert.deepEqual(totals.rows, [{ calls:3, known_input_tokens:'17', complete_input_calls:2, known_output_tokens:'3',
    known_cache_read_tokens:'0', reported_cache_read_calls:1, known_cache_write_tokens:'0', reported_cache_write_calls:1 }]);
});

test('利用記録の結果がDBに届かなくても回答は確定し、再配信でモデルを呼ばない', async t => {
  const s = await setup(), job = await s.post();
  const rpc: Rpc = async (name, args) => {
    if (name === 'cs_finish_model_call') throw new Error('database_unavailable');
    return s.rpc(name, args);
  };
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json({ status:'completed', output:[
    { type:'message', role:'assistant', content:[{ type:'output_text', text:'{"kind":"clarify","text":"どの窓口ですか？"}' }] },
  ] }));
  const select = answerEngines({ OPENAI_API_KEY: 'test' }, s.storage);
  await runAnswerJob(job, rpc, select);
  await runAnswerJob(job, rpc, select);
  assert.equal(send.mock.callCount(), 1);
  assert.equal((await s.turns())[0].answer, 'どの窓口ですか？');
  assert.deepEqual((await local.db.query('select outcome, finished_at, input_tokens from cs_private.answer_model_calls where job_id=$1', [job])).rows,
    [{ outcome:'unknown', finished_at:null, input_tokens:null }]);
  await local.db.query('delete from cs_private.turns where id=$1', [job]);
  assert.deepEqual((await local.db.query('select id from cs_private.answer_model_calls where job_id=$1', [job])).rows, []);
});

test('実行権のない開始と別ジョブの終了記録を拒み、開始を保存できないときは事業者へ送らない', async t => {
  const s = await setup(), job = await s.post();
  const claim = await s.rpc<Claim>('cs_claim_answer', { job });
  const args = { job, token:claim.token, call_id:randomUUID(), seq:1, call_purpose:'answer', call_provider:'openai', call_model:defaultAnswerModel };
  assert.equal(await s.rpc('cs_start_model_call', { ...args, token:randomUUID() }), false);
  assert.equal(await s.rpc('cs_start_model_call', args), true);
  await s.rpc('cs_retry', { job, token:claim.token });
  assert.equal(await s.rpc('cs_start_model_call', { ...args, seq:2, call_id:randomUUID() }), false);
  const finish = { job, call_id:args.call_id, result:'succeeded', http_code:200, metrics:{input:1} };
  await s.rpc('cs_finish_model_call', { ...finish, job:randomUUID() });
  const state = () => local.db.query('select outcome, input_tokens from cs_private.answer_model_calls where id=$1', [args.call_id]);
  assert.deepEqual((await state()).rows, [{ outcome:'unknown', input_tokens:null }]);
  await s.rpc('cs_finish_model_call', finish); // A late report still belongs to that call.
  await s.rpc('cs_finish_model_call', { ...finish, metrics:{input:2} });
  assert.deepEqual((await state()).rows, [{ outcome:'succeeded', input_tokens:1 }]);
  const permissions = await local.db.query(`select
    has_function_privilege('authenticated','public.cs_start_model_call(uuid,uuid,uuid,integer,text,text,text)','execute') as start,
    has_function_privilege('anon','public.cs_finish_model_call(uuid,uuid,text,integer,jsonb)','execute') as finish,
    has_table_privilege('authenticated','cs_private.answer_model_calls','select') as details,
    has_table_privilege('authenticated','cs_private.answer_model_usage','select') as totals`);
  assert.deepEqual(permissions.rows, [{ start:false, finish:false, details:false, totals:false }]);
  const rpc: Rpc = (name, args) => {
    if (name === 'cs_start_model_call') throw new Error('database_unavailable');
    return s.rpc(name, args);
  };
  const send = t.mock.method(globalThis, 'fetch', () => assert.fail('開始記録のない呼び出し'));
  const select = answerEngines({ OPENAI_API_KEY: 'test' }, s.storage);
  await runAnswerJob(job, rpc, select);
  await runAnswerJob(job, rpc, select);
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual((await local.db.query('select status, failure_reason from cs_private.turns where id=$1', [job])).rows,
    [{ status:'failed', failure_reason:'model_call_not_recorded' }]);
});

test('A18: OpenAIの不完全な応答は理由を記録し、再配信でも途中の文章を採用しない', async t => {
  const s = await setup();
  const select = answerEngines({ OPENAI_API_KEY: 'test' }, s.storage);
  const draft = { type: 'message', role: 'assistant', content: [{ type: 'output_text',
    text: JSON.stringify({ kind: 'answer', text: '途中の回答です。', cited: ['S1'] }) }] };
  const tool = { type: 'code_interpreter_call', status: 'completed' };
  const cases = [
    { status: 'incomplete', output: [draft], reason: 'openai_incomplete' },
    { status: 'completed', output: [{ ...draft, status: 'incomplete' }], reason: 'openai_incomplete' },
    { status: 'completed', output: [{ ...draft, phase: 'commentary' }], reason: 'openai_missing_answer' },
    { status: 'completed', output: [draft, tool], reason: 'openai_missing_answer' },
    { status: 'completed', output: [draft, { ...draft, content: [] }], reason: 'openai_missing_answer' },
    { status: 'completed', output: [], reason: 'openai_missing_answer' },
    { status: 'completed', output: undefined, reason: 'openai_missing_answer' },
    { status: 'completed', output: [{ ...draft, content: [{ type: 'output_text', text: '{"kind":' }] }], reason: 'invalid_answer_json' },
  ];
  const send = t.mock.method(globalThis, 'fetch');
  for (const { status, output, reason } of cases) {
    const job = await s.post();
    const calls = send.mock.callCount();
    send.mock.mockImplementation(async () => Response.json({ status, output }));
    await runAnswerJob(job, s.rpc, select);
    await runAnswerJob(job, s.rpc, select);
    assert.equal(send.mock.callCount() - calls, 1);
    const { rows } = await local.db.query('select status, attempts, failure_reason, answer from cs_private.turns where id=$1', [job]);
    assert.deepEqual(rows, [{ status: 'failed', attempts: 1, failure_reason: reason, answer: null }]);
    assert.equal((await s.turns()).at(-1).answer, null);
  }
});

test('A18: OpenAIの一時障害は同じ質問で再試行し、復旧後の回答を1回だけ確定する', async t => {
  const s = await setup();
  const select = answerEngines({ OPENAI_API_KEY: 'test' }, s.storage);
  const answer = '支払期限は翌月20日です。';
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'completed', output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify({ kind: 'answer', text: answer, cited: ['S1'] }) }] },
  ] }));
  for (const temporary of [
    async () => Response.json({}, { status: 503 }),
    async () => Response.json({}, { status: 429 }),
    async () => { throw new TypeError('connection reset'); },
    async () => Response.json({ status: 'failed', error: { code: 'server_error' } }),
    async () => Response.json({ status: 'failed', error: { code: 'rate_limit_exceeded' } }),
  ]) {
    const job = await s.post();
    const calls = send.mock.callCount();
    send.mock.mockImplementationOnce(temporary);
    await assert.rejects(runAnswerJob(job, s.rpc, select));
    assert.equal((await s.turns()).at(-1).status, 'pending');
    await runAnswerJob(job, s.rpc, select);
    await runAnswerJob(job, s.rpc, select);
    assert.equal(send.mock.callCount() - calls, 2);
    const { rows } = await local.db.query('select status, attempts, answer from cs_private.turns where id=$1', [job]);
    assert.deepEqual(rows, [{ status: 'answered', attempts: 2, answer }]);
  }
});

test('未提示の出典は確定せず、重複配信でも同じ回答を再生成しない', async () => {
  const s = await setup(), job = await s.post();
  let calls = 0;
  const invalid: Generate = async () => {
    calls++;
    return { kind: 'answer', text: '根拠不明', cited: [randomUUID()] };
  };
  await answerJob(job, s.rpc, invalid, 'high');
  await answerJob(job, s.rpc, invalid, 'high');
  assert.equal(calls, 1);
  const [turn] = await s.turns();
  assert.equal(turn.status, 'failed');
  assert.equal(turn.answer, null);
});

test('直接回答では対象を絞れるときに一問だけ聞き、直前の質問を繰り返さない', async () => {
  const s = await setup(),
    job = await s.post('ランプが点滅しています。');
  const question = '本体ラベルの型番を教えてください。';
  await answerJob(
    job,
    s.rpc,
    async (name, input) => {
      assert.equal(name, 'high');
      assert.equal(input.sources.length, 1);
      return { kind: 'clarify', text: question };
    },
    'high',
  );
  const [turn] = await s.turns();
  assert.deepEqual(turn.sources, []);
  assert.deepEqual((await s.adminTurns()).at(-1).sources, []);
  assert.equal(turn.answer, question);
  await answerJob(await s.post('型番はXYZです。'), s.rpc, async (_, input) => {
    assert.equal(input.history.at(-1)?.answer, question);
    return { kind: 'clarify', text: question };
  }, 'high');
  assert.match((await s.turns()).at(-1).answer, /該当する情報は見つかりませんでした。$/);
  await answerJob(await s.post('資料にこの型番の説明はありますか？'), s.rpc, async () => ({kind:'insufficient'}), 'high');
  assert.match((await s.turns()).at(-1).answer, /この質問に答えるための情報は見つかりませんでした。$/);
});

test('本人の選択を検索で決めず、独立した回答の出典を残して一つ尋ねる', async () => {
  const s = await setup();
  const ask = '受取場所と受取日時のどちらを変更しますか？';
  const fact = '支払期限は翌月20日です。';
  const calls: string[] = [];
  await answerJob(await s.post('支払期限は？ 受取を変更したいです。'), s.rpc, async (_, input) => {
    calls.push(input.checkItems ? 'check' : 'plan');
    return { kind: 'research', items: [
      { label: '支払期限', terms: [] },
      { label: '変更したい対象', terms: ['受取'], askUser: ask },
    ], findings: [
      { item: 1, text: fact, evidence: [{ source: 'S1', quote: '支払期限は翌月20日' }] },
      { item: 2, text: '受取日時を変更します。', evidence: [{ source: 'S1', quote: '月末締め' }] },
    ] };
  }, 'fixed', undefined, async () => { calls.push('search'); return []; });
  const turn = (await s.adminTurns()).at(-1);
  assert.equal(turn.answer, fact + '\n' + ask);
  assert.equal(turn.sources.length, 1);
  assert.deepEqual(calls, ['plan']);
});

test('手順の一部に検索語が付いても、登録資料でそろう場合は外部検索しない', async () => {
  const s = await setup();
  const first = { item: 1, text: '法人契約では請求書払いを選べます。',
    evidence: [{ source: 'S1', quote: '法人契約では請求書払いを選べます。' }] };
  const second = { item: 2, text: '支払期限は翌月20日です。',
    evidence: [{ source: 'S1', quote: '支払期限は翌月20日です。' }] };
  for (const found of [false, true]) {
    const checks: number[][] = [];
    let searches = 0;
    await answerJob(await s.post('法人の請求書払いの選び方と支払期限を教えてください。'), s.rpc, async (_, input) => {
      if (!input.checkItems) return { kind: 'research', goal: '操作手順', terms: ['請求書払い'],
        items: [{ label: '支払方法の選択', terms: [] }, { label: '支払期限', terms: ['支払期限'] }],
        findings: found ? [first] : [] };
      checks.push(input.checkItems.map(item => item.item));
      return { kind: 'findings', findings: found ? [second] : [first, second] };
    }, 'fixed', undefined, async () => { searches++; return []; });
    assert.deepEqual(checks, [found ? [2] : [1, 2]]);
    assert.equal(searches, 0);
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.answer, first.text + '\n' + second.text);
    assert.equal(turn.sources.length, 1);
  }
});

test('資料にない手順は元の検索語で調べ、公式情報の指定時は先に外部を確認する', async () => {
  const s = await setup();
  const url = 'https://help.example.test/settings';
  const text = '通知設定で受信方法を選択します。';
  for (const explicit of [false, true]) {
    const calls: string[] = [];
    const question = '法人の支払方法と、通知設定の手順を' + (explicit ? '公式サイトで調べて' : '教えて') + 'ください。';
    await answerJob(await s.post(question), s.rpc, async (_, input) => {
      if (!input.checkItems) return { kind: 'research', goal: '操作手順', items: [
        { label: '法人の支払方法', terms: [] }, { label: '通知設定', terms: ['通知設定'] },
      ], findings: [{ item: 1, text: '法人契約では請求書払いを選べます。',
        evidence: [{ source: 'S1', quote: '法人契約では請求書払いを選べます。' }] }] };
      calls.push(input.pages?.length ? 'web' : 'local');
      return { kind: 'findings', findings: input.pages?.length ?
        [{ item: 2, text, evidence: [{ source: 'W1', quote: text }] }] : [] };
    }, 'fixed', undefined, async (_job, _token, _words, _start, _deadline, _goal, targets) => {
      calls.push('search');
      assert.deepEqual(targets, [['通知設定']]);
      return [{ url, foundUrl: url, title: '設定', evidenceKind: 'page_body', text, retrievedAt: new Date().toISOString() }];
    });
    assert.deepEqual(calls, explicit ? ['search', 'web'] : ['local', 'search', 'web']);
    assert.equal((await s.adminTurns()).at(-1).sources.length, 2);
  }
});

test('本人の選択を待つ間も、独立した未確認項目だけを検索する', async () => {
  const s = await setup();
  const ask = '変更したいのは受取場所ですか、日時ですか？';
  const fact = '窓口は午後5時までです。';
  const targets: unknown[] = [];
  await answerJob(await s.post('受取の変更と窓口の営業時間について教えてください。'), s.rpc, async (_, input) => {
    if (!input.checkItems) return { kind: 'research', items: [
      { label: '受取の変更', terms: ['受取'], askUser: ask },
      { label: '営業時間', terms: ['営業時間'] },
    ] };
    assert.deepEqual(input.checkItems.map(item => item.item), [2]);
    return { kind: 'findings', findings: [{ item: 2, text: fact, evidence: [{ source: 'W1', quote: fact }] }] };
  }, 'fixed', undefined, async (_job, _lease, _terms, _usage, _deadline, _goal, terms) => {
    targets.push(terms);
    const url = 'https://service.example.test/hours';
    return [{ evidenceKind: 'page_body', url, foundUrl: url, text: fact, title: '営業時間', retrievedAt: new Date().toISOString() }];
  });
  assert.deepEqual(targets, [[['営業時間']]]);
  assert.equal((await s.turns()).at(-1).answer, fact + '\n' + ask);
});

test('調査で根拠を得られなくても、利用者が補える場合だけ具体的な確認質問を返す', async () => {
  const s = await setup();
  const clarify = {kind:'clarify',text:'本体ラベルの型番を教えてください。'};
  const settings = '/admin/bots/' + s.botId + '/handoff-settings';
  await s.call(settings, actor, { expectedVersion: 1, email: 'staff@example.test', days: 7 });
  const read = async () => (await s.call(s.chat,s.key)).json();
  let searches = 0;
  await answerJob(await s.post('青い点滅は何ですか？'), s.rpc, async () => ({
    kind:'research', items:[{label:'青い点滅の意味',terms:['点滅'],ifUnresolved:clarify}],
  }), 'fixed', undefined, async () => { searches++; return []; });
  assert.ok(searches > 0);
  const first = await read();
  assert.equal(first.turns.at(-1).answer, clarify.text);
  assert.equal(first.handoffSuggested, false);
  await answerJob(await s.post('型番はXYZです。点滅の意味は？'), s.rpc, async (_, input) => {
    assert.equal(input.history.at(-1)?.answer, clarify.text);
    return {kind:'research',items:[{label:'点滅の意味',terms:['点滅']}]};
  }, 'fixed', undefined, async () => { throw Error('search unavailable'); });
  const second = await read();
  assert.match(second.turns.at(-1).answer,/Web検索を完了できませんでした/);
  assert.doesNotMatch(second.turns.at(-1).answer,/教えて|相談|型番|[?？]/);
  assert.equal(second.handoffSuggested,true);
  await s.call(settings, actor, { expectedVersion: 2, email: '', days: 7 });
  const disabled = await read();
  assert.equal(disabled.handoffSuggested,false);
  assert.equal(disabled.turns.at(-1).answer,second.turns.at(-1).answer);
  assert.deepEqual(s.mailJobs,[]);
});

test('一部だけが要確認でも、確認できた項目とリンクを先に示し、残りに一つの案内を付ける', async () => {
  const fact = '通常窓口は9時に開きます。';
  const url = 'https://service.example.test/hours';
  for (const decision of [{kind:'clarify',text:'どの支店で受け取りますか？'}, {kind:'handoff',text:'注文ごとの確認が必要です。'}]) {
    const s = await setup();
    await s.call('/admin/bots/' + s.botId + '/handoff-settings', actor,
      {expectedVersion:1,email:'staff@example.test',days:7});
    const job = await s.post('受取予定と通常窓口の開館時刻を知りたいです。');
    await answerJob(job,s.rpc,async (_,input) => input.checkItems
      ? { ...decision, findings:[{item:2,text:fact,evidence:[{source:'W1',quote:fact}]}] }
      : { kind:'research',items:[{label:'受取予定',terms:['受取予定']},{label:'開館時刻',terms:['開館時刻']}] },
    'fixed', undefined, async () => [{evidenceKind:'page_body',url,foundUrl:url,text:fact,title:'窓口案内',retrievedAt:new Date().toISOString()}]);
    const chat = await (await s.call(s.chat,s.key)).json(), turn = chat.turns.at(-1);
    assert.equal(turn.answer,[fact,'「受取予定」については、参照した情報で裏付けを確認できませんでした。',decision.text].join('\n'));
    assert.equal(turn.sources[0].url,url);
    assert.deepEqual(turn.sources[0].offsets,[fact.length]);
    assert.equal(chat.handoffSuggested,decision.kind === 'handoff');
    assert.deepEqual(s.mailJobs,[]);
  }
});

test('一つの項目で型番が必要になっても、独立した項目のWeb調査は完了する', async () => {
  const question = 'ランプの意味と窓口の受付時間を教えてください。';
  const ask = 'ランプがある機器の型番を教えてください。';
  const fact = '窓口の受付は17時までです。', url = 'https://service.example.test/hours';
  for (const firstCheck of ['登録資料', '一般検索']) {
    const s = await setup();
    const searches: (string[][] | undefined)[] = [];
    const terms = firstCheck === '登録資料' ? [] : ['ランプ'];
    await answerJob(await s.post(question),s.rpc,async (_,input) => {
      if (!input.checkItems) return {kind:'research',items:[{label:'ランプの意味',terms},{label:'受付時間',terms:['受付時間']}]};
      const checking = input.checkItems.map(i => i.item);
      if (checking.includes(1)) {
        assert.deepEqual(checking,firstCheck === '登録資料' ? [1] : [1,2]);
        return {kind:'clarify',item:1,text:ask};
      }
      assert.deepEqual(checking,[2]);
      const index = input.pages!.findIndex(p => p.text === fact);
      return {kind:'findings',findings:[{item:2,text:fact,evidence:[{source:'W' + (index + 1),quote:fact}]}]};
    },'fixed',undefined,async (_job,_lease,_terms,_usage,_deadline,_goal,targets) => {
      searches.push(targets);
      const text = targets?.length === 1 ? fact : 'ランプ表示は型番によって異なります。';
      return [{evidenceKind:'page_body',url,foundUrl:url,text,title:'窓口案内',retrievedAt:new Date().toISOString()}];
    });
    const turn = (await s.turns()).at(-1);
    assert.deepEqual(searches,firstCheck === '登録資料' ? [[['受付時間']]] : [[['ランプ'],['受付時間']],[['受付時間']]]);
    assert.equal(turn.answer,[fact,'「ランプの意味」については、参照した情報で裏付けを確認できませんでした。',ask].join('\n'));
    assert.deepEqual(turn.sources[0].offsets,[fact.length]);
  }
});

test('終了は再送でき、終了後の遅延回答・閲覧を拒み、通常会話を削除する', async () => {
  const s = await setup(),
    job = await s.post();
  const claim = await s.rpc<Claim>('cs_claim', { job });
  for (let i = 0; i < 2; i++) assert.equal((await s.call(s.chat + '/close', s.key, {})).status, 200);
  assert.equal((await s.call(s.chat, s.key)).status, 410);
  assert.equal(
    await s.rpc('cs_complete', { job, token: claim.token, body: '遅延', cited: [], route: {} }),
    false,
  );
  await local.db.query(
    "update cs_private.conversations set closed_at=now()-interval '2 minutes' where id=$1",
    [s.conversationId],
  );
  await s.rpc('cs_maintenance', {});
  assert.equal((await s.call(s.chat, s.key)).status, 404);
  assert.equal(await s.rpc('cs_claim', { job }), null);
});

test('会話設定は所属管理者だけが変更でき、競合した保存と不正な値を拒否する', async () => {
  const s = await setup();
  const path = '/admin/bots/' + s.botId + '/chat-settings';
  const initial = { version: 1, idleMinutes: 30, retentionMinutes: 1, answerModel: 'default', answerTimeoutSeconds: 120, retryModel: 'none', solRetryEnabled: false,
    displayLanguage: 'ja', answerLanguage: 'ja', mailLanguage: 'ja' };
  assert.deepEqual(await (await s.call(path, actor)).json(), initial);
  const change = { expectedVersion: 1, idleMinutes: 10, retentionMinutes: 5 };
  for (const token of [s.key, other]) {
    assert.equal((await s.call(path, token)).status, token === other ? 404 : 401);
    assert.equal((await s.call(path, token, change)).status, token === other ? 404 : 401);
  }
  for (const data of [{}, { idleMinutes: 0 }, { idleMinutes: null }, { idleMinutes: 1.5 },
    { idleMinutes: 2147483648 }, { retentionMinutes: -1 }, { retentionMinutes: '4' }, { answerModel: 'unlisted' }, { answerModel: null }, { answerTimeoutSeconds: 9 }, { answerTimeoutSeconds: 301 },
    { answerTimeoutSeconds: 12.5 }, { answerTimeoutSeconds: null }, { answerTimeoutSeconds: '60' },
    { solRetryEnabled: 'false' }, { solRetryEnabled: null }, { retryModel: 'default' }, { retryModel: 'unknown' },
    { retryModel: null }, { retryModel: true }, { retryModel: 'claude-opus-5-5', solRetryEnabled: true }]) {
    assert.equal((await s.call(path, actor, { expectedVersion: 1, ...data })).status, 400);
  }
  const results = await Promise.all([s.call(path, actor, change), s.call(path, actor, change)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(await (await s.call(path, actor)).json(), { ...initial, version: 2, idleMinutes: 10, retentionMinutes: 5 });
  const { botId } = await (await s.call('/admin/bots', actor, { name: '別のボット' })).json();
  assert.deepEqual(await (await s.call('/admin/bots/' + botId + '/chat-settings', actor)).json(), initial);
});

test('E01–E02: チャット表示と回答の言語を個別に保存し、質問の受付時に回答言語を確定する', async () => {
  const s = await setup();
  const settings = '/admin/bots/' + s.botId + '/chat-settings';
  const conversations = '/chat/conversations';
  const earlier = await s.post();
  assert.deepEqual(await (await s.call(conversations, s.key)).json(), { displayLanguage: 'ja' });
  assert.equal((await s.call(conversations, s.key, undefined, 'member-a', 'https://other.example.test')).status, 401);
  const change = { expectedVersion: 1, displayLanguage: 'en', answerLanguage: 'auto' };
  assert.equal((await s.call(settings, other, change)).status, 404);
  assert.equal((await s.call(settings, actor, { ...change, answerLanguage: 'fr' })).status, 400);
  assert.equal((await s.call(settings, actor, { ...change, mailLanguage: 'auto' })).status, 400);
  assert.equal((await s.call(settings, actor, change)).status, 200);
  assert.equal((await s.call(settings, actor, change)).status, 409);
  assert.deepEqual(await (await s.call(conversations, s.key)).json(), { displayLanguage: 'en' });
  const activeChats = await local.db.query('select c.id from cs_private.conversations c join cs_private.installations i on i.id=c.installation_id where i.bot_id=$1', [s.botId]);
  assert.deepEqual(activeChats.rows, [{ id: s.conversationId }]);

  const english = await s.post('When is my invoice due?');
  const japanese = await s.post('請求書の支払期限を教えてください。');
  assert.equal((await s.call(settings, actor, { expectedVersion: 2, answerLanguage: 'en' })).status, 200);
  const englishAnswer = 'Invoices are due on the 20th of the following month.';
  const englishModel: Generate = async (_name, input) => {
    assert.equal(input.answerLanguage, 'en');
    assert.match(answerInstructions(input), /answer text, clarification questions, and follow-up reasons in English/);
    assert.ok(input.sources.some(source => source.text.includes('翌月20日')));
    return { kind: 'answer', text: englishAnswer, cited: [input.sources[0].id] };
  };
  const japaneseModel: Generate = async (name, input, start) => {
    assert.equal(input.answerLanguage, 'ja');
    return model(name, input, start);
  };
  await answerJob(earlier, s.rpc, japaneseModel, 'fixed');
  await answerJob(english, s.rpc, englishModel, 'fixed');
  await answerJob(japanese, s.rpc, japaneseModel, 'fixed');
  assert.equal((await s.turns())[1].answer, englishAnswer);

  const preview = '/admin/bots/' + s.botId + '/test-chat/conversations';
  const { conversationId } = await (await s.call(preview, actor, {})).json();
  const chat = preview + '/' + conversationId;
  const posted = await s.call(chat + '/messages', actor, { requestId: randomUUID(), text: '請求書の支払期限はいつですか？' });
  assert.equal(posted.status, 202);
  await answerJob((await posted.json()).jobId, s.rpc, englishModel, 'fixed');
  assert.equal((await (await s.call(chat, actor)).json()).turns[0].answer, englishAnswer);
  const timedOut = await s.post('What happens after the deadline?');
  await local.db.query("update cs_private.turns set answer_deadline=clock_timestamp()-interval '1 second' where id=$1", [timedOut]);
  assert.match((await s.turns()).at(-1).answer, /timed out/i);
});

test('E03: 英語の通知は受付時の設定を使い、利用者の原文を保持する', async () => {
  const s = await setup();
  const settings = '/admin/bots/' + s.botId + '/chat-settings';
  assert.equal((await s.call(settings, actor, { expectedVersion: 1, mailLanguage: 'en' })).status, 200);
  assert.equal((await s.call('/admin/bots/' + s.botId + '/handoff-settings', actor,
    { expectedVersion: 1, email: 'agent@example.test', days: 7 })).status, 200);
  const question = '請求金額を確認してください。';
  const summary = 'Could you check this invoice?';
  const attemptedSteps = 'I checked the billing page.';
  await s.post(question);
  const accepted = await s.call(s.chat + '/handoffs', s.key, {
    requestId: randomUUID(), replyTo: 'member@example.test', summary, attemptedSteps, consented: true,
  });
  assert.equal(accepted.status, 202);
  assert.equal((await s.call(settings, actor, { expectedVersion: 2, mailLanguage: 'ja' })).status, 200);
  const { handoffId } = await accepted.json();
  let email: { subject: string; text: string } | undefined;
  await deliverMail(handoffId, s.rpc, mailConfig, async (_id, payload) => {
    email = JSON.parse(payload);
    return { state: 'sent', id: 'test-english' };
  });
  assert.equal(email?.subject, 'New support request');
  assert.ok(email.text.includes('Question\n' + question));
  assert.ok(email.text.includes('Request\n' + summary));
  assert.ok(email.text.includes('Steps tried\n' + attemptedSteps));
  assert.ok(email.text.includes('&handoff=' + handoffId));
});

test('選択候補から外れたモデルは新規指定を拒否し、保存済みの設定と受付済みの再試行を維持する', async t => {
  const previous = await localDatabase('202612080017_output_token_limit_retry.sql');
  t.after(() => previous.db.close());
  await previous.db.query('insert into auth.users values ($1)', [actor]);
  const s = await setup(false, previous);
  const path = '/admin/bots/' + s.botId + '/chat-settings';
  const args = { actor, bot: s.botId, idle_minutes: null, retention_minutes: null };
  const luna = 'gpt-6-luna', sonnet = 'claude-sonnet-5-5';
  await s.rpc('cs_update_chat_settings', { ...args, expected_version: 1, answer_model: luna, retry_model: sonnet });
  const pending = await s.post();
  await previous.db.exec(await readFile(new URL('../supabase/migrations/202612080018_selectable_answer_models.sql', import.meta.url), 'utf8'));

  for (const model of [luna, sonnet, 'gemini-4-hydrogen']) {
    for (const [field, column] of [['answerModel', 'answer_model'], ['retryModel', 'retry_model']]) {
      const response = await s.call(path, actor, { expectedVersion: 2, [field]: model });
      assert.equal(response.status, 400);
      await assert.rejects(s.rpc('cs_update_chat_settings', { ...args, expected_version: 2, [column]: model }), new RegExp('invalid_' + column));
    }
  }
  const saved = await (await s.call(path, actor, { expectedVersion: 2, idleMinutes: 10 })).json();
  assert.equal(saved.answerModel, luna);
  assert.equal(saved.retryModel, sonnet);
  const sameSettings = await s.post();
  assert.equal((await s.call(path, actor, { expectedVersion: 3, answerModel: 'gemini-4-neon', retryModel: 'none' })).status, 200);
  const fresh = await s.post();
  const select = answerEngines({ OPENAI_API_KEY: 'test', ANTHROPIC_API_KEY: 'test' }, s.storage);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { model } = JSON.parse(String(init.body));
    calls.push(model);
    if (model === luna) return Response.json({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } });
    return Response.json({ content: [{ type: 'text', text: JSON.stringify({ kind: 'clarify', text: 'どの請求月ですか？' }) }] });
  });
  for (const job of [pending, sameSettings]) {
    await runAnswerJob(job, s.rpc, select);
    assert.deepEqual(calls.splice(0), [luna, sonnet]);
  }
  assert.deepEqual((await previous.db.query('select answer_model,retry_model from cs_private.turns where id=$1', [fresh])).rows,
    [{ answer_model: 'gemini-4-neon', retry_model: 'none' }]);
});

test('Q08で台帳の値を転記しただけの項目を検出し、原質問の差分と変更案を両方の出典で補う', async t => {
  const s = await setup(), terra = 'gpt-6.1-terra', sol = 'gpt-6.2-sol';
  const name = '再処理受付台帳.xlsx';
  const file = await uploadFixture(s, name, name, undefined, 0, undefined,
    await readFile(new URL('./fixtures/aws-support-advanced/取込用/' + name, import.meta.url)));
  assert.equal((await file.publish()).status, 200);
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    {expectedVersion:1, answerModel:terra, retryModel:sol})).status, 200);
  const select = answerEngines({OPENAI_API_KEY:'test'}, s.storage);
  const gaps = ['バッチウィンドウ込みの推奨値に何秒足りないか','ソースキューの最大受信回数をどう見直すか'];
  const question = '東京本番の台帳とAWSの仕様を照合してください。必須条件を満たすか、' + gaps.join('、') + 'を教えてください。';
  const minimum = '関数タイムアウトは可視性タイムアウト以下。', rule = '可視性は関数制限の6倍とバッチ窓の合計、最大受信回数は5以上を推奨。';
  const url = 'https://docs.example.test/sqs', page = {url,foundUrl:url,title:'SQS仕様',text:minimum + rule,
    evidenceKind:'page_body' as const,retrievedAt:new Date().toISOString()};
  const corrections = ['推奨285秒に対して240秒なので45秒不足します。','最大受信回数を3から5以上に引き上げます。'];
  let scenario: '再試行' | '片側の根拠' | '点検で補完' = '再試行';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/files')) return Response.json({id:'file-q08-coverage'});
    const req = JSON.parse(String(init.body)), input = JSON.parse(req.input[2].content);
    const book = req.input[1].content[0].text.match(/\[(S\d+)\] Excel原本/)[1];
    assert.deepEqual(req.reasoning, req.model === terra ? { effort: 'low' } : undefined);
    const local = {source:book}, web = {source:'W1',quote:rule}, cells = [{source:book,sheet:'キュー設定',range:'A6:I6'}];
    calls.push(req.model);
    let result: object;
    if (input.reviewComparison) {
      assert.equal(req.model,terra);
      assert.equal(input.question,question);
      assert.deepEqual(input.reviewComparison.slice(0, 3).map((f: {cited:string[]}) => f.cited),[[book,'W1'],[book],[book]]);
      for (const row of input.reviewComparison.slice(0, 3))
        assert.deepEqual(row.workbookRanges, [{ source: book, ranges: ['キュー設定 A6:I6'] }]);
      if (input.reviewComparison.length > 3) {
        assert.equal(scenario, '再試行');
        assert.deepEqual(input.reviewComparison.slice(3).map((f: { text: string }) => f.text), corrections);
        result = {kind:'coverage',missing:[]};
      } else {
        result = {kind:'coverage',missing:gaps,excelCells:cells,findings:corrections.map((text,i) => ({
          item:i+1,text,evidence:scenario === '点検で補完' ? [local,web] : [local],
        }))};
      }
    } else if (!input.checkItems) {
      result = {kind:'research',terms:['AWS'],items:[{label:'必須条件',terms:['AWS']},
        {label:'バッチ窓と可視性の設定値',terms:[]},{label:'台帳の最大受信回数',terms:[]}],excelCells:cells,
        findings:[{item:2,text:'バッチ窓15秒、可視性240秒です。',evidence:[local]},
          {item:3,text:'現在の最大受信回数は3です。',evidence:[local]}]};
    } else if (req.model === terra && input.checkItems.some((item: { item: number }) => item.item === 1)) {
      result = {kind:'findings',findings:[{item:1,text:'45秒は240秒以下で必須条件を満たします。',evidence:[local,{source:'W1',quote:minimum}]}],excelCells:cells};
    } else {
      assert.deepEqual(input.checkItems,gaps.map((label,i) => ({item:4+i,label,compareSources:true})));
      assert.equal(input.answerDraft,undefined);
      assert.equal(input.reviewComparison,undefined);
      result = {kind:'findings',excelCells:cells,findings:req.model === terra ? [] : corrections.map((text,i) => ({
        item:4+i,text:text + '[[W1]]',evidence:scenario === '片側の根拠' ? (i ? [local] : [web]) : [local,web],
      }))};
    }
    return Response.json({status:'completed',output:[{type:'code_interpreter_call',status:'completed'},
      {type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
  });
  for (scenario of ['再試行','片側の根拠','点検で補完'] as const) {
    const job = await s.post(question);
    await runAnswerJob(job,s.rpc,select,undefined,async (_job,_lease,terms,_start,_deadline,_goal,targets) => {
      assert.deepEqual(terms,['AWS']);
      assert.ok(targets?.every(group => group.every(term => term === 'AWS')));
      return [page];
    });
    const turn = (await s.adminTurns()).at(-1);
    assert.ok(turn.answer.includes('必須条件を満たします'));
    assert.ok(turn.sources.some((source:{location?:string}) => source.location === 'キュー設定 A6:I6'));
    const link = turn.sources.find((source:{url?:string}) => source.url === url);
    for (const [i,line] of corrections.entries()) {
      if (scenario === '片側の根拠') {
        assert.ok(!turn.answer.includes(line));
        assert.ok(turn.answer.includes('「' + gaps[i] + '」については、参照した情報で裏付けを確認できませんでした。'));
      } else {
        assert.ok(turn.answer.includes(line));
        assert.ok(link.offsets.includes(turn.answer.indexOf(line)+line.length));
      }
    }
    const expected = scenario === '点検で補完' ? [terra,terra,terra] : [terra,terra,terra,terra,sol];
    if (scenario === '再試行') expected.push(terra);
    assert.deepEqual(calls.splice(0), expected);
  }
});

test('Q08でAstraの出力が上限に達した工程だけをTerraで1回再試行する', async t => {
  const s = await setup();
  const astra = 'gpt-6.2-astra', terra = 'gpt-6.1-terra';
  const name = '再処理受付台帳.xlsx';
  const bytes = await readFile(new URL('./fixtures/aws-support-advanced/取込用/' + name, import.meta.url));
  const upload = await uploadFixture(s, name, name, undefined, 0, undefined, bytes);
  assert.equal((await upload.publish()).status, 200);
  const settings = '/admin/bots/' + s.botId + '/chat-settings';
  assert.equal((await s.call(settings, actor, { expectedVersion:1, answerModel:astra, retryModel:terra })).status, 200);
  const question = '東京本番の台帳とAWSの推奨値を照合してください。';
  const url = 'https://docs.example.test/sqs', quote = '可視性は関数タイムアウトの6倍にバッチウィンドウを加えます。';
  const facts = ['関数45秒は可視性240秒以内です。', '推奨285秒には45秒不足します。'];
  const fact = facts.join('');
  const search: SearchPages = async () => [{ url,foundUrl:url,title:'SQS仕様',text:quote,evidenceKind:'page_body',retrievedAt:new Date().toISOString() }];
  const select = answerEngines({ OPENAI_API_KEY:'test' }, s.storage);
  const cases = ['初回', '根拠照合', '再試行も上限', 'フィルター', '理由不明'] as const;
  let scenario: typeof cases[number] = '初回';
  const transport = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/files')) return Response.json({ id:'file-q08' });
    const req = JSON.parse(String(init.body)), input = JSON.parse(req.input[2].content);
    assert.equal(input.question, question);
    assert.deepEqual(req.tools[0].container.file_ids, ['file-q08']);
    assert.equal(req.max_output_tokens, 4000);
    if (req.model === terra) assert.match(req.input[0].content, /出力上限に達しました/);
    const truncates = !input.reviewComparison && (scenario === '再試行も上限' ||
      (req.model === astra && (scenario === '根拠照合' ? !!input.checkItems : !input.checkItems)));
    if (truncates) {
      const reason = scenario === '初回' || scenario === '再試行も上限' ? 'max_output_tokens' : scenario === 'フィルター' ? 'content_filter' : undefined;
      return Response.json({status:'incomplete',incomplete_details:reason ? {reason} : null,
        usage:{input_tokens:9918,output_tokens:scenario === '理由不明' ? 100 : 4000},
        output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'途切れた回答'}]}]});
    }
    const source = req.input[1].content[0].text.match(/\[(S\d+)\] Excel原本/)[1];
    const result = input.reviewComparison ? { kind: 'coverage', missing: [] }
      : input.checkItems ? {kind:'findings',findings:[{item:1,text:fact,evidence:[
        ...facts.map(claim => ({source,claim})),{source:'W1',claim:facts[1],quote},
      ]}],
      excelCells:[{source,sheet:'キュー設定',range:'A6:I6'}]} : {kind:'research',items:[{label:'可視性の必須条件と推奨値',terms:['AWS']}]};
    return Response.json({status:'completed',output:[
      ...(input.checkItems ? [{type:'code_interpreter_call',status:'completed'}] : []),
      {type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(result)}]},
    ]});
  });
  for (scenario of cases) {
    const job = await s.post(question);
    await runAnswerJob(job, s.rpc, select, undefined, search);
    const sends = transport.mock.callCount();
    await runAnswerJob(job, s.rpc, select, undefined, search);
    assert.equal(transport.mock.callCount(), sends);
    const retry = scenario !== 'フィルター' && scenario !== '理由不明';
    const success = scenario === '初回' || scenario === '根拠照合';
    const calls = await local.db.query('select model,purpose from cs_private.answer_model_calls where job_id=$1 order by ordinal', [job]);
    const expected = [{model:astra,purpose:'answer'}];
    if (scenario === '根拠照合') expected.push({model:astra,purpose:'evidence_check'});
    if (retry) expected.push({model:terra,purpose:scenario === '根拠照合' ? 'evidence_check' : 'answer'});
    if (scenario === '初回') expected.push({model:astra,purpose:'evidence_check'});
    if (success) expected.push({model:astra,purpose:'evidence_check'});
    assert.deepEqual(calls.rows, expected);
    assert.deepEqual((await local.db.query('select answer,failure_reason,verification_retry_reason from cs_private.turns where id=$1',[job])).rows,
      [{answer:success ? fact : null,failure_reason:success ? null : retry ? 'output_token_limit' : 'openai_incomplete',
        verification_retry_reason:retry ? 'output_token_limit' : null}]);
  }
});

test('Sol再試行は受付時の設定に従い、Excelの失敗箇所だけを同じ出典で再検証する', async t => {
  const s = await setup();
  const name = '再処理受付台帳.xlsx';
  const bytes = await readFile(new URL('./fixtures/aws-support-advanced/取込用/' + name, import.meta.url));
  const file = await uploadFixture(s, name, name, undefined, 0, undefined, bytes);
  assert.equal((await file.publish()).status, 200);
  const settings = '/admin/bots/' + s.botId + '/chat-settings';
  const terra = 'gpt-6.1-terra', sol = 'gpt-6.2-sol';
  const select = answerEngines({ OPENAI_API_KEY: 'test' }, s.storage);
  const question = '東京本番の出荷通知について、台帳とAWSの仕様を照合してください。';
  const answer = '可視性の推奨値285秒に45秒不足しています。';
  const page = { url: 'https://docs.example/sqs', title: 'SQS', text: '関数制限の6倍にバッチ窓を加えます。' };
  let searches = 0;
  const search: SearchPages = async () => {
    searches++;
    return [{ ...page, foundUrl: page.url, evidenceKind: 'search_quote', receivedAt: new Date().toISOString() }];
  };
  let retryResponse: 'valid' | 'invalid' | 'unavailable' = 'valid';
  const models: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/files')) return Response.json({ id: 'file-queue' });
    const req = JSON.parse(String(init.body));
    models.push(req.model);
    const input = JSON.parse(req.input[2].content);
    const source = req.input[1].content[0].text.match(/\[(S\d+)\] Excel原本/)[1];
    let result: object;
    if (input.reviewComparison) {
      assert.deepEqual(input.reviewComparison.map((row: { text: string }) => row.text), [answer]);
      result = { kind: 'coverage', missing: [] };
    } else if (!input.checkItems) {
      result = { kind: 'research', items: [{ label: '可視性の推奨値との差', terms: ['AWS'] }] };
    } else {
      assert.equal(input.pages[0].text, page.text);
      assert.deepEqual(req.tools[0].container.file_ids, ['file-queue']);
      const findings = [{ item: 1, text: answer, evidence: [{ source }, { source: 'W1', quote: page.text }] }];
      result = { kind: 'findings', findings };
      if (req.model === sol) {
        assert.match(req.input[0].content, /この呼び出しで原本をPythonで開き/);
        if (retryResponse === 'unavailable') return Response.json({}, { status: 503 });
        const sheet = retryResponse === 'valid' ? 'キュー設定' : '存在しないシート';
        result = { ...result, excelCells: [{ source, sheet, range: 'A6:I6' }] };
      }
    }
    return Response.json({ status: 'completed', output: [
      ...(input.checkItems ? [{ type: 'code_interpreter_call', status: 'completed' }] : []),
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(result) }] },
    ] });
  });
  assert.equal((await s.call(settings, actor, { expectedVersion: 1, answerModel: terra })).status, 200);
  const disabled = await s.post(question);
  assert.equal((await s.call(settings, actor, { expectedVersion: 2, solRetryEnabled: true })).status, 200);
  await runAnswerJob(disabled, s.rpc, select, undefined, search);
  assert.deepEqual(models.splice(0), [terra, terra]);
  assert.equal((await s.turns()).at(-1).status, 'failed');

  const job = await s.post(question);
  assert.equal((await s.call(settings, actor, { expectedVersion: 3, solRetryEnabled: false })).status, 200);
  await runAnswerJob(job, s.rpc, select, undefined, search);
  await runAnswerJob(job, s.rpc, select, undefined, search);
  assert.deepEqual(models.splice(0), [terra, terra, sol, terra]);
  assert.equal(searches, 2);
  const turn = (await s.adminTurns()).at(-1);
  assert.equal(turn.answer, answer);
  assert.equal(turn.sources[0].location, 'キュー設定 A6:I6');
  assert.equal(turn.sources[1].url, page.url);
  assert.deepEqual((await local.db.query('select model,purpose,outcome from cs_private.answer_model_calls where job_id=$1 order by ordinal', [job])).rows, [
    { model: terra, purpose: 'answer', outcome: 'succeeded' },
    { model: terra, purpose: 'evidence_check', outcome: 'failed' },
    { model: sol, purpose: 'evidence_check', outcome: 'succeeded' },
    { model: terra, purpose: 'evidence_check', outcome: 'succeeded' },
  ]);

  assert.equal((await s.call(settings, actor, { expectedVersion: 4, solRetryEnabled: true })).status, 200);
  retryResponse = 'invalid';
  await runAnswerJob(await s.post(question), s.rpc, select, undefined, search);
  assert.deepEqual(models.splice(0), [terra, terra, sol]);
  assert.equal((await s.turns()).at(-1).status, 'failed');

  retryResponse = 'unavailable';
  const redelivered = await s.post(question);
  await assert.rejects(runAnswerJob(redelivered, s.rpc, select, undefined, search), /openai_http_503/);
  await runAnswerJob(redelivered, s.rpc, select, undefined, search);
  assert.deepEqual(models, [terra, terra, sol, terra, terra]);
  assert.equal((await s.turns()).at(-1).status, 'failed');
});

test('一般仕様だけの部分回答は、調査済みページを保って未確認項目だけを設定モデルで一度再検証する', async t => {
  const s = await setup();
  const terra = 'gpt-6.1-terra', sol = 'gpt-6.2-sol';
  const name = '再処理受付台帳.xlsx';
  const bytes = await readFile(new URL('./fixtures/aws-support-advanced/取込用/' + name, import.meta.url));
  assert.equal((await (await uploadFixture(s, name, name, undefined, 0, undefined, bytes)).publish()).status, 200);
  const settings = '/admin/bots/' + s.botId + '/chat-settings';
  assert.equal((await s.call(settings, actor, { expectedVersion: 1, answerModel: terra, retryModel: sol })).status, 200);
  const select = answerEngines({ OPENAI_API_KEY: 'test' }, s.storage);
  const url = 'https://docs.example.test/sqs', rule = '関数制限の6倍にバッチ窓を加えます。';
  const items = [{label:'AWSの推奨',terms:['AWS']}, {label:'東京本番での不足',terms:[]}];
  const gap = '東京本番では推奨285秒に45秒不足しています。';
  const handoff = '東京本番での不足について個別調査が必要です。';
  const question = '東京本番の設定を台帳とAWSの推奨値で照合してください。';
  let scenario: '成功' | '引用なし' | 'API失敗' | '計画で使用済み' = '成功';
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/files')) return Response.json({ id: 'file-partial' });
    const req = JSON.parse(String(init.body)), input = JSON.parse(req.input[2].content);
    requests.push(req.model);
    const source = req.input[1].content[0].text.match(/\[(S\d+)\] Excel原本/)[1];
    let result: object;
    let ranTool = false;
    if (!input.checkItems) {
      result = scenario === '計画で使用済み' && req.model === terra
        ? { kind:'research', items:[] } : { kind:'research', items };
    } else if (req.model === terra) {
      result = input.pages.length ? { kind:'handoff', text:handoff, findings:[{item:1,text:rule,evidence:[{source:'W1',quote:rule}]}] }
        : { kind:'findings', findings:[] };
    } else {
      assert.deepEqual(input.checkItems, [{item:2,label:items[1].label}]);
      assert.equal(input.pages[0].text, rule);
      assert.deepEqual(req.tools[0].container.file_ids, ['file-partial']);
      assert.match(req.input[0].content, /前の調査で根拠を確認できなかった項目/);
      if (scenario === 'API失敗') return Response.json({}, { status:503 });
      ranTool = scenario === '成功';
      result = {kind:'findings', findings:[
        {item:1,text:'確定済みの項目を上書き',evidence:[{source:'W1',quote:rule}]},
        {item:2,text:gap,evidence:[{source},{source:'W1',quote:rule}]},
      ],excelCells:[{source,sheet:'キュー設定',range:'A6:I6'}]};
    }
    return Response.json({status:'completed', output:[
      ...(ranTool ? [{type:'code_interpreter_call',status:'completed'}] : []),
      {type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(result)}]},
    ]});
  });
  for (scenario of ['成功','引用なし','API失敗','計画で使用済み'] as const) {
    const job = await s.post(question);
    let searches = 0;
    const search: SearchPages = async () => {
      searches++;
      return [{url,foundUrl:url,text:rule,title:'AWS仕様',evidenceKind:'page_body',retrievedAt:new Date().toISOString()}];
    };
    await runAnswerJob(job, s.rpc, select, undefined, search);
    await runAnswerJob(job, s.rpc, select, undefined, search);
    assert.deepEqual(requests.splice(0), scenario === '計画で使用済み'
      ? [terra,terra,sol,terra,terra] : [terra,terra,terra,sol]);
    assert.equal(searches, 1);
    const turn = (await s.adminTurns()).at(-1);
    const recovered = scenario === '成功';
    assert.equal(turn.answer, recovered ? rule + '\n' + gap : [rule,'「' + items[1].label + '」については、参照した情報で裏付けを確認できませんでした。',handoff].join('\n'));
    const link = turn.sources.find((source: {url?:string}) => source.url === url);
    assert.deepEqual(link.offsets, recovered ? [rule.length,turn.answer.length] : [rule.length]);
    assert.equal(turn.sources.some((source: {location?:string}) => source.location === 'キュー設定 A6:I6'), recovered);
    assert.deepEqual((await local.db.query('select verification_retry_reason from cs_private.turns where id=$1', [job])).rows,
      [{verification_retry_reason:scenario === '計画で使用済み' ? 'missing_research_items' : 'unresolved_research_items'}]);
  }
});

test('社内資料の調査を早期終了した場合も根拠不足は再試行し、確認済みの項目と利用者への確認質問は保持する', async () => {
  const s = await setup();
  const terra = 'gpt-6.1-terra', sol = 'gpt-6.2-sol';
  const settings = '/admin/bots/' + s.botId + '/chat-settings';
  assert.equal((await s.call(settings, actor, { expectedVersion:1, answerModel:terra, retryModel:sol })).status, 200);
  const fact = {item:1,text:'支払期限は翌月20日です。',evidence:[{source:'S1',quote:'翌月20日'}]};
  const clarify = {kind:'clarify',text:'どの請求月についてですか？'};
  for (const primary of ['handoff','findings','clarify']) {
    const models: string[] = [];
    const generate: Generate = async (model, input) => {
      models.push(model);
      if (!input.checkItems) return {kind:'research',items:[{label:'支払期限',terms:[]}]};
      if (primary === 'clarify') return clarify;
      if (model === terra && primary === 'handoff') return {kind:'handoff',text:'期限を確認できず、個別調査が必要です。'};
      return {kind:'findings',findings:[fact]};
    };
    const job = await s.post('請求書の支払期限はいつですか？');
    await runAnswerJob(job, s.rpc, model => ({ model, generate }), undefined, async () => assert.fail('外部検索は不要'));
    assert.deepEqual(models, primary === 'handoff' ? [terra,terra,sol] : [terra,terra]);
    assert.equal((await s.turns()).at(-1).answer, primary === 'clarify' ? clarify.text : fact.text);
  }
});

test('再検証で判明した個別確認の理由を未解決項目に反映する', async () => {
  const s = await setup();
  const settings = '/admin/bots/' + s.botId + '/chat-settings';
  const primary = 'gpt-6.1-terra', retry = 'gpt-6.2-sol';
  assert.equal((await s.call(settings, actor, { expectedVersion:1, answerModel:primary, retryModel:retry })).status, 200);
  const fallback = { kind:'handoff', text:'締切の改定日を確認できません。' };
  const detail = '締切の記載が資料によって異なり、優先順位を確認できません。';
  const items = [{ label:'締切の改定日', terms:[], ifUnresolved:fallback }, { label:'現行の締切', terms:[] }];
  for (const scope of [undefined, 2, 3]) {
    const generate: Generate = async (model, input) => {
      if (!input.checkItems) return { kind:'research', items };
      if (model === primary) return { kind:'findings', findings:[] };
      return { kind:'handoff', item:scope, text:detail + '担当者に引き継ぎました。', findings:[] };
    };
    const job = await s.post('支払期限の改定日と現在の締切を確認できますか？');
    await runAnswerJob(job, s.rpc, model => ({ model, generate }), undefined, async () => []);
    const answer = (await s.turns()).at(-1).answer;
    if (scope === undefined) assert.equal(answer, detail);
    else if (scope === 2) assert.equal(answer, fallback.text + '\n' + detail);
    else {
      assert.match(answer, /締切の改定日.*\n.*現行の締切/u);
      assert.ok(!answer.includes(detail));
    }
  }
});

test('再試行で利用者への質問が見つかったとき、確定した項目を保ち対象項目の引き継ぎ案を更新する', async () => {
  const primary = 'gpt-6.1-terra', retry = 'gpt-6.2-sol';
  const fact = { item: 1, text: '支払期限は翌月20日です。', evidence: [{ source: 'S1', quote: '翌月20日' }] };
  const fallback = { kind: 'handoff', text: '個別の確認が必要です。' };
  const question = 'どの支払方法を利用していますか？';
  for (const item of [2, undefined, 1, 3]) {
    const s = await setup();
    await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, { expectedVersion: 1, answerModel: primary, retryModel: retry });
    const generate: Generate = async (model, input) => {
      if (!input.checkItems) return { kind: 'research', items: [
        { label: '支払期限', terms: [] }, { label: '支払場所', terms: [], ifUnresolved: fallback },
      ], findings: [fact] };
      return model === retry ? { kind: 'clarify', item, text: question } : { kind: 'findings', findings: [] };
    };
    await runAnswerJob(await s.post('支払期限と支払場所を教えてください。'), s.rpc, model => ({ model, generate }), undefined, async () => []);
    const turn = (await s.adminTurns()).at(-1);
    if (item === 2 || item === undefined) assert.equal(turn.answer, fact.text + '\n' + question);
    else {
      assert.ok(turn.answer.includes(fallback.text));
      assert.ok(!turn.answer.includes(question));
    }
    assert.equal(turn.sources.length, 1);
  }
});

test('条件確認と併せて案内する窓口は、資料で検証できた追加情報だけを表示する', async () => {
  const ask = '初回の発行ですか、それとも再発行ですか？';
  const issuer = '会員証は事務局が発行します。';
  const location = '受け取りは北棟の受付にお越しください。';
  for (const valid of [true, false]) {
    const s = await setup();
    await s.call(s.documents, actor, { title: '会員案内', text: issuer + location, publish: true });
    await answerJob(await s.post('会員証はどこで受け取りますか？ 手数料はいくらですか？'), s.rpc, async (_, input) => {
      const source = 'S' + (input.sources.findIndex(section => section.title === '会員案内') + 1);
      if (!input.checkItems) return { kind: 'research', items: [
        { label: '発行元', terms: [] }, { label: '手数料', terms: [], askUser: ask },
      ], findings: [{ item: 1, text: issuer, evidence: [{ source, quote: issuer }] }] };
      assert.deepEqual(input.reviewLocation, { answered: [issuer], awaiting: [ask] });
      return { kind: 'findings', findings: [{ item: input.checkItems[0].item, text: location,
        evidence: [{ source, quote: valid ? location : '資料にない窓口' }] }] };
    }, 'fixed', undefined, async () => assert.fail('追加のWeb検索は不要'));
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.answer, [issuer, ...(valid ? [location] : []), ask].join('\n'));
    assert.equal(turn.sources.length, 1);
  }
});

test('照合の指定が重複しても、質問で指定した資料同士と外部基準との照合を区別する', async () => {
  const s = await setup();
  for (const [question, external] of [
    ['Does the billing guide supersede the delivery guide?', false],
    ['Compare the billing guide and the official policy.', true],
  ] as const) {
    let checked = false;
    const generate: Generate = async (_model, input) => {
      if (!input.checkItems) return { kind:'research', items:[{ label:'Which rule applies', terms:external ? ['official policy'] : [], compareDocuments:true, compareSources:true }] };
      checked = true;
      assert.deepEqual(input.checkItems[0], { item:1, label:'Which rule applies',
        ...(external ? { compareSources:true } : { compareDocuments:true }) });
      return { kind:'handoff', text:'The two sources disagree on the deadline.' };
    };
    const url = 'https://example.test/policy';
    const search: SearchPages = async () => [{ url, foundUrl:url, title:'Policy', text:'See the policy terms.',
      evidenceKind:'page_body', retrievedAt:new Date().toISOString() }];
    await answerJob(await s.post(question), s.rpc, generate, 'fixed', undefined, search);
    assert.ok(checked, question);
    assert.equal((await s.turns()).at(-1).answer.includes('two sources disagree'), !external);
  }
});

test('調査計画の再試行は受付時のモデルと事業者に送り、後続の確認は元のモデルで行う', async t => {
  const s = await setup();
  const sol = 'gpt-6.2-sol', claude = 'claude-opus-5-5', gemini = 'gemini-4-neon';
  const settings = '/admin/bots/' + s.botId + '/chat-settings';
  assert.equal((await s.call(settings, actor, { expectedVersion: 1, answerModel: sol, retryModel: claude })).status, 200);
  const select = answerEngines({ OPENAI_API_KEY: 'test', ANTHROPIC_API_KEY: 'test', GEMINI_API_KEY: 'test' }, s.storage);
  const models: string[] = [];
  let clarify = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    const plan = JSON.stringify({ kind: 'research', items: [{ label: '支払期限', terms: [] }] });
    if (url === 'https://api.anthropic.com/v1/messages') {
      models.push(req.model);
      assert.match(req.system, /調査計画を再作成/);
      assert.equal(JSON.parse(req.messages[0].content.at(-1).text).requestItemPlan, true);
      return Response.json({ content: [{ type: 'text', text: plan }] });
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      assert.ok(url.endsWith('/' + gemini + ':generateContent'));
      models.push(gemini);
      assert.match(req.systemInstruction.parts[0].text, /調査計画を再作成/);
      assert.equal(JSON.parse(req.contents[0].parts.at(-1).text).requestItemPlan, true);
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: plan }] } }] });
    }
    models.push(req.model);
    const input = JSON.parse(req.input[2].content);
    let result: object = { kind: 'research', items: [] };
    if (clarify) result = { kind: 'clarify', text: 'どの請求月についてですか？' };
    else if (input.checkItems) {
      result = { kind: 'findings', findings: [{ item: 1, text: '翌月20日です。', evidence: [{ source: 'S1', quote: '翌月20日' }] }] };
    }
    return Response.json({ status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(result) }] },
    ] });
  });
  const claudeJob = await s.post();
  const updated = await s.call(settings, actor, { expectedVersion: 2, retryModel: gemini });
  assert.equal((await updated.json()).retryModel, gemini);
  const geminiJob = await s.post();
  for (const [job, retry] of [[claudeJob, claude], [geminiJob, gemini]]) {
    await runAnswerJob(job, s.rpc, select, undefined, async () => []);
    assert.deepEqual(models.splice(0), [sol, sol, retry, sol]);
    assert.deepEqual((await local.db.query('select answer from cs_private.turns where id=$1', [job])).rows, [{ answer: '翌月20日です。' }]);
  }
  clarify = true;
  await runAnswerJob(await s.post(), s.rpc, select, undefined, async () => []);
  assert.deepEqual(models, [sol]);
  assert.equal((await s.turns()).at(-1).answer, 'どの請求月についてですか？');
});

test('再試行先の移行でボットと受付済み質問の設定・使用済み予約を保持する', async () => {
  const previous = await localDatabase('202612080014_sol_verification_retry.sql');
  try {
    await previous.db.query('insert into auth.users values ($1)', [actor]);
    const s = await setup(false, previous);
    const settings = '/admin/bots/' + s.botId + '/chat-settings';
    const disabled = await s.post();
    const first = await s.rpc<Claim>('cs_claim_answer', { job: disabled });
    await s.rpc('cs_fail_answer', { job: disabled, token: first.token, reason: 'missing_workbook_evidence' });
    await s.call(settings, actor, { expectedVersion: 1, answerModel: 'gpt-6.1-terra', solRetryEnabled: true });
    const used = await s.post(), claim = await s.rpc<Claim>('cs_claim_answer', { job: used });
    const args = { job: used, token: claim.token, reason: 'missing_workbook_evidence' };
    assert.equal(await s.rpc('cs_reserve_sol_retry', args), true);
    const pending = await s.post();
    await previous.db.exec(await readFile(new URL('../supabase/migrations/202612080015_verification_retry_model.sql', import.meta.url), 'utf8'));
    assert.equal((await (await s.call(settings, actor)).json()).retryModel, 'gpt-6.2-sol');
    assert.equal(await s.rpc('cs_reserve_verification_retry', args), null);
    assert.deepEqual((await previous.db.query('select retry_model,verification_retry_reason from cs_private.turns where conversation_id=$1 order by position',
      [s.conversationId])).rows, [
      { retry_model: 'none', verification_retry_reason: null },
      { retry_model: 'gpt-6.2-sol', verification_retry_reason: 'missing_workbook_evidence' },
      { retry_model: 'gpt-6.2-sol', verification_retry_reason: null },
    ]);
    await s.rpc('cs_fail_answer', args);
    await s.call(settings, actor, { expectedVersion: 2, retryModel: 'claude-opus-5-5' });
    const oldTurn = await s.rpc<Claim>('cs_claim_answer', { job: pending });
    assert.equal(await s.rpc('cs_reserve_verification_retry', { ...args, job: pending, token: oldTurn.token }), 'gpt-6.2-sol');
    await s.rpc('cs_fail_answer', { ...args, job: pending, token: oldTurn.token });
    const job = await s.post(), fresh = await s.rpc<Claim>('cs_claim_answer', { job });
    const reserve = { ...args, job, token: fresh.token };
    assert.equal(await s.rpc('cs_reserve_sol_retry', reserve), false);
    assert.equal(await s.rpc('cs_reserve_verification_retry', reserve), 'claude-opus-5-5');
  } finally {
    await previous.db.close();
  }
});

test('Sol再試行の予約は有効な実行権・期限・主モデルを照合し、同時要求でも1回だけ成功する', async () => {
  const s = await setup();
  const settings = '/admin/bots/' + s.botId + '/chat-settings';
  assert.equal((await s.call(settings, actor, { expectedVersion: 1, answerModel: 'gpt-6.2-sol', solRetryEnabled: true })).status, 200);
  const reserve = (job: string, token: string) => s.rpc<boolean>('cs_reserve_sol_retry',
    { job, token, reason: 'missing_workbook_evidence' });
  const primarySol = await s.post();
  const sol = await s.rpc<Claim>('cs_claim_answer', { job: primarySol });
  assert.equal(await reserve(primarySol, sol.token), false);
  await s.rpc('cs_fail_answer', { job: primarySol, token: sol.token, reason: 'missing_workbook_evidence' });

  assert.equal((await s.call(settings, actor, { expectedVersion: 2, answerModel: 'gpt-6.1-terra' })).status, 200);
  const job = await s.post(), claim = await s.rpc<Claim>('cs_claim_answer', { job });
  assert.equal(await reserve(job, randomUUID()), false);
  assert.deepEqual((await Promise.all([reserve(job, claim.token), reserve(job, claim.token)])).sort(), [false, true]);
  await s.rpc('cs_fail_answer', { job, token: claim.token, reason: 'missing_workbook_evidence' });
  const expired = await s.post(), active = await s.rpc<Claim>('cs_claim_answer', { job: expired });
  await local.db.query("update cs_private.turns set answer_deadline=clock_timestamp()-interval '1 second' where id=$1", [expired]);
  assert.equal(await reserve(expired, active.token), false);
});

test('ボットのモデル選択は次の質問から反映され、受付済みの質問と再試行は選択時の事業者を使う', async t => {
  const s = await setup();
  const base = '/admin/bots/' + s.botId, settings = base + '/chat-settings';
  const select = answerEngines({ OPENAI_API_KEY: 'openai-test', ANTHROPIC_API_KEY: 'anthropic-test', GEMINI_API_KEY: 'google-test',
    ANSWER_PROVIDER: 'openai' }, s.storage);
  const calls: [string, string][] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body));
    const headers = new Headers(init.headers);
    const text = JSON.stringify({ kind: 'answer', text: '翌月20日です。', cited: ['S1'] });
    if (new URL(url).hostname === 'generativelanguage.googleapis.com') {
      const id = new URL(url).pathname.match(/^\/v1beta\/models\/(gemini-[\w-]+):generateContent$/)?.[1];
      assert.ok(id);
      calls.push([url, id]);
      assert.equal(headers.get('x-goog-api-key'), 'google-test');
      assert.equal(headers.has('authorization') || headers.has('x-api-key'), false);
      assert.match(req.contents[0].parts[0].text, /\[S1\]/);
      assert.ok(JSON.parse(req.contents[0].parts.at(-1).text).question);
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] });
    }
    calls.push([url, req.model]);
    assert.equal(headers.has('x-goog-api-key'), false);
    if (url === 'https://api.anthropic.com/v1/messages') {
      assert.equal(headers.get('x-api-key'), 'anthropic-test');
      assert.equal(headers.has('authorization'), false);
      return Response.json({ content: [{ type: 'text', text }] });
    }
    assert.equal(headers.get('authorization'), 'Bearer openai-test');
    assert.equal(headers.has('x-api-key'), false);
    return Response.json({ status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
    ] });
  });
  let version = 1;
  async function change(answerModel: string) {
    const response = await s.call(settings, actor, { expectedVersion: version, answerModel });
    assert.equal(response.status, 200);
    const saved = await response.json();
    assert.deepEqual(await (await s.call(settings, actor)).json(), saved);
    assert.equal(saved.answerModel, answerModel);
    version = saved.version;
  }
  const defaultJob = await s.post();
  await change('gpt-6.2-astra');
  await runAnswerJob(defaultJob, s.rpc, select);
  const astraJob = await s.post();
  const claim = await s.rpc<Claim>('cs_claim', { job: astraJob });
  await s.rpc('cs_retry', { job: astraJob, token: claim.token });
  await change('claude-opus-5-5');
  await runAnswerJob(astraJob, s.rpc, select);
  const preview = base + '/test-chat/conversations';
  const { conversationId } = await (await s.call(preview, actor, {})).json();
  const response = await s.call(preview + '/' + conversationId + '/messages', actor, { text: '支払期限は？', requestId: randomUUID() });
  await runAnswerJob((await response.json()).jobId, s.rpc, select);
  await change('gpt-6.2-sol');
  await runAnswerJob(await s.post(), s.rpc, select);
  const openaiUrl = 'https://api.openai.com/v1/responses';
  assert.deepEqual(calls, [[openaiUrl, 'gpt-6.1-terra'], [openaiUrl, 'gpt-6.2-astra'],
    ['https://api.anthropic.com/v1/messages', 'claude-opus-5-5'], [openaiUrl, 'gpt-6.2-sol']]);
  for (const [id, url] of [
    ['gemini-4-neon', 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent'],
    ['gpt-6.1-terra', openaiUrl],
  ]) {
    await change(id);
    const { jobId } = await (await s.call(preview + '/' + conversationId + '/messages', actor,
      { text: '支払期限は？', requestId: randomUUID() })).json();
    for (const job of [jobId, await s.post()]) {
      await runAnswerJob(job, s.rpc, select);
      assert.deepEqual(calls.at(-1), [url, id]);
      const { rows } = await local.db.query("select answer,model_route->'models' as models from cs_private.turns where id=$1", [job]);
      assert.deepEqual(rows, [{ answer: '翌月20日です。', models: [id] }]);
    }
  }
  assert.ok((await s.turns()).every((turn: Record<string, unknown>) => !('models' in turn) && !('answerModel' in turn)));
  await change('default');
});

test('サーバーの既定が変わっても、利用者と回答テストの受付済み質問は初回・再送・再試行とも同じモデルを使う', async t => {
  const defaults = serverAnswerDefault({});
  const s = await setup(false, local, undefined, undefined, defaults);
  const preview = '/admin/bots/' + s.botId + '/test-chat/conversations';
  const { conversationId } = await (await s.call(preview, actor, {})).json();
  const previewPost = async (requestId: string) => {
    const response = await s.call(preview + '/' + conversationId + '/messages', actor, {
      text: '支払期限は？', requestId, server_default: { model: 'untrusted', provider: 'google' },
    });
    assert.equal(response.status, 202);
    return (await response.json()).jobId as string;
  };
  const request = randomUUID(), previewRequest = randomUUID();
  const first = await s.post('支払期限は？', request), firstPreview = await previewPost(previewRequest);
  const saved = async (id: string) => (await local.db.query(
    'select answer_model as model,answer_provider as provider from cs_private.turns where id=$1', [id])).rows[0];
  assert.deepEqual(await saved(first), defaults);
  assert.deepEqual(await saved(firstPreview), defaults);

  defaults.model = 'gpt-6.2-astra';
  assert.equal(await s.post('支払期限は？', request), first);
  assert.equal(await previewPost(previewRequest), firstPreview);
  const next = await s.post(), nextPreview = await previewPost(randomUUID());
  assert.deepEqual(await saved(next), defaults);
  assert.deepEqual(await saved(nextPreview), defaults);

  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const id = JSON.parse(String(init.body)).model;
    calls.push(id);
    const text = JSON.stringify({ kind: 'answer', text: '翌月20日です。', cited: ['S1'] });
    if (id === 'custom-deployment') {
      assert.equal(url, 'https://api.anthropic.com/v1/messages');
      return Response.json({ content: [{ type: 'text', text }] });
    }
    assert.equal(url, 'https://api.openai.com/v1/responses');
    if (calls.length === 1) return new Response(null, { status: 503 });
    return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text }] }] });
  });
  const select = answerEngines({ OPENAI_API_KEY: 'test', ANTHROPIC_API_KEY: 'test', ANSWER_MODEL: 'gemini-4-neon' }, s.storage);
  const run = (job: string) => runAnswerJob(job, s.rpc, select);
  await assert.rejects(run(first));
  Object.assign(defaults, { model: 'custom-deployment', provider: 'anthropic' });
  const custom = await s.post('別の質問');
  defaults.provider = 'openai';
  for (const job of [first, firstPreview, next, nextPreview]) await run(job);
  assert.deepEqual(calls, ['gpt-6.1-terra', 'gpt-6.1-terra', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.2-astra']);
  await run(custom);
  assert.equal(calls.at(-1), 'custom-deployment');
  assert.ok((await s.turns()).every((turn: { status: string }) => turn.status === 'answered'));
});


test('選択した事業者のキーがない質問は他のモデルに送らず終了する', async t => {
  const s = await setup();
  await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, { expectedVersion: 1, answerModel: 'claude-opus-5-5' });
  const job = await s.post();
  const requests = t.mock.method(globalThis, 'fetch', async () => assert.fail('別の事業者へ送信'));
  await runAnswerJob(job, s.rpc, answerEngines({ OPENAI_API_KEY: 'test' }, s.storage));
  assert.equal(requests.mock.callCount(), 0);
  const { rows } = await local.db.query('select status,failure_reason from cs_private.turns where id=$1', [job]);
  assert.deepEqual(rows, [{ status: 'failed', failure_reason: 'ANTHROPIC_API_KEY_missing' }]);
  assert.throws(() => answerEngines({ OPENAI_API_KEY: 'test' }, s.storage)('gemini-4-hydrogen'), /GEMINI_API_KEY_missing/);
  assert.deepEqual(serverAnswerDefault({ ANSWER_MODEL: 'gemini-4-neon' }), { model: 'gemini-4-neon', provider: 'google' });
});

test('質問受付時の期限は設定変更や再配信でも延長せず、キュー待ちで期限を過ぎたら呼び出さない', async () => {
  const s = await setup(), settings = '/admin/bots/' + s.botId + '/chat-settings';
  const first = await s.post();
  const res = await s.call(settings, actor, { expectedVersion: 1, answerTimeoutSeconds: 10 });
  assert.equal((await res.json()).answerTimeoutSeconds, 10);
  const requestId = randomUUID();
  const second = await s.post('次の質問', requestId);
  assert.equal(second, await s.post('次の質問', requestId));
  assert.equal((await s.call(settings, actor, { expectedVersion: 2, answerTimeoutSeconds: 300 })).status, 200);
  const intervals = await local.db.query('select extract(epoch from answer_deadline-created_at)::int as seconds from cs_private.turns where conversation_id=$1 order by position', [s.conversationId]);
  assert.deepEqual(intervals.rows, [{ seconds: 120 }, { seconds: 10 }]);
  const initial = await s.rpc<Claim>('cs_claim', { job: first });
  await s.rpc('cs_retry', { job: first, token: initial.token });
  const again = await s.rpc<Claim>('cs_claim', { job: first });
  assert.equal(again.answerDeadline, initial.answerDeadline);
  await local.db.query("update cs_private.turns set answer_deadline=now()-interval '1 second' where conversation_id=$1", [s.conversationId]);
  // Even a late completion arriving before any poll/maintenance cannot commit.
  assert.equal(await s.rpc('cs_complete', { job: first, token: again.token, body: '遅延回答', cited: [], route: {} }), false);
  const [expired] = await s.turns();
  assert.equal(expired.status, 'failed');
  assert.match(expired.answer, /中断/);
  const noModel = () => assert.fail('期限後のモデル呼び出し');
  await runAnswerJob(first, s.rpc, noModel);
  await runAnswerJob(second, s.rpc, noModel);
  assert.deepEqual((await s.turns()).map((turn: {status: string}) => turn.status), ['failed', 'failed']);
  const queued = await s.post();
  await local.db.query("update cs_private.turns set answer_deadline=now()-interval '1 second' where id=$1", [queued]);
  assert.ok(!(await s.rpc<string[]>('cs_maintenance', {})).includes(queued));
  await runAnswerJob(queued, s.rpc, noModel);
});

test('各事業者の応答待ちを実際にabortし、同じ質問をもう一度配信しても有料呼び出しを繰り返さない', async t => {
  const s = await setup(), settings = '/admin/bots/' + s.botId + '/chat-settings';
  const select = answerEngines({ OPENAI_API_KEY: 'test', ANTHROPIC_API_KEY: 'test', GEMINI_API_KEY: 'test' }, s.storage);
  const calls: string[] = [], aborted: string[] = [];
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    calls.push(url);
    const signal = init.signal!;
    const slow = setTimeout(() => resolve(Response.json({})), 2000);
    signal.addEventListener('abort', () => {
      clearTimeout(slow);
      aborted.push(url);
      reject(signal.reason);
    }, { once: true });
  }));
  let version = 1;
  for (const answerModel of ['gpt-6.2-sol', 'claude-opus-5-5', 'gemini-4-neon']) {
    assert.equal((await s.call(settings, actor, { expectedVersion: version++, answerModel })).status, 200);
    const job = await s.post();
    await local.db.query("update cs_private.turns set answer_deadline=clock_timestamp()+interval '300 milliseconds' where id=$1", [job]);
    await runAnswerJob(job, s.rpc, select);
    await runAnswerJob(job, s.rpc, select);
    const state = await local.db.query('select status,failure_reason,attempts from cs_private.turns where id=$1',[job]);
    assert.deepEqual(state.rows,[{status:'failed',failure_reason:'answer_timeout',attempts:1}]);
  }
  assert.deepEqual(calls,['https://api.openai.com/v1/responses','https://api.anthropic.com/v1/messages',
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent']);
  assert.deepEqual(aborted, calls);
});

test('A17: Excel原本・調査用DB・回答確定の実通信を期限で切断し、再配信しても回答を作り直さない', { timeout: 12000 }, async t => {
  const s = await setup();
  await (await uploadFixture(s, '窓口別配送料.xlsx', '回答期限の検証')).publish();
  const connections: string[] = [];
  let disconnected: Promise<unknown> | undefined;
  const server = createServer((req, res) => {
    connections.push(req.url!);
    disconnected = once(res, 'close');
    req.resume();
    // Stall before headers for search context, and in the body for Storage and completion.
    if (!req.url!.endsWith('/cs_web_search_history')) res.write('1');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const env = { SUPABASE_URL: 'http://127.0.0.1:' + addr.port, SUPABASE_SERVICE_ROLE_KEY: 'test' };
  const httpRpc = database(env);
  const engines = answerEngines({ OPENAI_API_KEY: 'test', ANTHROPIC_API_KEY: 'test', GEMINI_API_KEY: 'test' }, originals(env));
  const external: string[] = [], realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input: string, init: RequestInit) => {
    if (new URL(input).origin === env.SUPABASE_URL) return realFetch(input, init);
    external.push(String(input));
    throw new Error('unexpected_provider_request');
  });
  const stages = ['openai', 'anthropic', 'google', 'cs_web_search_history', 'cs_complete', 'cs_retry', 'cs_fail_answer'];
  for (const [index, stage] of stages.entries()) {
    const workbook = !stage.startsWith('cs_');
    const answerModel = ['gpt-6.2-sol', 'claude-opus-5-5', 'gemini-4-neon'][index] ?? 'gpt-6.2-sol';
    await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, { expectedVersion: index + 1, answerModel });
    const job = await s.post('支払期限はいつ？');
    await local.db.query("update cs_private.turns set answer_deadline=clock_timestamp()+interval '350 milliseconds' where id=$1", [job]);
    let modelCalls = 0, timeoutWrites = 0;
    const rpc: Rpc = (name, args, budget) => {
      if (name === 'cs_fail_answer' && args.reason === 'answer_timeout') {
        assert.ok(budget?.signal && !budget.signal.aborted);
        timeoutWrites++;
      } else if (name === stage) return httpRpc(name, args, budget);
      return s.rpc(name, args);
    };
    const select = workbook ? engines : () => ({ model: 'test', generate: async () => {
      modelCalls++;
      if (stage === 'cs_retry') throw new Error('temporary_model_error');
      if (stage === 'cs_fail_answer') return {};
      return stage === 'cs_complete' ? { kind: 'clarify', text: 'どの支払方法ですか？' }
        : { kind: 'research', terms: ['支払期限'] };
    } });
    const search = generalSearch(rpc, async () => assert.fail('期限後の検索'), async () => assert.fail('期限後のページ取得'));
    const before = connections.length;
    const started = performance.now();
    await runAnswerJob(job, rpc, select, undefined, search);
    assert.equal(connections.length, before + 1);
    assert.ok(workbook ? connections[before].startsWith('/storage/v1/object/') : connections[before].endsWith('/' + stage));
    assert.ok(disconnected);
    await disconnected;
    assert.ok(performance.now() - started < 2000, stage + ' must not wait for the 12/15-second transport limit');
    await runAnswerJob(job, rpc, select, undefined, search);
    assert.equal(connections.length, before + 1);
    assert.equal(timeoutWrites, 1);
    assert.equal(modelCalls, workbook ? 0 : 1);
    if (workbook) assert.deepEqual((await local.db.query('select id from cs_private.answer_model_calls where job_id=$1', [job])).rows, []);
    const state = await local.db.query('select status,failure_reason,attempts from cs_private.turns where id=$1', [job]);
    assert.deepEqual(state.rows, [{ status: 'failed', failure_reason: 'answer_timeout', attempts: 1 }]);
  }
  assert.deepEqual(external, []);
  // A fresh delivery knows the DB deadline before it tries to download the claim.
  const next = await s.post();
  await local.db.query("update cs_private.turns set answer_deadline=clock_timestamp()+interval '350 milliseconds' where id=$1", [next]);
  const wake = await s.rpc<{ ready: boolean; answerDeadline: string }>('cs_answer_wakeup', { job: next });
  assert.ok(wake.ready);
  await assert.rejects(runAnswerJob(next, httpRpc, engines, undefined, undefined, Date.parse(wake.answerDeadline)), { name: 'TimeoutError' });
  assert.ok(connections.at(-1)?.endsWith('/cs_claim_answer'));
  await disconnected;
  assert.equal(await s.rpc('cs_answer_wakeup', { job: next }), null);
});

test('Web調査の中継先でも期限でページ取得を中断し、期限後のリンクは取得しない', async () => {
  const root = 'https://guide.example.test/start', visited: string[] = [];
  let cancelled = false;
  const s = await setup(false, local, async (url, options) => {
    visited.push(url);
    if (url === root) return { url, title: '', text: '支払案内', retrievedAt: '',
      links: ['/first','/second'].map(path => ({ url: new URL(path, root).href, label: '' })) };
    const signal = options?.signal;
    assert.ok(signal);
    return new Promise((_, reject) => {
      const guard = setTimeout(() => reject(new Error('not_cancelled')), 1500);
      signal.addEventListener('abort', () => { clearTimeout(guard); cancelled = true; reject(signal.reason); }, { once: true });
    });
  });
  await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, { url: root });
  const job = await s.post(), claim = await s.rpc<Claim>('cs_claim_answer', { job });
  // Cross the service boundary without forwarding a JS AbortSignal, as across an HTTP proxy.
  const web = researchClient('https://test.example/api', async req => s.api(new Request(req.url, {
    method: req.method, headers: req.headers, body: await req.text(),
  })));
  await assert.rejects(web.crawl(job, claim.token, claim.referenceSites![0], [], Date.now() + 200));
  assert.equal(cancelled, true);
  assert.deepEqual(visited, [root, new URL('/first', root).href]);
});

test('中断の記録が届かなくても次の照会で時間切れを確定し、再配信でモデルを呼ばない', async () => {
  const s = await setup(), job = await s.post();
  const rpc: Rpc = async (name, args) => {
    if (name === 'cs_fail_answer') throw new Error('database_unavailable');
    return s.rpc(name, args);
  };
  let modelCalls = 0;
  await assert.rejects(runAnswerJob(job, rpc, () => ({ model: 'test', generate: async () => {
    modelCalls++;
    await local.db.query('update cs_private.turns set answer_deadline=clock_timestamp() where id=$1', [job]);
    throw new DOMException('answer_timeout', 'TimeoutError');
  } })), /database_unavailable/);
  const [turn] = await s.turns();
  assert.equal(turn.status, 'failed');
  assert.match(turn.answer, /中断/);
  await runAnswerJob(job, s.rpc, () => assert.fail('期限後のモデル呼び出し'));
  assert.equal(modelCalls, 1);
});

test('E10: 独立した社内照合と比較用の一般検索を並行し、社内照合には検索結果を混ぜない', async () => {
  const s = await setup();
  for (const attempts of [1, 2]) {
    const question = '請求書払いの期限を教えて。公開規定の期限と比較して何日早いですか？';
    const url = 'https://help.example.test/billing', rule = '公開規定の期限は翌月25日です。';
    const local = '支払期限は翌月20日です。', difference = '公開規定の翌月25日より5日早いです。';
    let searches = 0, reviewed = false;
    await answerJob(await s.post(question), s.rpc, async (_, input) => {
      const source = { source: 'S1', quote: '翌月20日' };
      if (input.reviewComparison) {
        reviewed = true;
        return { kind: 'coverage', missing: [] };
      }
      if (!input.checkItems) return { kind: 'research', terms: ['公開規定'], sites: [], items: [
        { label: '請求書払いの期限', terms: [] }, { label: '公開規定との比較', terms: ['公開規定'], compareSources: true },
      ] };
      if (!input.pages?.length) {
        assert.deepEqual(input.checkItems.map(i => i.item), [1]);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(searches, attempts);
        assert.deepEqual(input.pages, []);
        return { kind: 'findings', findings: [{ item: 1, text: local, evidence: [source] }] };
      }
      assert.deepEqual(input.checkItems.map(i => i.item), [2]);
      return { kind: 'findings', findings: [{ item: 2, text: difference, evidence: [source, { source: 'W1', quote: rule }] }] };
    }, 'fixed', undefined, async (_job, _lease, _terms, _start, _deadline, _goal, targets) => {
      searches++;
      assert.deepEqual(targets, [['公開規定']]);
      if (searches < attempts) return [];
      return [{ url, foundUrl: url, title: '請求書の期限', text: rule, evidenceKind: 'page_body', retrievedAt: new Date().toISOString() }];
    });
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(searches, attempts);
    assert.equal(reviewed, true);
    assert.equal(turn.answer, local + '\n' + difference);
    assert.equal(turn.sources.length, 2);
  }
});

test('E10: 社内集計と並行する照合も優先サイトから始め、足りない場合だけ検索する', async () => {
  const s = await setup();
  const url = 'https://help.example.test/policy', external = 'https://billing.example.test/terms';
  await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, { url });
  const question = '支払期限と、公開規定より何日早いかを教えてください。';
  const rule = '公開規定の期限は翌月25日です。', local = '支払期限は翌月20日です。';
  const difference = '公開規定の翌月25日より5日早いです。';
  for (const scenario of ['enough', 'missing', 'temporary failure']) {
    const enough = scenario === 'enough';
    let localCalls = 0;
    const sequence: string[] = [];
    const job = await s.post(question);
    await answerJob(job, s.rpc, async (_, input) => {
      const source = { source: 'S1', quote: '翌月20日' };
      if (input.reviewComparison) return { kind: 'coverage', missing: [] };
      if (!input.checkItems) return { kind: 'research', terms: ['公開規定'], sites: ['R1'], items: [
        { label: '支払期限', terms: [] }, { label: '公開規定との差', terms: ['公開規定'], compareSources: true },
      ] };
      if (input.checkItems[0].item === 1) {
        localCalls++;
        if (scenario === 'temporary failure') await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(input.pages, []);
        return { kind: 'findings', findings: [{ item: 1, text: local, evidence: [source] }] };
      }
      sequence.push('check');
      if (scenario === 'temporary failure' && input.pages!.length === 1)
        throw new ModelRequestError('openai', 500);
      const index = input.pages!.findIndex(page => page.text === rule);
      return { kind: 'findings', findings: index < 0 ? [] : [{ item: 2, text: difference,
        evidence: [source, { source: 'W' + (index + 1), quote: rule }] }] };
    }, 'fixed', async () => {
      sequence.push('priority');
      return { url, title: '規定', text: enough ? rule : '対象は法人です。', retrievedAt: new Date().toISOString() };
    }, async () => {
      sequence.push('search');
      return [{ url: external, foundUrl: external, title: '期限', text: rule,
        evidenceKind: 'page_body', retrievedAt: new Date().toISOString() }];
    });
    assert.equal(localCalls, 1);
    assert.deepEqual(sequence, enough ? ['priority', 'check'] : ['priority', 'check', 'search', 'check']);
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.answer, local + '\n' + difference);
    assert.equal(turn.sources.find((source: { kind: string }) => source.kind === 'web').url, enough ? url : external);
  }
});

test('E09: 追加のWeb照合が時間切れでも先に確認した資料の回答と出典を保存する', async () => {
  const s = await setup();
  const answer = '支払期限は翌月20日です。';
  const generate: Generate = async (_, input) => {
    if (input.checkItems) throw new DOMException('answer_timeout', 'TimeoutError');
    return { kind: 'research', sites: [], terms: ['点滅'],
      items: [{ label: '支払期限', terms: [] }, { label: '点滅の対処', terms: ['点滅'] }],
      findings: [{ item: 1, text: answer, evidence: [{ source: 'S1', quote: '翌月20日' }] }] };
  };
  let searches = 0;
  await answerJob(await s.post('支払期限と点滅の対処を教えてください。'), s.rpc, generate, 'fixed', undefined,
    async () => {
      searches++;
      return [{ url: 'https://help.example.test/', title: '対処', text: '点滅したらご連絡ください。',
        foundUrl: 'https://help.example.test/', receivedAt: new Date().toISOString(), evidenceKind: 'search_quote' }];
    });
  const [turn] = await s.adminTurns();
  assert.equal(searches, 1);
  assert.equal(turn.status, 'answered');
  assert.ok(turn.answer.startsWith(answer));
  assert.equal(turn.sources.length, 1);
  assert.match(turn.answer, /点滅の対処.*確認できません/);
});

test('一般Web検索が時間切れを返したら次の回答生成と再検索を止める', async t => {
  const s = await setup(), job = await s.post('点滅の対処は？');
  let generated = 0;
  const generate: Generate = async () => {
    generated++;
    return { kind: 'research', terms: ['点滅'] };
  };
  const searchApi = t.mock.method(globalThis, 'fetch', async () => new Response('', {status:504}));
  const web = generalSearch(s.rpc, solWebSearch('test'), async () => assert.fail('取得を続行'));
  await answerJob(job, s.rpc, generate, 'fixed', undefined, web);
  await answerJob(job, s.rpc, generate, 'fixed', undefined, web);
  assert.equal(generated, 1);
  assert.equal(searchApi.mock.callCount(), 1);
  const [turn] = await s.turns();
  assert.equal(turn.status, 'failed');
  assert.match(turn.answer, /中断/);
});

test('開始時の会話設定を利用者・回答ワーカー・管理一覧・回答テスト・定期削除で共用する', async () => {
  const s = await setup();
  const base = '/admin/bots/' + s.botId;
  const settings = base + '/chat-settings';
  assert.equal((await s.call(settings, actor, { expectedVersion: 1, idleMinutes: 1, retentionMinutes: 10 })).status, 200);
  const { conversationId: shortId } = await (await s.call('/chat/conversations', s.key, {})).json();
  const short = '/chat/conversations/' + shortId;
  const { jobId } = await (await s.call(short + '/messages', s.key, { text: '支払期限は？', requestId: randomUUID() })).json();
  const claim = await s.rpc<Claim>('cs_claim', { job: jobId, fixture: false });
  const next = await s.call(short + '/messages', s.key, { text: '個人の場合は？', requestId: randomUUID() });
  const nextJob = (await next.json()).jobId;
  await s.post();
  await local.db.query("update cs_private.conversations set last_active=now()-interval '2 minutes' where id in ($1,$2)",
    [shortId, s.conversationId]);
  assert.equal((await s.call(settings, actor, { expectedVersion: 2, idleMinutes: 60, retentionMinutes: 0 })).status, 200);

  // Extending the bot setting cannot revive an expired conversation or change the earlier 30-minute chat.
  assert.equal((await s.call(short, s.key)).status, 410);
  assert.equal((await s.call(short + '/messages', s.key, { text: '追質問', requestId: randomUUID() })).status, 410);
  const old = await (await s.call(s.chat, s.key)).json();
  assert.ok(old.remainingMs > 27 * 60000 && old.remainingMs <= 28 * 60000);
  const page = await (await s.call(base + '/conversations', actor)).json();
  assert.deepEqual(page.items.map((x: { id: string }) => x.id), [s.conversationId]);
  assert.ok(page.remainingMs > 27 * 60000 && page.remainingMs <= 28 * 60000);
  const detail = await (await s.call(base + '/conversations/' + s.conversationId, actor)).json();
  assert.ok(detail.remainingMs > 27 * 60000 && detail.remainingMs <= 28 * 60000);
  assert.equal((await s.call(base + '/conversations/' + shortId, actor)).status, 404);
  assert.equal(await s.rpc('cs_complete', { job: jobId, token: claim.token, body: '遅延回答', cited: [], route: {} }), false);
  assert.equal(await s.rpc('cs_claim', { job: nextJob, fixture: false }), null);

  const preview = base + '/test-chat/conversations';
  const { conversationId: previewId } = await (await s.call(preview, actor, {})).json();
  const fresh = await (await s.call(preview + '/' + previewId, actor)).json();
  assert.ok(fresh.remainingMs > 59 * 60000 && fresh.remainingMs <= 60 * 60000);
  assert.equal((await s.call(preview + '/' + previewId + '/close', actor, {})).status, 200);
  await s.rpc('cs_maintenance', {});
  const retained = await local.db.query(
    "select id,closed_at=last_active+interval '1 minute' as exact from cs_private.conversations where id in ($1,$2)",
    [shortId, previewId],
  );
  assert.deepEqual(retained.rows, [{ id: shortId, exact: true }]);
  assert.deepEqual((await local.db.query('select status,answer from cs_private.turns where id=$1', [jobId])).rows,
    [{ status: 'cancelled', answer: null }]);
  await local.db.query("update cs_private.conversations set closed_at=now()-interval '10 minutes' where id=$1", [shortId]);
  await s.rpc('cs_maintenance', {});
  assert.equal((await local.db.query('select id from cs_private.conversations where id=$1', [shortId])).rows.length, 0);
  assert.equal((await local.db.query('select id from cs_private.turns where conversation_id=$1', [shortId])).rows.length, 0);
});

test('移行前から処理中の質問にも受付時からの期限を適用し、遅延完了やDLQで再開しない', async () => {
  const previous = await localDatabase('202612060006_answer_model.sql');
  try {
    await previous.db.query('insert into auth.users values ($1)', [actor]);
    const s = await setup(false, previous);
    const old = await s.post(), active = await s.rpc<Claim>('cs_claim', { job: old });
    const next = await s.post('新しい質問です');
    await previous.db.query("update cs_private.turns set created_at=now()-interval '4 minutes' where id=$1", [old]);
    await previous.db.exec(await readFile(new URL('../supabase/migrations/202612060007_answer_deadline.sql', import.meta.url), 'utf8'));
    assert.equal(await s.rpc('cs_complete', { job: old, token: active.token, body: '遅延回答', cited: [], route: {} }), false);
    await s.rpc('cs_dead_letter', { job: old });
    await s.rpc('cs_retry', { job: old, token: active.token });
    assert.equal(await s.rpc('cs_claim', { job: old }), null);
    const [turn] = await s.turns();
    assert.equal(turn.status, 'failed');
    assert.match(turn.answer, /中断/);
    const fresh = await s.rpc<Claim>('cs_claim', { job: next });
    assert.ok(Date.parse(fresh.answerDeadline!) > Date.now());
  } finally {
    await previous.db.close();
  }
});

test('既存DBの会話設定を移行し、分未満を含む既存の期限と終了済みの削除時期を維持する', async () => {
  const previous = await localDatabase('202612050010_conversation_inbox.sql');
  try {
    const bot = randomUUID(), installation = randomUUID(), active = randomUUID(), ended = randomUUID();
    await previous.db.query("insert into auth.users values ($1)", [actor]);
    await previous.db.query("insert into cs_private.bots(id,name,idle_timeout) values($1,'移行前',interval '90 seconds')", [bot]);
    await previous.db.query('insert into cs_private.bot_members values($1,$2)', [bot, actor]);
    await previous.db.query('insert into cs_private.installations(id,bot_id,origin,key_hash) values($1,$2,$3,$4)',
      [installation, bot, site, 'before-migration']);
    await previous.db.query(`insert into cs_private.conversations(id,installation_id,subject,closed_at)
      values($1,$3,'a',null),($2,$3,'b',now()-interval '2 minutes')`, [active, ended, installation]);
    const migration = new URL('../supabase/migrations/202612050011_chat_settings.sql', import.meta.url);
    await previous.db.exec(await readFile(migration, 'utf8'));
    const update = (version: number, idle: number | null, retention: number | null) =>
      previous.rpc('cs_update_chat_settings', { actor, bot, expected_version: version, idle_minutes: idle, retention_minutes: retention });
    assert.deepEqual(await update(1, null, 25), { version: 2, idleMinutes: 1.5, retentionMinutes: 25 });
    await update(2, 90, null);
    await previous.rpc('cs_maintenance', {});
    const rows = await previous.db.query(`select id,extract(epoch from idle_timeout)::int as seconds,
      ordinary_retention_minutes from cs_private.conversations`);
    assert.deepEqual(rows.rows, [{ id: active, seconds: 90, ordinary_retention_minutes: 1 }]);
  } finally {
    await previous.db.close();
  }
});

test('照会で無操作期限が延びず、定期処理前でも期限切れになる', async () => {
  const s = await setup();
  const first = await (await s.call(s.chat, s.key)).json();
  const second = await (await s.call(s.chat, s.key)).json();
  assert.equal(first.expiresAt, second.expiresAt);
  await local.db.query(
    "update cs_private.conversations set last_active=now()-interval '31 minutes' where id=$1",
    [s.conversationId],
  );
  assert.equal((await s.call(s.chat, s.key)).status, 410);
  assert.equal(
    (await s.call(s.chat + '/messages', s.key, { text: '期限切れ', requestId: randomUUID() })).status,
    410,
  );
});

test('本人の操作通知だけが期限を更新し、終了・期限切れの会話を復活させない', async () => {
  const s = await setup();
  const testBase = '/admin/bots/' + s.botId + '/test-chat/conversations';
  const testId = (await (await s.call(testBase, actor, {})).json()).conversationId;
  for (const [id, path, token] of [[s.conversationId, s.chat, s.key], [testId, testBase + '/' + testId, actor]]) {
    const activity = path + '/activity';
    await local.db.query("update cs_private.conversations set idle_timeout=interval '10 min',last_active=now()-interval '9 min' where id=$1", [id]);
    const original = await (await s.call(path, token)).json();
    assert.ok(original.remainingMs <= 60000);
    assert.equal((await s.call(activity, token)).status, 405);
    const denied = token === actor ? await s.call(activity, other, {}) : await s.call(activity, token, {}, 'another-user');
    assert.equal(denied.status, 404);
    assert.equal((await (await s.call(path, token)).json()).expiresAt, original.expiresAt);
    const updated = await s.call(activity, token, {});
    assert.equal(updated.status, 200);
    assert.deepEqual(await updated.json(), { remainingMs: 600000 });
    const after = await (await s.call(path, token)).json();
    assert.ok(after.remainingMs > 599000);
    assert.deepEqual(after.turns, []);
    assert.deepEqual(after.handoffs, []);
    await local.db.query("update cs_private.conversations set last_active=now()-idle_timeout where id=$1", [id]);
    assert.equal((await s.call(activity, token, {})).status, 410);
    assert.equal((await s.call(path, token)).status, 410);
  }
  const freshId = (await (await s.call('/chat/conversations', s.key, {})).json()).conversationId;
  const fresh = '/chat/conversations/' + freshId;
  assert.equal((await s.call(fresh + '/close', s.key, {})).status, 200);
  assert.equal((await s.call(fresh + '/activity', s.key, {})).status, 410);
});

test('C17: 利用者の未完了4件には処理中も含み、完了後は同じ要求IDで再送できる', async () => {
  const s = await setup();
  for (let i = 0; i < 4; i++) await s.post();
  const first = s.jobs[0];
  const claim = await s.rpc<Claim>('cs_claim_answer', { job: first });
  const { conversationId } = await (await s.call('/chat/conversations', s.key, {})).json();
  const path = '/chat/conversations/' + conversationId;
  const message = { text: '5件目', requestId: randomUUID() };
  const submit = () => s.call(path + '/messages', s.key, message);
  await expectRateLimited(await submit());
  assert.deepEqual((await (await s.call(path, s.key)).json()).turns, []);
  assert.equal(s.jobs.length, 4);
  await s.rpc('cs_complete', { job: first, token: claim.token, body: '完了', cited: [], route: {} });
  const accepted = await submit();
  assert.equal(accepted.status, 202);
  const { jobId } = await accepted.json();
  assert.deepEqual(await (await submit()).json(), { jobId });
  assert.equal(s.jobs.length, 5);
  await answerJob(jobId, s.rpc, model, 'fixed');
  const { turns } = await (await s.call(path, s.key)).json();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].status, 'answered');
});

test('資料管理の読み取りはログインした本人のRLSで他ボットを除外する', async () => {
  const s = await setup();
  const otherBot = await s.rpc<string>('cs_create_bot', { actor: other, bot_name: '別ボット' });
  const mine = '/admin/bots/' + s.botId + '/documents',
    theirs = '/admin/bots/' + otherBot + '/documents';
  const { bots, canCreate } = await (await s.call('/admin/bots', other)).json();
  assert.deepEqual(bots, [{ id: otherBot, name: '別ボット' }]);
  assert.equal(canCreate, false);
  assert.equal((await s.call(mine, other)).status, 404);
  assert.equal((await s.call(mine, s.key)).status, 401);
  const detail = mine + '/' + s.published.documentId;
  assert.equal((await s.call(detail, other)).status, 404);
  assert.equal((await s.call(theirs + '/' + s.published.documentId, other)).status, 404);
  assert.equal((await s.call(detail + '/stop', other, { expectedVersion: 1 })).status, 404);
  const [summary] = await (await s.call(mine, actor)).json();
  assert.equal(summary.title, s.publication.title);
  assert.equal(summary.text, undefined);
  assert.equal(summary.sections, undefined);
  assert.equal((await (await s.call(detail, actor)).json()).text, fixture);
  const count = await local.db.transaction(async (tx) => {
    await tx.exec('set local role authenticated');
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)", [other]);
    return tx.query<{ count: number }>(
      'select count(*)::int as count from cs_private.sections where document_id=$1',
      [s.published.documentId],
    );
  });
  assert.equal(count.rows[0].count, 0);
});

test('同名・同版・同じ見出しで回答しても引用した節を一意に照合し、改定・停止・削除後も出典を取り違えない', async () => {
  const s = await setup();
  const base = '/admin/bots/' + s.botId;
  const title = '配送ガイド', location = '受付時間';
  async function publish(text: string, documentId?: string) {
    const res = await s.call(s.documents, actor, { title, text: '# ' + location + '\n' + text, publish: true,
      ...(documentId && { documentId, expectedVersion: 1 }) });
    assert.equal(res.status, 201);
    return (await res.json()).documentId as string;
  }
  const east = await publish('東倉庫は17時まで。'), west = await publish('西倉庫は18時まで。');
  const citedText = new Map<string, string>();
  await answerJob(await s.post('各倉庫の受付時間は？'), s.rpc, async (_, input) => {
    const sources = input.sources.filter(source => source.title === title);
    assert.equal(sources.length, 2);
    for (const source of sources) citedText.set(source.id, source.text);
    return { kind: 'answer', text: sources.map(source => source.text).join(''), cited: sources.map(source => source.id) };
  }, 'fixed');
  const readSources = async () => (await (await s.call(base + '/conversations/' + s.conversationId, actor)).json()).turns[0].sources;
  const saved: SavedCitation[] = await readSources();
  assert.deepEqual(new Set(saved.map(s => s.documentId)), new Set([east, west]));
  assert.deepEqual(new Set(saved.map(s => s.sectionId)), new Set(citedText.keys()));
  const visible = { title, version: 1, location };
  assert.deepEqual((await s.turns())[0].sources, []);
  await publish('東倉庫は19時まで。', east);
  assert.equal((await s.call(base + '/documents/' + west + '/stop', actor, { expectedVersion: 1 })).status, 200);
  for (const source of saved) {
    const url = citationPath(s.botId, source);
    assert.deepEqual(source, { ...visible, documentId: source.documentId, sectionId: source.sectionId });
    const res = await s.call(url, actor);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { text: citedText.get(source.sectionId) });
    assert.equal((await s.call(url, other)).status, 404);
    assert.equal((await s.call(url, s.key)).status, 401);
  }
  const original = saved.find(source => source.documentId === east)!;
  for (const mismatch of [{ ...original, version: 2 }, { ...original, documentId: west }]) {
    assert.equal((await s.call(citationPath(s.botId, mismatch), actor)).status, 404);
  }
  const secondBot = await setup();
  assert.equal((await s.call(citationPath(secondBot.botId, original), actor)).status, 404);
  assert.equal((await s.call(base + '/documents/' + east + '/delete', actor, {
    expectedVersion: 2, wasPublished: true, confirmed: true,
  })).status, 200);
  const removed = await s.call(citationPath(s.botId, original), actor);
  assert.equal(removed.status, 404);
  assert.deepEqual(await removed.json(), { error: 'source_document_missing' });
  assert.deepEqual(await readSources(), saved);
});

test('直接入力の長文を同じ見出しで分割し、編集用の原文と回答時の出典を版ごとに保持する', async () => {
  const s = await setup();
  const original = ' # 交換\r\n\r\n## 準備\r\n' + '材'.repeat(12001) + '\r\n## 完了\r\n緑色を確認。\r\n';
  const title = '交換手順';
  const first = await (await s.call(s.documents, actor, { title, text: '旧手順', publish: true })).json();
  const detail = '/admin/bots/' + s.botId + '/documents/' + first.documentId;
  assert.equal((await (await s.call(detail, actor)).json()).text, '旧手順');
  await answerJob(await s.post(), s.rpc, async (_, input) => {
    const old = input.sources.find(x => x.documentId === first.documentId)!;
    return { kind: 'answer', text: old.text, cited: [old.id] };
  }, 'test');
  const update = { title, text: original, publish: true, expectedVersion: 1, documentId: first.documentId };
  assert.equal((await s.call(s.documents, other, update)).status, 404);
  assert.equal((await s.call(s.documents, actor, update)).status, 201);
  const saved = await (await s.call(detail, actor)).json();
  assert.equal(saved.text, original);
  assert.equal(saved.sections.length, 5);
  assert.deepEqual(saved.sections[4], { location: '交換 › 完了', text: '緑色を確認。' });
  const invalid = async (text: string, status: number, error: string) => {
    const res = await s.call(s.documents, actor, { ...update, expectedVersion: 2, text });
    assert.equal(res.status, status);
    assert.deepEqual(await res.json(), { error });
  };
  await invalid('界'.repeat(87382), 413, 'document_text_too_large');
  await invalid('操作\u0000終了', 400, 'invalid_document_text');
  await invalid('操作\ud800終了', 400, 'invalid_document_text');
  await invalid('# ' + '見'.repeat(1025) + '\n説明', 400, 'heading_too_long');
  await invalid(Array.from({ length: 513 }, (_, i) => '# 手順' + i + '\n本文').join('\n'), 400, 'too_many_sections');
  await answerJob(await s.post('交換後の確認は？'), s.rpc, async (_, input) => {
    const sources = input.sources.filter(x => x.documentId === first.documentId);
    assert.deepEqual(sources.map(x => [x.location, x.text.length]), [
      ['交換 › 準備', 4000], ['交換 › 準備', 4000], ['交換 › 準備', 4000], ['交換 › 準備', 1],
      ['交換 › 完了', 6],
    ]);
    return { kind: 'answer', text: sources[4].text, cited: [sources[4].id] };
  }, 'test');
  const [before, after] = await s.adminTurns();
  assert.deepEqual(before.sources.map(citationLabel), [{ title, version: 1, location: '本文' }]);
  assert.deepEqual(after.sources.map(citationLabel), [{ title, version: 2, location: '交換 › 完了' }]);
  await answerJob(await s.post('準備の最後の記述は？'), s.rpc, async (_, input) => {
    const finalChunk = input.sources.find(x => x.documentId === first.documentId && x.location === '交換 › 準備' && x.text.length === 1)!;
    return { kind: 'answer', text: finalChunk.text, cited: [finalChunk.id] };
  }, 'fixed');
  const history = (await (await s.call('/admin/bots/' + s.botId + '/conversations/' + s.conversationId, actor)).json()).turns;
  assert.deepEqual(await (await s.call(citationPath(s.botId, history.at(-1).sources[0]), actor)).json(), { text: '材' });
  assert.equal(after.answer, '緑色を確認。');
});

test('公開停止と編集中の競合を検出し、再公開後の質問は新しい版を引用する', async () => {
  const s = await setup(),
    job = await s.post();
  const claim = await s.rpc<Claim>('cs_claim', { job });
  const detail = '/admin/bots/' + s.botId + '/documents/' + s.published.documentId;
  const revision = {
    ...s.publication,
    documentId: s.published.documentId,
    expectedVersion: 1,
    text: '法人の請求書の支払期限は翌月25日です。',
  };
  assert.equal((await s.call(detail + '/stop', actor, { expectedVersion: 1 })).status, 200);
  assert.equal((await s.call(s.documents, actor, revision)).status, 409);
  assert.equal(
    await s.rpc('cs_complete', {
      job,
      token: claim.token,
      body: '古い期限',
      cited: [claim.sources[0].id],
      route: {},
    }),
    false,
  );
  const blocked = await s.rpc<Claim>('cs_claim', { job });
  assert.deepEqual(blocked.sources, []);
  await s.rpc('cs_complete', {
    job,
    token: blocked.token,
    body: '資料がありません。',
    cited: [],
    route: {},
  });
  const paused = await (await s.call(detail, actor)).json();
  assert.equal(paused.published, false);
  assert.equal(paused.text, fixture);
  assert.equal(
    (await s.call(s.documents, actor, { ...revision, resume: true, expectedVersion: 2 })).status,
    409,
  );
  assert.equal((await s.call(s.documents, actor, { ...revision, resume: true })).status, 201);
  assert.equal((await s.call(s.documents, actor, { ...revision, resume: true })).status, 409);
  assert.equal((await s.call(detail + '/stop', actor, { expectedVersion: 1 })).status, 409);
  const next = await s.post();
  await answerJob(
    next,
    s.rpc,
    async (_, input) => ({ kind: 'answer', text: input.sources[0].text, cited: [input.sources[0].id] }),
    'test',
  );
  const turn = (await s.adminTurns())[1];
  assert.match(turn.answer, /翌月25日/);
  assert.equal(turn.sources[0].version, 2);
});

test('管理画面のオリジンに限ってプリフライトと認証エラーにCORSを付ける', async () => {
  const s = await setup();
  const url = 'https://api.example/functions/v1/api/admin/bots';
  const allowed = await s.api(
    new Request(url, {
      method: 'OPTIONS',
      headers: { origin: site, 'access-control-request-headers': 'authorization,apikey' },
    }),
  );
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get('access-control-allow-origin'), site);
  const expired = await s.api(new Request(url, { headers: { origin: site } }));
  assert.equal(expired.status, 401);
  assert.equal(expired.headers.get('access-control-allow-origin'), site);
  const denied = await s.api(
    new Request(url, { headers: { origin: 'https://other.example', authorization: 'Bearer ' + actor } }),
  );
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.has('access-control-allow-origin'), false);
});

test('ファイルを確認して初めて検索に含め、新版の公開時に見出し付き出典を再検証する', async () => {
  const s = await setup(),
    path = '/admin/bots/' + s.botId + '/imports';
  async function reserve(raw: string, documentId?: string, expectedVersion = 0, wasPublished = false) {
    const job = randomUUID(),
      data = {
        requestId: job,
        filename: '集荷.md',
        title: '集荷ガイド',
        size: Buffer.byteLength(raw),
        documentId,
        expectedVersion,
        wasPublished,
      };
    const res = await s.call(path, actor, data);
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    const { uploadUrl } = await res.json();
    assert.equal((await s.call(path + '/' + job + '/ingest', actor, {})).status, 404);
    assert.equal(
      (
        await s.storage.handle(
          new Request(uploadUrl, {
            method: 'PUT',
            headers: { 'content-type': 'text/plain' },
            body: raw,
          }),
        )
      ).status,
      201,
    );
    assert.equal(
      (
        await s.storage.handle(
          new Request(uploadUrl, {
            method: 'PUT',
            headers: { 'content-type': 'text/plain' },
            body: raw,
          }),
        )
      ).status,
      409,
    );
    assert.equal((await s.call(path + '/' + job + '/ingest', actor, {})).status, 202);
    assert.equal((await s.call(path + '/' + job + '/ingest', actor, {})).status, 202);
    assert.equal(s.imports.filter((id) => id === job).length, 1);
    return job;
  }
  async function publish(job: string) {
    const res = await s.call(path + '/' + job + '/publish', actor, { confirmed: true });
    assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
    return res.json();
  }
  async function current() {
    const job = await s.post('集荷受付');
    const claim = await s.rpc<Claim>('cs_claim', { job });
    return { job, claim, source: claim.sources.find((x) => x.title === '集荷ガイド') };
  }
  const v1 = await reserve('# 配送\n## 集荷受付\n集荷は15時まで。\n## 休業日\n日曜です。');
  assert.equal((await s.call(path + '/' + v1 + '/publish', actor, { confirmed: true })).status, 409);
  await ingest(v1, s.rpc, s.storage);
  await ingest(v1, s.rpc, s.storage);
  const review = await (await s.call(path + '/' + v1, actor)).json();
  assert.equal(review.status, 'review');
  assert.equal(review.sections.length, 2);
  const before = await current();
  assert.equal(before.source, undefined);
  await s.rpc('cs_complete', {
    job: before.job,
    token: before.claim.token,
    body: '未公開',
    cited: [],
    route: {},
  });
  const first = await publish(v1);
  assert.equal(first.version, 1);
  assert.deepEqual(await publish(v1), first);
  const v2 = await reserve('# 配送\n## 集荷受付\n集荷は17時まで。', first.documentId, 1, true);
  await ingest(v2, s.rpc, s.storage);
  const old = await current();
  assert.match(old.source!.text, /15時/);
  assert.equal((await publish(v2)).version, 2);
  assert.equal(
    await s.rpc('cs_complete', {
      job: old.job,
      token: old.claim.token,
      body: '古い時刻',
      cited: [old.source!.id],
      route: {},
    }),
    false,
  );
  await answerJob(
    old.job,
    s.rpc,
    async (_, input) => {
      const src = input.sources.find((x) => x.title === '集荷ガイド')!;
      return { kind: 'answer', text: src.text, cited: [src.id] };
    },
    'mock',
  );
  const last = (await s.adminTurns()).at(-1);
  assert.match(last.answer, /17時/);
  assert.deepEqual(last.sources.map(citationLabel), [{ title: '集荷ガイド', version: 2, location: '配送 › 集荷受付' }]);
  const detail = '/admin/bots/' + s.botId + '/documents/' + first.documentId;
  assert.equal((await (await s.call(detail, actor)).json()).sections.length, 1);
  assert.equal(
    (
      await s.call(s.documents, actor, {
        ...s.publication,
        documentId: first.documentId,
        expectedVersion: 2,
      })
    ).status,
    409,
  );
  const v3 = await reserve('集荷は18時まで。', first.documentId, 2, true);
  assert.equal((await s.call(detail + '/stop', actor, { expectedVersion: 2 })).status, 200);
  await ingest(v3, s.rpc, s.storage);
  assert.equal((await s.call(path + '/' + v3 + '/publish', actor, { confirmed: true })).status, 409);
  assert.equal((await current()).source, undefined);
  assert.equal((await s.call(path + '/' + v2 + '/original', other, {})).status, 404);
  assert.equal((await s.call(path + '/' + v2 + '/original', s.key, {})).status, 401);
  const { url } = await (await s.call(path + '/' + v2 + '/original', actor, {})).json();
  assert.match(await (await s.storage.handle(new Request(url))).text(), /17時/);
});

test('取り込みの送信漏れ・重複配信・古い実行権・不正な原本を扱う', async () => {
  const s = await setup(),
    path = '/admin/bots/' + s.botId + '/imports',
    job = randomUUID();
  const data = {
    requestId: job,
    filename: '受付.txt',
    size: 1,
    title: '受付',
    expectedVersion: 0,
    wasPublished: false,
  };
  assert.equal((await s.call(path, other, data)).status, 404);
  assert.equal((await s.call(path, actor, { ...data, filename: 'file.zip' })).status, 400);
  assert.equal((await s.call(path, actor, { ...data, size: 262145 })).status, 400);
  const { uploadUrl } = await (await s.call(path, actor, data)).json();
  assert.equal((await s.call(path, actor, data)).status, 200);
  assert.equal((await s.call(path, actor, { ...data, title: '別の資料' })).status, 409);
  await s.storage.handle(
    new Request(uploadUrl, {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: new Uint8Array([0xff]),
    }),
  );
  assert.equal(await s.rpc('cs_queue_import', { actor, bot: s.botId, job }), true);
  assert.ok((await s.rpc<string[]>('cs_imports_due', {})).includes(job));
  const stale = await s.rpc<{ token: string }>('cs_take_import', { job });
  assert.equal(await s.rpc('cs_take_import', { job }), null);
  await local.db.query(
    "update cs_private.file_imports set lease_until=now()-interval '1 second' where id=$1",
    [job],
  );
  await ingest(job, s.rpc, s.storage);
  await s.rpc('cs_finish_import', {
    job,
    token: stale.token,
    chunks: [{ location: '本文', text: 'stale' }],
    fingerprint: null,
    failure: null,
    retryable: false,
  });
  const failed = await (await s.call(path + '/' + job, actor)).json();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'invalid_utf8');
  assert.equal((await s.call(path + '/' + job + '/publish', actor, { confirmed: true })).status, 409);
});

test('集荷受付.txtはキューの送信漏れ・原本取得の一時障害から復旧し、本文を引用する', async (t) => {
  const s = await setup(true);
  const filename = '集荷受付.txt';
  const raw = await readFile(new URL('./fixtures/集荷受付.txt', import.meta.url), 'utf8');
  const path = '/admin/bots/' + s.botId + '/imports';
  const job = randomUUID();
  const reservation = await s.call(path, actor, {
    requestId: job,
    filename,
    title: filename,
    size: Buffer.byteLength(raw),
    expectedVersion: 0,
    wasPublished: false,
  });
  const { uploadUrl } = await reservation.json();
  await s.storage.handle(
    new Request(uploadUrl, { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: raw }),
  );
  assert.equal((await s.call(path + '/' + job + '/ingest', actor, {})).status, 202);
  assert.deepEqual(s.imports, []);
  const messages: string[] = [];
  const env = {
    SUPABASE_URL: 'https://db.test',
    SUPABASE_SERVICE_ROLE_KEY: 'test',
    IMPORTS: {
      async sendBatch(batch: { body: { jobId: string } }[]) {
        messages.push(...batch.map((m) => m.body.jobId));
      },
    },
  };
  let failStorage = true;
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const pathname = new URL(input).pathname;
    if (pathname.startsWith('/rest/v1/rpc/')) {
      const result = await s.rpc(pathname.slice('/rest/v1/rpc/'.length), JSON.parse(String(init.body)));
      return Response.json(result ?? null);
    }
    assert.equal(pathname, '/storage/v1/object/cs-text-originals/' + s.botId + '/' + job + '/original');
    return failStorage ? Response.json({}, { status: 503 }) : new Response(raw);
  });
  await importWorker.scheduled({}, env);
  assert.ok(messages.includes(job));
  const result: string[] = [];
  const message = {
    body: { jobId: job },
    ack: () => {
      result.push('ack');
    },
    retry: () => {
      result.push('retry');
    },
  };
  await importWorker.queue({ queue: 'cs-chat-imports', messages: [message] }, env);
  assert.deepEqual(result, ['retry']);
  failStorage = false;
  await importWorker.queue({ queue: 'cs-chat-imports', messages: [message] }, env);
  await importWorker.queue({ queue: 'cs-chat-imports-dlq', messages: [message] }, env);
  assert.deepEqual(result, ['retry', 'ack', 'ack']);
  const row = await local.db.query(
    'select sha256, attempts, state from cs_private.file_imports where id=$1',
    [job],
  );
  assert.deepEqual(row.rows, [
    { sha256: createHash('sha256').update(raw).digest('hex'), attempts: 2, state: 'review' },
  ]);
  assert.equal((await s.call(path + '/' + job + '/publish', actor, { confirmed: true })).status, 200);
  const request = await s.post('集荷の受付は何時までですか？');
  await answerJob(
    request,
    s.rpc,
    async (_, input) => {
      const src = input.sources.find((s) => s.text.includes('15時'))!;
      return { kind: 'answer', text: src.text, cited: [src.id] };
    },
    'mock',
  );
  const [turn] = await s.adminTurns();
  assert.match(turn.answer, /15時/);
  assert.deepEqual(turn.sources.map(citationLabel), [{ title: filename, version: 1, location: '本文' }]);
});

test('DOCXの原本を保存し、レビュー後に公開した版だけが見出し付きで回答に使われる', async () => {
  const s = await setup(),
    filename = '配送先変更手順.docx';
  const raw = await readFixture(filename);
  const path = '/admin/bots/' + s.botId + '/imports';
  const data = {
    requestId: randomUUID(),
    filename,
    title: '配送先変更手順',
    size: raw.length,
    expectedVersion: 0,
    wasPublished: false,
  };
  assert.equal((await s.call(path, actor, { ...data, size: 2 * 1024 * 1024 + 1 })).status, 400);
  assert.equal(
    (await s.call(path, actor, { ...data, requestId: randomUUID(), size: 2 * 1024 * 1024 })).status,
    200,
  );
  assert.equal(
    (await s.call(path, actor, { ...data, filename: '受付.txt', size: 256 * 1024 + 1 })).status,
    400,
  );
  const draft = await (await s.call(path, actor, data)).json();
  const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  assert.equal(
    (
      await s.storage.handle(
        new Request(draft.uploadUrl, {
          method: 'PUT',
          headers: { 'content-type': mime },
          body: new Uint8Array(raw),
        }),
      )
    ).status,
    201,
  );
  const importPath = path + '/' + draft.id;
  assert.equal((await s.call(importPath + '/ingest', actor, {})).status, 202);
  await ingest(draft.id, s.rpc, s.storage);
  const preview = await (await s.call(importPath, actor)).json();
  assert.equal(preview.status, 'review');
  assert.deepEqual(
    preview.sections.map((v: { location: string }) => v.location),
    ['本文', '発送前の変更', '発送後の問い合わせ', 'フッター'],
  );
  const before = await s.post('発送前の変更は？');
  const pending = await s.rpc<Claim>('cs_claim', { job: before });
  assert.ok(!pending.sources.some((v) => v.title === data.title));
  await s.rpc('cs_complete', {
    job: before,
    token: pending.token,
    body: 'まだ未公開です。',
    cited: [],
    route: {},
  });
  assert.equal((await s.call(importPath + '/publish', actor, { confirmed: true })).status, 200);
  const job = await s.post('発送前に配送先を変える手順は？');
  await answerJob(
    job,
    s.rpc,
    async (_, input) => {
      const src = input.sources.find((v) => v.location === '発送前の変更');
      assert.ok(src);
      return { kind: 'answer', text: src.text, cited: [src.id] };
    },
    'mock',
  );
  const last = (await s.adminTurns()).at(-1);
  assert.match(last.answer, /注文履歴[\s\S]*新しい住所[\s\S]*保存/);
  assert.deepEqual(last.sources.map(citationLabel), [{ title: data.title, version: 1, location: '発送前の変更' }]);
  assert.equal((await s.call(importPath + '/original', other, {})).status, 404);
  const { url } = await (await s.call(importPath + '/original', actor, {})).json();
  assert.deepEqual(Buffer.from(await (await s.storage.handle(new Request(url))).arrayBuffer()), raw);
});


test('ExcelのDBプレビューはシート名だけを保持し、無料デモも公開中の原本を照合する', async () => {
  const s = await setup();
  const file = await uploadFixture(s, '保管料.xlsx', '倉庫料金表');
  assert.deepEqual(file.draft.sections, [{ location: '保管料', text: '回答時にExcel原本を参照します。' }]);
  const q = '東倉庫、法人、上限7日の区分の保管料を1箱分教えて';
  const generate: Generate = async (_, input) => (await fixtureLookup(input, s.storage)) ?? { kind: 'insufficient' };
  async function ask(question: string) {
    const job = await s.post(question);
    await answerJob(job, s.rpc, generate, 'fixture');
    return (await s.adminTurns()).at(-1);
  }
  assert.deepEqual((await ask(q)).sources, []);
  const { documentId } = await (await file.publish()).json();
  assert.deepEqual((await local.db.query('select location from cs_private.sections where document_id=$1', [documentId])).rows,
    [{ location: '保管料' }]);
  const first = await ask(q);
  assert.match(first.answer, /640円／箱/);
  assert.deepEqual(first.sources.map(citationLabel), [
    { title: '倉庫料金表', version: 1, location: '保管料 3行目（A3:D3）' },
  ]);
  const missing = await ask('東倉庫で上限7日の保管料は？');
  assert.match(missing.answer, /契約区分.*教えて/);
  assert.deepEqual(missing.sources, []);
  assert.doesNotMatch(missing.answer, /640|900/);
  const detail = await ask('個人です。');
  assert.match(detail.answer, /900円／箱/);
  assert.match(detail.sources[0].location, /A4:D4/);
  assert.match((await ask('法人、東倉庫で8日間保管した場合の保管料は？')).answer, /980円／箱/);
  assert.match((await ask('法人、東倉庫、上限8日の保管料は？')).answer, /条件に合う料金は見つかりません/);
  const job = await s.post(q);
  await answerJob(job, s.rpc, async (model, input, usage) => {
    const src = input.sources.find(src => src.workbook);
    assert.equal(src?.text, '');
    const result = await generate(model, input, usage);
    assert.equal((await s.call('/admin/bots/' + s.botId + '/documents/' + documentId + '/stop', actor, {
      expectedVersion: 1,
    })).status, 200);
    return result;
  }, 'fixture');
  assert.equal((await s.adminTurns()).at(-1).status, 'pending');
  await answerJob(job, s.rpc, generate, 'fixture');
  assert.deepEqual((await s.adminTurns()).at(-1).sources, []);
});

async function uploadFixture(
  s: Awaited<ReturnType<typeof setup>>,
  filename: string,
  title: string,
  documentId?: string,
  version = 0,
  readers?: Readers,
  input?: Uint8Array,
  wasPublished = !!documentId,
) {
  const path = '/admin/bots/' + s.botId + '/imports';
  const bytes = input ?? await readFixture(filename);
  const requestId = randomUUID();
  const reservation = await s.call(path, actor, {
    requestId,
    filename,
    title,
    size: bytes.length,
    documentId,
    expectedVersion: version,
    wasPublished,
  });
  assert.equal(reservation.status, 200);
  const { uploadUrl } = await reservation.json();
  assert.equal(
    (
      await s.storage.handle(
        new Request(uploadUrl, {
          method: 'PUT',
          headers: { 'content-type': originalFormat(filename)!.mime },
          body: new Uint8Array(bytes),
        }),
      )
    ).status,
    201,
  );
  const item = path + '/' + requestId;
  assert.equal((await s.call(item + '/ingest', actor, {})).status, 202);
  await ingest(requestId, s.rpc, s.storage, readers);
  const draft = await (await s.call(item, actor)).json();

  return {
    item,
    id: requestId,
    draft,
    publish: (notes?: unknown) => s.call(item + '/publish', actor, { confirmed: true, notes }),
  };
}

test('B12: 直接入力と各ファイル形式の受付はバイト上限を含み、1バイト超過を拒否する', async () => {
  const s = await setup();
  const text = '界'.repeat(87381) + 'A';
  assert.equal(Buffer.byteLength(text), 256 * 1024);
  const direct = (body: string) => s.call(s.documents, actor, { title: '受付条件', text: body, publish: true });
  assert.equal((await direct(text)).status, 201);
  const oversized = await direct(text + 'A');
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: 'document_text_too_large' });

  const path = '/admin/bots/' + s.botId + '/imports';
  for (const ext of ['txt', 'md', 'docx', 'xlsx', 'pdf', 'png', 'jpg', 'jpeg', 'webp']) {
    const filename = '案内.' + ext;
    const limit = ['txt', 'md'].includes(ext) ? 256 * 1024 : 2 * 1024 * 1024;
    const reserve = (size: number) => s.call(path, actor, { requestId: randomUUID(), title: '案内', filename,
      size, expectedVersion: 0, wasPublished: false });
    const accepted = await reserve(limit);
    assert.equal(accepted.status, 200, filename);
    assert.ok((await accepted.json()).uploadUrl);
    const refused = await reserve(limit + 1);
    assert.equal(refused.status, 400, filename);
    assert.deepEqual(await refused.json(), { error: 'invalid_file' });
  }
});

test('B13: 2 MiB・32ページのPDFを公開し、33ページの新版が失敗しても初版の全ページから回答する', async () => {
  const s = await setup();
  const title = '受付条件', filename = '受付条件.pdf';
  const pages = Array.from({ length: 32 }, (_, i) => 'Policy ' + (i + 1));
  const original = Buffer.from(simplePdf(pages)).toString('ascii');
  // Whitespace after the trailer leaves the cross-reference table and its offset intact.
  const padded = original.replace('startxref', ' '.repeat(2 * 1024 * 1024 - original.length) + 'startxref');
  assert.equal(Buffer.byteLength(padded), 2 * 1024 * 1024);
  const first = await uploadFixture(s, filename, title, undefined, 0, {}, Buffer.from(padded, 'ascii'));
  assert.equal(first.draft.status, 'review');
  const published = await first.publish();
  assert.equal(published.status, 200);
  const { documentId } = await published.json();

  const replacement = simplePdf(Array(33).fill('Changed policy'));
  assert.ok(replacement.length < 2 * 1024 * 1024);
  const next = await uploadFixture(s, '改定版.pdf', title, documentId, 1, {}, replacement);
  assert.equal(next.draft.status, 'failed');
  assert.equal(next.draft.error, 'pdf_too_many_pages');
  assert.equal((await next.publish()).status, 409);
  await answerJob(await s.post('最終ページの規定は？'), s.rpc, async (_, input) => {
    const sources = input.sources.filter(source => source.documentId === documentId);
    assert.deepEqual(sources.map(source => source.text), pages);
    const last = sources.at(-1)!;
    return { kind: 'answer', text: last.text, cited: [last.id] };
  }, 'fixed');
  const turn = (await s.adminTurns()).at(-1);
  assert.equal(turn.answer, 'Policy 32');
  assert.deepEqual(turn.sources.map(citationLabel), [{ title, version: 1, location: 'p.32' }]);
});

test('管理画面のファイル詳細は本文を返さず、公開後の回答には抽出結果とExcel原本が渡る', async () => {
  const s = await setup();
  const docs = '/admin/bots/' + s.botId + '/documents/';
  const readers: Readers = {
    image: async () => [{ location: '画面右下 › 変更を保存', locationEn: 'Bottom right › 変更を保存', text: '変更を保存' }],
    pdf: async () => new Map([[2, '北海道・法人の離島加算は300円です。']]),
  };
  const files = ['配送先変更手順.docx', '送料表_v1.pdf', '通知設定.png', '集荷受付.txt', '支払方法.md', '窓口別配送料.xlsx'];
  for (const filename of files) {
    const file = await uploadFixture(s, filename, filename, undefined, 0, readers);
    const draft = await (await s.call(file.item + '?view=summary', actor)).json();
    assert.equal(draft.status, 'review');
    assert.equal(draft.filename, filename);
    const {documentId} = await (await file.publish()).json();
    const detail = await (await s.call(docs + documentId + '?view=summary', actor)).json();
    assert.equal(detail.importId, file.id);
    assert.equal(detail.filename, filename);
    for (const item of [draft, detail]) {
      assert.ok(!('sections' in item) && !('text' in item));
      assert.deepEqual(item.sheetNames, filename.endsWith('.xlsx') ? ['窓口案内', '地域加算'] : undefined);
    }
    assert.equal((await s.call(file.item + '?view=summary', other)).status, 404);
    assert.equal((await s.call(docs + documentId + '?view=summary', other)).status, 404);
  }
  const direct = await (await s.call(docs + s.published.documentId + '?view=summary', actor)).json();
  assert.equal(direct.text, s.publication.text);
  assert.ok(direct.sections.length);
  assert.ok(!('filename' in direct));
  await answerJob(await s.post(), s.rpc, async (_, input) => {
    for (const title of files) {
      const parts = input.sources.filter(src => src.title === title);
      if (title.endsWith('.xlsx')) assert.ok(parts[0].workbook);
      else assert.ok(parts.length && parts.every(part => part.text.length > 0));
    }
    const parts = input.sources.filter(src => src.title === '送料表_v1.pdf');
    const note = parts.find(src => src.text.includes('離島加算は300円'))!;
    const image = input.sources.find(src => src.title === '通知設定.png')!;
    return {kind:'answer', text:note.text + '\n' + image.text, cited:[note.id,image.id]};
  }, 'fixture');
  assert.match((await s.turns()).at(-1).answer, /300円/);
  const image = (await s.adminTurns()).at(-1).sources.find((source: { title: string }) => source.title === '通知設定.png');
  assert.equal(sourceLocation('ja', image), '画面右下 › 変更を保存');
  assert.equal(sourceLocation('en', image), 'Bottom right › 変更を保存');
});

test('公開後のファイル名とダウンロード内容は、新版の準備中も表示中の版に一致する', async () => {
  const s = await setup();
  const title = '国内配送料';
  const firstName = '送料表 3月.txt', nextName = '送料表 4月改定.txt';
  const bytes = (text: string) => new TextEncoder().encode(text);
  const first = await uploadFixture(s, firstName, title, undefined, 0, undefined, bytes('初版の料金'));
  const {documentId} = await (await first.publish()).json();
  async function checkOriginal(version: number, id: string, name: string, contents: string) {
    const base = '/admin/bots/' + s.botId;
    const detail = await (await s.call(base + '/documents/' + documentId + '?view=summary', actor)).json();
    assert.deepEqual([detail.title, detail.version, detail.filename, detail.importId], [title, version, name, id]);
    const {url} = await (await s.call(base + '/imports/' + detail.importId + '/original', actor, {})).json();
    const original = await s.storage.handle(new Request(url));
    assert.equal(original.status, 200);
    assert.equal(original.headers.get('content-disposition'), "attachment; filename*=UTF-8''" + encodeURIComponent(name));
    assert.equal(await original.text(), contents);
  }
  const second = await uploadFixture(s, firstName, title, documentId, 1, undefined, bytes('第2版の料金'));
  await checkOriginal(1, first.id, firstName, '初版の料金');
  assert.equal((await second.publish()).status, 200);
  const third = await uploadFixture(s, nextName, title, documentId, 2, undefined, bytes('第3版の料金'));
  assert.equal(third.draft.status, 'review');
  await checkOriginal(2, second.id, firstName, '第2版の料金');
  assert.equal((await third.publish()).status, 200);
  await checkOriginal(3, third.id, nextName, '第3版の料金');
});

test('ファイル再公開は停止直前の版だけを復元し、公開や再公開の再送は後の停止を取り消さない', async () => {
  const s = await setup();
  const title = '集荷締切', docs = '/admin/bots/' + s.botId + '/documents/';
  const upload = (time: string, document?: string, version = 0) =>
    uploadFixture(s, time + '時.txt', title, document, version, undefined, Buffer.from('締切は' + time + '時です。'));
  const first = await upload('15');
  const { documentId } = await (await first.publish()).json();
  const second = await upload('17', documentId, 1);
  assert.equal((await second.publish()).status, 200);
  const third = await upload('19', documentId, 2);
  const detail = docs + documentId;
  const latest = async () => (await s.call(detail + '?view=summary', actor)).json();
  const state = (stopId: string | null) => ({ expectedVersion: 2, expectedStopId: stopId });
  const before = await latest();
  const question = '何時に締め切りますか？';
  let sourceId = '';
  const answer: Generate = async (_, input) => {
    const sources = input.sources.filter(src => src.documentId === documentId);
    assert.equal(sources.length, 1);
    const [source] = sources;
    assert.equal(source.text, '締切は17時です。');
    if (sourceId) assert.equal(source.id, sourceId);
    sourceId = source.id;
    return { kind: 'answer', text: source.text, cited: [source.id] };
  };
  await answerJob(await s.post(question), s.rpc, answer, 'fixture');
  const [past] = await s.adminTurns();
  assert.equal(past.sources[0].version, 2);
  assert.equal((await s.call(detail + '/stop', actor, state(null))).status, 200);
  const paused = await latest();
  assert.equal(paused.published, false);
  assert.ok(paused.stopId);
  const resume = state(paused.stopId);
  const stoppedDraft = await uploadFixture(s, '18時.txt', title, documentId, 2, undefined, Buffer.from('締切は18時です。'), false);
  assert.equal(stoppedDraft.draft.status, 'review');
  assert.equal((await second.publish()).status, 200);
  const job = await s.post(question);
  const waiting = await s.rpc<Claim>('cs_claim', {job});
  assert.ok(waiting.sources.every(src => src.documentId !== documentId));
  assert.equal((await s.call(detail + '/republish', other, resume)).status, 404);
  assert.equal((await s.call(docs + s.published.documentId + '/republish', actor, resume)).status, 409);
  assert.equal((await s.call(detail + '/republish', actor, { ...resume, expectedVersion: 1 })).status, 409);
  assert.equal((await s.call(detail + '/republish', actor, { expectedVersion: 2 })).status, 400);
  assert.equal((await s.call(detail + '/republish', actor, resume)).status, 200);
  assert.deepEqual(await latest(), { ...before, stopId: paused.stopId });
  assert.equal((await (await s.call(third.item, actor)).json()).status, 'review');
  assert.equal(await s.rpc('cs_complete', { job, token: waiting.token, body: '資料なし', cited: [], route: {} }), false);
  await answerJob(job, s.rpc, async (model, input, signal) => {
    assert.equal((await s.call(detail + '/republish', actor, resume)).status, 200);
    return answer(model, input, signal);
  }, 'fixture');
  const [history, restored] = await s.adminTurns();
  assert.deepEqual(history, past);
  assert.deepEqual(restored.sources, past.sources);
  assert.equal((await s.call(detail + '/stop', actor, state(null))).status, 409);
  assert.equal((await s.call(detail + '/stop', actor, resume)).status, 200);
  const stoppedAgain = await latest();
  assert.notEqual(stoppedAgain.stopId, paused.stopId);
  assert.equal((await s.call(detail + '/republish', actor, resume)).status, 409);
  assert.equal((await second.publish()).status, 200);
  assert.equal((await stoppedDraft.publish()).status, 409);
  assert.equal((await latest()).published, false);
  assert.equal((await s.call(detail + '/republish', actor, state(stoppedAgain.stopId))).status, 200);
  assert.equal((await stoppedDraft.publish()).status, 200);
  assert.equal((await third.publish()).status, 409);
  assert.equal((await s.call(detail + '/republish', actor, state(stoppedAgain.stopId))).status, 409);
  assert.equal((await latest()).version, 3);
  assert.equal((await s.call(detail + '/delete', actor, { expectedVersion: 3, wasPublished: true, confirmed: true })).status, 200);
  assert.equal((await s.call(detail + '/republish', actor, resume)).status, 404);
});

test('移行前に公開停止したファイルも同じ原本・版で再公開できる', async () => {
  const previous = await localDatabase('202612080004_published_filename.sql');
  try {
    await previous.db.query('insert into auth.users values ($1)', [actor]);
    const s = await setup(false, previous);
    const file = await uploadFixture(s, '集荷受付.txt', '旧資料');
    const { documentId } = await (await file.publish()).json();
    const detail = '/admin/bots/' + s.botId + '/documents/' + documentId;
    await previous.rpc('cs_stop_direct', { actor, bot: s.botId, document: documentId, expected_revision: 1 });
    const pending = await uploadFixture(s, '改定.txt', '旧資料', documentId, 1, undefined, Buffer.from('改定版'), false);
    await previous.db.exec(await readFile(new URL('../supabase/migrations/202612080005_republish_file.sql', import.meta.url), 'utf8'));
    const stopped = await (await s.call(detail, actor)).json();
    assert.equal(stopped.published, false);
    assert.ok(stopped.stopId);
    const draft = await previous.db.query<{ base_stop_id: string }>(
      'select base_stop_id from cs_private.file_imports where id=$1', [pending.id],
    );
    assert.equal(draft.rows[0].base_stop_id, stopped.stopId);
    assert.equal((await s.call(detail + '/republish', actor, { expectedVersion: 1, expectedStopId: stopped.stopId })).status, 200);
    const restored = await (await s.call(detail, actor)).json();
    assert.deepEqual(restored, { ...stopped, published: true });
    assert.equal(restored.importId, file.id);
    assert.equal((await pending.publish()).status, 200);
  } finally {
    await previous.db.close();
  }
});

test('初回の取り込みを待機中・OCR処理中に取り下げると空の資料と原本を回収し、遅延結果も公開できない', async () => {
  const s = await setup();
  const base = '/admin/bots/' + s.botId + '/imports';
  const filename = '送料表_v1.pdf', bytes = await readFixture(filename);
  const fingerprint = createHash('sha256').update(bytes).digest('hex');
  const keys: string[] = [];
  for (const status of ['uploading', 'queued', 'processing']) {
    const job = randomUUID(), path = base + '/' + job;
    const data = { requestId: job, filename, title: '取込試験', size: bytes.length, expectedVersion: 0, wasPublished: false };
    const { uploadUrl } = await (await s.call(base, actor, data)).json();
    const upload = () => s.storage.handle(new Request(uploadUrl, {
      method: 'PUT', headers: { 'content-type': 'application/pdf' }, body: new Uint8Array(bytes),
    }));
    let token = '';
    if (status !== 'uploading') {
      assert.equal((await upload()).status, 201);
      assert.equal((await s.call(path + '/ingest', actor, {})).status, 202);
    }
    if (status === 'processing') {
      ({ token } = await s.rpc<{token: string}>('cs_take_import', { job }));
      assert.equal(await s.rpc('cs_save_pdf_ocr_batch', { job, token, fingerprint, chunks: { '1': '途中の転記' } }), true);
    }
    assert.equal((await (await s.call(path, actor)).json()).status, status);
    const withdraw = path + '/withdraw', confirmed = { confirmed: true };
    assert.equal((await s.call(withdraw, other, confirmed)).status, 404);
    assert.equal((await s.call(withdraw, s.key, confirmed)).status, 401);
    assert.equal((await s.call(withdraw, actor, {})).status, 400);
    assert.equal((await s.call(withdraw, actor, confirmed)).status, 200);
    assert.equal((await s.call(withdraw, actor, confirmed)).status, 200);
    assert.equal((await s.call(withdraw, other, confirmed)).status, 404);
    if (status === 'uploading') assert.equal((await upload()).status, 201);
    if (token) {
      assert.equal(await s.rpc('cs_save_pdf_ocr_batch', { job, token, fingerprint, chunks: { '2': '遅延分' } }), false);
      await s.rpc('cs_finish_import', { job, token, fingerprint, chunks: [{location:'p.1',text:'遅延'}], failure:null, retryable:false });
    }
    assert.equal(await s.rpc('cs_take_import', { job }), null);
    assert.equal((await s.call(path + '/publish', actor, confirmed)).status, 404);
    assert.equal((await s.call(path + '/original', actor, {})).status, 404);
    assert.equal((await s.call(path, actor)).status, 404);
    assert.deepEqual(await (await s.call(base, actor)).json(), []);
    assert.deepEqual((await local.db.query('select id from cs_private.documents where id=$1', [job])).rows, []);
    assert.equal((await s.call(base, actor, data)).status, 409);
    keys.push(originalKey(s.botId, job));
  }
  await removeRetiredOriginals(s.rpc, s.storage);
  for (const key of keys) await assert.rejects(s.storage.size(key), /original_not_found/);
});

test('未公開の新版を取り下げても、公開版の回答・原本と別の取り込みは維持される', async () => {
  const s = await setup(), title = '集荷の案内';
  const first = await uploadFixture(s, '集荷受付.txt', title);
  const { documentId } = await (await first.publish()).json();
  const current = await uploadFixture(s, '集荷受付.txt', title, documentId, 1, undefined, Buffer.from('集荷は平日17時までです。'));
  assert.equal((await current.publish()).status, 200);
  const failed = await uploadFixture(s, '通知設定.png', title, documentId, 2);
  const candidate = await uploadFixture(s, '集荷受付.txt', title, documentId, 2);
  const otherCandidate = await uploadFixture(s, '支払方法.md', title, documentId, 2);
  assert.equal(failed.draft.status, 'failed');
  assert.equal(candidate.draft.status, 'review');
  const confirmed = { confirmed: true };
  assert.equal((await s.call(failed.item + '/withdraw', actor, confirmed)).status, 200);
  assert.equal((await s.call(candidate.item + '/withdraw', actor, confirmed)).status, 200);
  assert.equal((await candidate.publish()).status, 404);
  assert.equal((await (await s.call(otherCandidate.item, actor)).json()).status, 'review');
  const detail = '/admin/bots/' + s.botId + '/documents/' + documentId;
  const doc = await (await s.call(detail, actor)).json();
  assert.deepEqual([doc.published, doc.version, doc.importId], [true, 2, current.id]);
  await answerJob(await s.post('集荷の締切は？'), s.rpc, async (_, input) => {
    const src = input.sources.find(src => src.documentId === documentId)!;
    assert.equal(src.text, '集荷は平日17時までです。');
    return { kind: 'answer', text: src.text, cited: [src.id] };
  }, 'fixture');
  assert.equal((await s.adminTurns())[0].sources[0].version, 2);
  await removeRetiredOriginals(s.rpc, s.storage);
  assert.ok(await s.storage.size(originalKey(s.botId, current.id)));
  assert.equal((await s.call(detail + '/stop', actor, { expectedVersion: 2 })).status, 200);
  assert.equal((await s.call(otherCandidate.item + '/withdraw', actor, confirmed)).status, 200);
  assert.equal((await (await s.call(detail, actor)).json()).published, false);
});

test('同じ初版候補の取り下げは他の候補を残し、公開が先に確定した取り込みには409を返す', async () => {
  const s = await setup(), confirmed = { confirmed: true };
  const first = await uploadFixture(s, '集荷受付.txt', '集荷');
  const sibling = await uploadFixture(s, '集荷受付.txt', '別候補', first.id, 0, undefined, undefined, false);
  assert.equal((await s.call(first.item + '/withdraw', actor, confirmed)).status, 200);
  assert.equal((await s.call('/admin/bots/' + s.botId + '/imports', actor, {
    requestId: first.id, filename: first.draft.filename, title: first.draft.title, size: first.draft.size,
    expectedVersion: 0, wasPublished: false,
  })).status, 409);
  assert.equal((await first.publish()).status, 404);
  assert.deepEqual(await (await sibling.publish()).json(), { documentId: first.id, version: 1 });
  const conflict = await s.call(sibling.item + '/withdraw', actor, confirmed);
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: 'import_already_published' });
  assert.equal((await s.call(first.item + '/withdraw', actor, confirmed)).status, 200);
  assert.equal((await (await s.call(sibling.item, actor)).json()).status, 'published');
  const newImport = await uploadFixture(s, first.draft.filename, first.draft.title);
  assert.equal((await s.call(first.item + '/withdraw', actor, confirmed)).status, 200);
  assert.equal((await (await s.call(newImport.item, actor)).json()).status, 'review');
});

test('削除した資料の全版と下書きを除外し、生成中の回答は再評価、確定済みの回答と出典は保持する', async () => {
  const s = await setup();
  const first = await uploadFixture(s, '送料表_v1.pdf', '国内配送料', undefined, 0, {
    pdf: async () => new Map([[2, '北海道・法人の離島加算は300円です。']]),
  });
  const { documentId } = await (await first.publish()).json();
  const second = await uploadFixture(s, '送料表_v2.pdf', '国内配送料', documentId, 1, {
    pdf: async () => new Map([[2, '北海道・法人の離島加算は350円です。']]),
  });
  assert.equal((await second.publish()).status, 200);
  const draft = await uploadFixture(s, '配送条件_別紙C.pdf', '国内配送料', documentId, 2);
  const kept = await uploadFixture(s, '集荷受付.txt', '集荷案内');
  assert.equal((await kept.publish()).status, 200);
  const detail = '/admin/bots/' + s.botId + '/documents/' + documentId;
  const remove = detail + '/delete';
  const params = { expectedVersion: 2, wasPublished: true, confirmed: true };
  assert.equal((await s.call(remove, other, params)).status, 404);
  assert.equal((await s.call(remove, s.key, params)).status, 401);
  assert.equal((await s.call(remove, actor, { ...params, confirmed: false })).status, 400);
  assert.equal((await s.call(remove, actor, { ...params, expectedVersion: 1 })).status, 409);
  assert.equal((await s.call(remove, actor, { ...params, wasPublished: false })).status, 409);
  const prior = await s.post('離島への送料は？');
  await answerJob(
    prior,
    s.rpc,
    async (_, c) => {
      const sources = c.sources.filter((src) => src.documentId === documentId);
      assert.equal(sources.length, 2);
      return { kind: 'answer', text: '1,300円です。', cited: sources.map((src) => src.id) };
    },
    'mock',
  );
  const previous = (await s.turns())[0];
  const job = await s.post('同じ条件で2個なら？');
  const stale = await s.rpc<Claim>('cs_claim', { job });
  assert.equal((await s.call(remove, actor, params)).status, 200);
  assert.equal((await s.call(remove, actor, params)).status, 200);
  assert.equal((await s.call(detail, actor)).status, 404);
  assert.equal((await draft.publish()).status, 404);
  assert.equal((await s.call(first.item + '/original', actor, {})).status, 404);
  assert.equal(
    await s.rpc('cs_complete', {
      job,
      token: stale.token,
      body: '2,600円です。',
      cited: [],
      route: {},
    }),
    false,
  );
  await answerJob(
    job,
    s.rpc,
    async (_, c) => {
      assert.ok(!c.sources.some((src) => src.documentId === documentId));
      assert.ok(c.sources.some((src) => src.documentId === s.published.documentId));
      assert.ok(c.history.every((turn) => !turn.answer));
      return { kind: 'insufficient' };
    },
    'mock',
  );
  const [after, current] = await s.turns();
  assert.deepEqual(after, previous);
  assert.doesNotMatch(current.answer, /2,600/);
  const count = await local.db.query<{ n: number }>(
    'select (select count(*) from cs_private.sections where document_id=$1)::int + (select count(*) from cs_private.file_imports where document_id=$1)::int as n',
    [documentId],
  );
  assert.equal(count.rows[0].n, 0);
  const jobs = [first.id, second.id, draft.id];
  const keys = jobs.map((id) => originalKey(s.botId, id));
  // The deletion commits even when storage is unavailable. An expired cleanup lease can be reclaimed.
  await assert.rejects(
    removeRetiredOriginals(s.rpc, {
      remove: async () => {
        throw new Error('unavailable');
      },
    }),
    /unavailable/,
  );
  await local.db.query('update cs_private.retired_imports set next_attempt=now() where bot_id=$1', [
    s.botId,
  ]);
  await removeRetiredOriginals(s.rpc, s.storage);
  for (const key of keys) await assert.rejects(s.storage.size(key), /original_not_found/);
  const replay = await s.call('/admin/bots/' + s.botId + '/imports', actor, {
    requestId: first.id,
    filename: '送料表_v1.pdf',
    size: first.draft.size,
    title: '国内配送料',
    expectedVersion: 0,
    wasPublished: false,
  });
  assert.equal(replay.status, 409);
  assert.equal((await replay.json()).error, 'import_deleted');
  // Simulate a delayed Storage upload via a URL signed before the document disappeared.
  const upload = await s.storage.uploadUrl(keys[2]);
  await s.storage.handle(
    new Request(upload, { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: '遅延' }),
  );
  assert.ok(await s.storage.size(keys[2]));
  await local.db.query('update cs_private.retired_imports set next_attempt=now() where bot_id=$1', [
    s.botId,
  ]);
  await removeRetiredOriginals(s.rpc, s.storage);
  await assert.rejects(s.storage.size(keys[2]), /original_not_found/);
  assert.ok(await s.storage.size(originalKey(s.botId, kept.id)));
  assert.deepEqual(await s.rpc('cs_claim_original_cleanup', { batch: randomUUID() }), []);
});

test('公開停止済みの直接入力資料も一覧から削除できる', async () => {
  const s = await setup();
  const base = '/admin/bots/' + s.botId + '/documents',
    detail = base + '/' + s.published.documentId;
  assert.equal((await s.call(detail + '/stop', actor, { expectedVersion: 1 })).status, 200);
  const params = { expectedVersion: 1, wasPublished: false, confirmed: true };
  assert.equal((await s.call(detail + '/delete', actor, { ...params, wasPublished: true })).status, 409);
  assert.equal((await s.call(detail + '/delete', actor, params)).status, 200);
  assert.deepEqual(await (await s.call(base, actor)).json(), []);
  assert.equal((await s.call(detail, actor)).status, 404);
  const replay = await s.call('/admin/bots/' + s.botId + '/imports', actor, {
    requestId: s.published.documentId,
    filename: '集荷受付.txt',
    title: '別資料',
    size: 10,
    expectedVersion: 0,
    wasPublished: false,
  });
  assert.equal(replay.status, 409);
  assert.deepEqual(await (await s.call(base, actor)).json(), []);
});

test('画像認識を有効にした後、原本を再送せずに再試行し、公開した画像の対象箇所を回答に使える', async () => {
  for (const ext of ['png', 'jpg', 'webp']) {
    const s = await setup();
    const file = await uploadFixture(s, '通知設定.' + ext, '通知設定');
    assert.equal(file.draft.error, 'image_ocr_disabled');
    assert.equal((await file.publish()).status, 409);
    assert.equal((await s.call(file.item + '/ingest', actor, {})).status, 202);
    const sections = [{ location: '通知設定の右下', text: '変更を保存' }];
    await ingest(file.id, s.rpc, s.storage, { image: async () => sections });
    const draft = await (await s.call(file.item, actor)).json();
    assert.equal(draft.status, 'review');
    assert.deepEqual(draft.sections, sections);
    const question = '配送メールを受け取るには、どこを押す？';
    await answerJob(
      await s.post(question),
      s.rpc,
      async (_, input) => {
        assert.ok(!input.sources.some((src) => src.title === '通知設定'));
        return { kind: 'insufficient' };
      },
      'fixture',
    );
    assert.equal((await file.publish()).status, 200);
    await answerJob(
      await s.post(question),
      s.rpc,
      async (_, input) => {
        const src = input.sources.find((src) => src.title === '通知設定')!;
        assert.equal(src.location, sections[0].location);
        return { kind: 'answer', text: src.text, cited: [src.id] };
      },
      'fixture',
    );
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.answer, '変更を保存');
    assert.deepEqual(turn.sources.map(citationLabel), [{ title: '通知設定', version: 1, location: sections[0].location }]);
  }
});

test('画像ページを取得できなかったPDFは公開せず、同じ原本で再試行して公開できる', async () => {
  const s = await setup();
  const file = await uploadFixture(s, '送料表_v1.pdf', '画像付き送料表');
  assert.equal(file.draft.status, 'failed');
  assert.equal(file.draft.error, 'pdf_page_unreadable');
  assert.equal((await file.publish()).status, 409);
  assert.equal((await s.call(file.item + '/ingest', actor, {})).status, 202);
  await ingest(file.id, s.rpc, s.storage, {
    pdf: async () => new Map([[2, '注1 北海道・法人の離島は1個につき300円を加算します。']]),
  });
  assert.equal((await (await s.call(file.item, actor)).json()).status, 'review');
  assert.equal((await file.publish()).status, 200);
});

function shippingAnswer(documentId: string): Generate {
  return async (_, input) => {
    const [table, note] = input.sources.filter(source => source.documentId === documentId);
    const base = /北海道[^\n]*法人[^\d\n]*(\d+)/u.exec(table.text);
    const extra = /北海道・法人：離島では1個につき(\d+)円/u.exec(note.text);
    assert.ok(base && extra);
    return { kind: 'answer', text: '1個' + (Number(base[1]) + Number(extra[1])) + '円です。', cited: [table.id, note.id] };
  };
}

test('脚注の手入力なしでPDFを公開し、未公開・改定中・停止後の版を回答から除外する', async () => {
  const s = await setup();
  const ocr = (yen: number) => async () =>
    new Map([[2, '注1 北海道・法人：離島では1個につき' + yen + '円を加算します。']]);
  async function inspect(inspectSources: (claim: Claim) => Promise<void> | void) {
    const job = await s.post('法人の北海道への配送料はいくら？');
    const claim = await s.rpc<Claim>('cs_claim', { job });
    await inspectSources(claim);
    return s.rpc('cs_complete', { job, token: claim.token, body: '検証用の回答', cited: [], route: {} });
  }
  const v1 = await uploadFixture(s, '送料表_v1.pdf', '国内配送料', undefined, 0, { pdf: ocr(300) });
  await inspect((c) => assert.ok(!c.sources.some((s) => s.title === '国内配送料')));
  assert.equal((await s.call(v1.item + '/publish', other, { confirmed: true })).status, 404);
  // A client with the old form cannot override the imported page.
  const published = await v1.publish([{ row: 1, page: 2, yen: 9999 }]);
  assert.equal(published.status, 200);
  const { documentId } = await published.json();
  assert.equal((await v1.publish()).status, 200);
  await answerJob(await s.post('法人契約で北海道の離島に1個送るといくら？'), s.rpc, shippingAnswer(documentId), 'fixed');
  const answer = (await s.adminTurns()).at(-1);
  assert.equal(answer.answer, '1個1100円です。');
  assert.deepEqual(answer.sources.map((source: { location: string }) => source.location).sort(), ['p.1', 'p.2']);
  assert.ok(answer.sources.every((source: { title: string; version: number }) => source.title === '国内配送料' && source.version === 1));
  const v2 = await uploadFixture(s, '送料表_v2.pdf', '国内配送料', documentId, 1, { pdf: ocr(350) });
  assert.equal(
    await inspect(async (c) => {
      const pages = c.sources.filter((s) => s.title === '国内配送料');
      assert.deepEqual(
        pages.map((s) => s.location),
        ['p.1', 'p.2'],
      );
      assert.match(pages[0].text, /北海道.*法人.*800/);
      assert.match(pages[1].text, /300円/);
      assert.doesNotMatch(pages[1].text, /9999/);
      assert.equal((await v2.publish()).status, 200);
    }),
    false,
  );
  const job = (await s.adminTurns()).at(-1).jobId;
  const fresh = await s.rpc<Claim>('cs_claim', { job });
  const pages = fresh.sources.filter((s) => s.title === '国内配送料');
  assert.ok(pages.every((s) => s.version === 2));
  assert.match(pages[1].text, /350円/);
  await s.rpc('cs_complete', {
    job,
    token: fresh.token,
    body: '改定後',
    cited: pages.map((s) => s.id),
    route: {},
  });
  assert.equal(
    (
      await s.call('/admin/bots/' + s.botId + '/documents/' + documentId + '/stop', actor, {
        expectedVersion: 2,
      })
    ).status,
    200,
  );
  await inspect((c) => assert.ok(!c.sources.some((s) => s.title === '国内配送料')));
});

test('新規の文字PDFは表の外の受付手順と別ページの免除条件を回答に使える', async () => {
  const s = await setup();
  const title = '再処理サービスの受付条件';
  const filename = title + '.pdf';
  const bytes = await readFile(new URL('./fixtures/aws-support-advanced/取込用/' + filename, import.meta.url));
  const file = await uploadFixture(s, filename, title, undefined, 0, undefined, bytes);
  assert.equal((await file.publish()).status, 200);
  await answerJob(await s.post('責任区分と免除承認はどう記録しますか？ 作業承認で免除を決裁できますか？'), s.rpc, async (_, input) => {
    const pages = input.sources.filter(source => source.title === title);
    function quote(term: string) {
      for (const page of pages) {
        const text = page.text.replace(/\s/gu, '');
        const start = text.indexOf(term);
        if (start >= 0) return { text: text.slice(start, text.indexOf('。', start) + 1), source: page.id };
      }
      assert.fail('公開版に記述がありません: ' + term);
    }
    const steps = quote('責任区分と免除承認'), approval = quote('作業承認の有無');
    return { kind: 'answer', text: steps.text + approval.text, cited: [steps.source, approval.source] };
  }, 'fixed');
  const answer = (await s.adminTurns()).at(-1);
  assert.equal(answer.answer, '責任区分と免除承認は別々に記録する。作業承認の有無は免除の決裁を代替しない。');
  assert.deepEqual(answer.sources.map((source: {location: string}) => source.location).sort(), ['p.1', 'p.2']);
});

test('適用先が空欄の別紙も転記を保ち、管理者の確認待ちにせず回答モデルに渡す', async () => {
  const s = await setup();
  const pdf = await uploadFixture(s, '配送条件_別紙C.pdf', '別紙C');
  assert.equal((await pdf.publish()).status, 200);
  const job = await s.post('法人の北海道の離島への配送料はいくら？');
  await answerJob(
    job,
    s.rpc,
    async (_, claim) => {
      const page = claim.sources.find((s) => s.title === '別紙C')!;
      assert.match(page.text, /北海道.*法人.*860/);
      assert.match(page.text, /270\s*円/);
      assert.match(page.text, /対象の契約区分/);
      return {
        kind: 'answer',
        text: '基本送料は860円です。離島加算の対象区分が資料で特定できず、総額は確定できません。',
        cited: [page.id],
      };
    },
    'mock',
  );
  assert.match((await s.turns()).at(-1).answer, /基本送料は860円/);
});


test('全公開資料を順序を固定して取得し、未引用の新規公開でも再生成する', async () => {
  const s = await setup(),
    foreign = await setup();
  await foreign.call(foreign.documents, actor, { title: '非共有', text: '他ボット専用', publish: true });
  for (let n = 1; n <= 5; n++) {
    const r = await s.call(s.documents, actor, {
      title: '案内' + n,
      text: '資料本文' + n,
      publish: true,
    });
    assert.equal(r.status, 201);
  }
  const first = await s.post('支払いはいつ？');
  const initial = await s.rpc<Claim>('cs_claim', { job: first });
  assert.equal(initial.sources.length, 6);
  assert.ok(!initial.sources.some((x) => x.title === '非共有'));
  const source = initial.sources.find((x) => x.title === s.publication.title)!;
  const finish = (job: string, claim: Claim, text: string, cited: string[]) =>
    s.rpc('cs_complete', { job, token: claim.token, body: text, cited, route: {} });
  await finish(first, initial, '翌月20日', [source.id]);
  const job = await s.post('同じ契約の例外は？');
  const second = await s.rpc<Claim>('cs_claim', { job });
  assert.deepEqual(second.sources, initial.sources);
  assert.deepEqual(second.history, [{ question: '支払いはいつ？', answer: '翌月20日' }]);
  await s.call(s.documents, actor, { title: '例外', text: '特別契約には別の期限を適用', publish: true });
  assert.equal(await finish(job, second, '例外はありません', [source.id]), false);
  const fresh = await s.rpc<Claim>('cs_claim', { job });
  assert.equal(fresh.sources.length, 7);
  assert.deepEqual(fresh.history, [{ question: '支払いはいつ？' }]);
  const exception = fresh.sources.find((x) => x.title === '例外')!;
  assert.equal(await finish(job, fresh, exception.text, [source.id, exception.id]), true);
  assert.equal((await s.adminTurns()).at(-1).sources.length, 2);
});

test('全資料の入力上限を超えた場合は省略も再送もせず利用者に理由を示す', async (t) => {
  const s = await setup(),
    job = await s.post();
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 }),
  );
  await answerJob(job, s.rpc, openai('test'), defaultAnswerModel);
  assert.equal(fetch.mock.callCount(), 1);
  const [turn] = await s.turns();
  assert.match(turn.answer, /すべての資料を確認できませんでした/);
  assert.deepEqual(turn.sources, []);
  assert.deepEqual((await s.adminTurns()).at(-1).sources, []);
});

test('実モデル用の入力に表と脚注の両ページを含め、続きの質問で出典付きの2個分を計算する', async (t) => {
  const s = await setup(),
    pdf = await uploadFixture(s, '送料表_v1.pdf', '配送料', undefined, 0, {
      pdf: async () => new Map([[2, '注1 北海道・法人：離島へは1個につき300円を加算（配送条件）。']]),
    });
  assert.equal((await pdf.publish()).status, 200);
  const questions = ['北海道の法人で通常地域なら、1個いくら？', '同じ条件で離島に2個送ると？'];
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const req = JSON.parse(String(init.body)),
      corpus = req.input[1].content[0].text;
    assert.match(corpus, /発送元は共通/);
    assert.match(corpus, /1個につき300円を加算（配送条件）/);
    assert.match(corpus, /翌月20日/);
    const chat = JSON.parse(req.input[2].content);
    assert.equal(chat.question, questions[calls]);
    const second = calls++ === 1;
    if (second)
      assert.deepEqual(chat.history, [{ question: questions[0], answer: '通常地域は800円です。' }]);
    const page1 = corpus.match(/\[(S\d+)\] p\.1/)?.[1];
    const page2 = corpus.match(/\[(S\d+)\] p\.2/)?.[1];
    assert.ok(page1 && page2);
    return Response.json({
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'output_text',
              text: JSON.stringify({
                kind: 'answer',
                text: second
                  ? '離島への送料は (800円＋300円) × 2個 ＝ 2,200円です。'
                  : '通常地域は800円です。',
                cited: [page1, page2],
              }),
            },
          ],
        },
      ],
    });
  });
  for (const question of questions)
    await answerJob(await s.post(question), s.rpc, openai('test'), defaultAnswerModel);
  const turn = (await s.adminTurns()).at(-1);
  assert.match(turn.answer, /2,200円/);
  assert.deepEqual(turn.sources.map((s: { location: string }) => s.location).sort(), ['p.1', 'p.2']);
});

test('C17: 同じ会話の引き継ぎは過去1分に10件まで、拒否した依頼の再送で通知ジョブが1件できる', async () => {
  const s = await setup();
  const settings = '/admin/bots/' + s.botId + '/handoff-settings';
  assert.equal((await s.call(settings, actor, { expectedVersion: 1, email: 'staff@example.test', days: 7 })).status, 200);
  await s.post();
  const submit = (requestId: string, chat = s.chat) => s.call(chat + '/handoffs', s.key,
    { requestId, summary: '個別の確認', replyTo: 'member@example.test', consented: true });
  for (let i = 0; i < 10; i++) assert.equal((await submit(randomUUID())).status, 202);
  const requestId = randomUUID();
  await expectRateLimited(await submit(requestId));
  assert.equal(s.mailJobs.length, 10);
  const { handoffs } = await (await s.call(s.chat, s.key)).json();
  assert.equal(handoffs.length, 10);
  const { conversationId } = await (await s.call('/chat/conversations', s.key, {})).json();
  const otherChat = '/chat/conversations/' + conversationId;
  assert.equal((await s.call(otherChat + '/messages', s.key, { text: '別件です', requestId: randomUUID() })).status, 202);
  assert.equal((await submit(randomUUID(), otherChat)).status, 202);
  await local.db.query("update cs_private.handoffs set accepted_at=now()-interval '1 minute' where id=$1", [handoffs[0].handoffId]);
  const accepted = await submit(requestId);
  assert.equal(accepted.status, 202);
  const receipt = await accepted.json();
  assert.deepEqual(await (await submit(requestId)).json(), receipt);
  const jobs = await local.db.query(`select h.id from cs_private.handoffs h
    join cs_private.handoff_delivery_jobs j on j.handoff_id=h.id where h.request_id=$1`, [requestId]);
  assert.deepEqual(jobs.rows, [{ id: receipt.handoffId }]);
});

test('引き継ぎは所有者・同意・返信先を検証し、同じ確認の再送でも受付と通知ジョブが各1件になる', async () => {
  const s = await setup();
  const base = '/admin/bots/' + s.botId;
  const settings = base + '/handoff-settings', submit = s.chat + '/handoffs';
  const data = { requestId: randomUUID(), summary: '請求金額を個別に確認したい', replyTo: 'member@example.test', consented: true };
  const config = { expectedVersion: 1, email: 'agent@example.test', days: 7 };
  await s.post();
  assert.equal((await s.call(submit, s.key, data)).status, 409);
  assert.equal((await s.call(settings, other, config)).status, 404);
  assert.equal((await s.call(settings, actor, { ...config, days: 0 })).status, 400);
  assert.equal((await s.call(settings, actor, config)).status, 200);
  assert.equal((await s.call(settings, actor, config)).status, 409);
  assert.equal((await s.call(submit, s.key, data, 'another-member')).status, 404);
  for (const invalid of [{ consented: false }, { replyTo: 'a,b@example.test' }, { summary: '  ' }])
    assert.equal((await s.call(submit, s.key, { ...data, ...invalid })).status, 400);
  assert.deepEqual((await (await s.call(base + '/handoffs', actor)).json()).items, []);
  const responses = await Promise.all([s.call(submit, s.key, data), s.call(submit, s.key, data)]);
  assert.deepEqual(responses.map(r => r.status), [202,202]);
  const accepted = await responses[0].json();
  assert.deepEqual(await responses[1].json(), accepted);
  assert.equal(Date.parse(accepted.expiresAt) - Date.parse(accepted.acceptedAt), 7 * 86400000);
  assert.equal((await s.call(submit, s.key, { ...data, summary: '別の内容' })).status, 409);
  await s.call(settings, actor, { ...config, email: '', expectedVersion: 2 });
  assert.deepEqual(await (await s.call(submit, s.key, data)).json(), accepted);
  assert.equal((await s.call(submit, s.key, { ...data, requestId: randomUUID() })).status, 409);
  const read = await (await s.call(s.chat, s.key)).json();
  assert.equal(read.handoffEnabled, false);
  assert.deepEqual(read.handoffs, [{ handoffId: accepted.handoffId, acceptedAt: accepted.acceptedAt, status: 'accepted', deliveryState: 'pending', simulated: false }]);
  assert.ok(!JSON.stringify(read).includes('example.test'));
  const detail = base + '/handoffs/' + accepted.handoffId;
  assert.equal((await s.call(detail, other)).status, 404);
  assert.equal((await s.call(detail, s.key)).status, 401);
  assert.equal((await (await s.call(detail, actor)).json()).replyTo, data.replyTo);
  const jobs = await local.db.query('select recipient from cs_private.handoff_delivery_jobs where handoff_id=$1', [accepted.handoffId]);
  assert.deepEqual(jobs.rows, [{ recipient: config.email }]);
});

async function retentionTest(t: TestContext) {
  // Maintenance covers the whole database. Each case advances only its own data.
  const database = await localDatabase();
  t.after(() => database.db.close());
  await database.db.query('insert into auth.users values ($1)', [actor]);
  const start = Date.parse('2026-12-01T10:00:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  async function at(dayAndTime: string) {
    const instant = Date.parse('2026-12-' + dayAndTime + '+09:00');
    t.mock.timers.setTime(instant);
    const { rows: [clock] } = await database.db.query<{ tx: Date; wall: Date }>('select now() as tx, clock_timestamp() as wall');
    assert.deepEqual([Date.now(), clock.tx.getTime(), clock.wall.getTime()], [instant, instant, instant]);
  }
  await at('01T10:00:00');
  const s = await setup(false, database);
  const base = '/admin/bots/' + s.botId, list = base + '/handoffs';
  assert.equal((await s.call(base + '/handoff-settings', actor,
    { expectedVersion: 1, email: 'staff@example.test', days: 30 })).status, 200);
  async function accept(replyTo: string) {
    const response = await s.call(s.chat + '/handoffs', s.key, {
      requestId: randomUUID(), replyTo, summary: '個別に確認したい', consented: true,
    });
    assert.equal(response.status, 202);
    const receipt = await response.json();
    assert.equal(Date.parse(receipt.acceptedAt), Date.now());
    assert.equal(Date.parse(receipt.expiresAt), Date.now() + 30 * 86400000);
    return receipt.handoffId as string;
  }
  const detail = (id: string) => s.call(list + '/' + id, actor);
  const retry = (id: string, attempt = id) => s.call(list + '/' + id + '/retry-mail', actor, { failedAttemptId: attempt });
  async function stored(id: string) {
    const { rows: [counts] } = await database.db.query(
      `select (select count(*)::int from cs_private.handoffs where id=$1) as receipts,
              (select count(*)::int from cs_private.handoff_delivery_jobs where handoff_id=$1) as jobs,
              (select count(*)::int from cs_private.handoff_mail_attempts where handoff_id=$1) as attempts`, [id]);
    return counts;
  }
  async function assertConversationDeleted() {
    for (const [table, key] of [['conversations', 'id'], ['turns', 'conversation_id']]) {
      assert.deepEqual((await database.db.query('select 1 from cs_private.' + table + ' where ' + key + '=$1', [s.conversationId])).rows, []);
    }
  }
  return { ...s, base, list, at, accept, detail, retry, stored, assertConversationDeleted };
}

test('D03: 再送・料金改定後も受付時点の回答と30日の期限を保つ', async t => {
  const s = await retentionTest(t);
  const title = '国内配送料', question = '法人契約で北海道の離島に1個送るといくら？';
  const readers = (extra: number) => ({ pdf: async () => new Map([[2, '注1 北海道・法人：離島では1個につき' + extra + '円を加算します。']]) });
  const first = await uploadFixture(s, '送料表_v1.pdf', title, undefined, 0, readers(300));
  const { documentId } = await (await first.publish()).json();
  const generate = shippingAnswer(documentId);
  await answerJob(await s.post(question), s.rpc, generate, 'fixed');
  const id = await s.accept('aoi@example.test');
  assert.equal((await s.call(s.chat + '/close', s.key, {})).status, 200);
  await deliverMail(id, s.rpc, mailConfig, async () => ({ state: 'failed', reason: 'provider_rejected' }));
  const revision = await uploadFixture(s, '送料表_v2.pdf', title, documentId, 1, readers(350));
  assert.equal((await revision.publish()).status, 200);
  await s.at('30T10:00:00');
  const again = await s.retry(id);
  assert.equal(again.status, 202);
  await deliverMail((await again.json()).attemptId, s.rpc, mailConfig, async () => ({ state: 'sent', id: 'delivered' }));
  const { conversationId } = await (await s.call('/chat/conversations', s.key, {})).json();
  const path = '/chat/conversations/' + conversationId;
  const next = await s.call(path + '/messages', s.key, { requestId: randomUUID(), text: question });
  await answerJob((await next.json()).jobId, s.rpc, generate, 'fixed');
  assert.equal((await (await s.call(path, s.key)).json()).turns[0].answer, '1個1300円です。');
  await s.at('31T09:59:59');
  const before = await (await s.detail(id)).json();
  assert.equal(before.replyTo, 'aoi@example.test');
  assert.deepEqual(before.mailAttempts.map((a: { state: string }) => a.state), ['sent', 'failed']);
  assert.equal(before.turns[0].answer, '1個1100円です。');
  assert.deepEqual(new Set(before.turns[0].sources.map(citationLabel)), new Set([
    { title, version: 1, location: 'p.1' }, { title, version: 1, location: 'p.2' },
  ]));
  await s.at('31T10:00:00');
  assert.equal((await s.detail(id)).status, 404);
  assert.deepEqual(await s.stored(id), { receipts: 1, jobs: 1, attempts: 2 });
  await s.rpc('cs_maintenance', {});
  assert.deepEqual(await s.stored(id), { receipts: 0, jobs: 0, attempts: 0 });
  await s.assertConversationDeleted();
});

test('D05: 期限の1秒前に再送でき、ちょうどでは削除前でも試行も送信も増えない', async t => {
  const s = await retentionTest(t);
  await s.post();
  const id = await s.accept('aoi@example.test');
  let calls = 0;
  const reject: SendMail = async () => { calls++; return { state: 'failed', reason: 'provider_rejected' }; };
  await deliverMail(id, s.rpc, mailConfig, reject);
  await s.at('31T09:59:59');
  const retry = await s.retry(id);
  assert.equal(retry.status, 202);
  const { attemptId } = await retry.json();
  await deliverMail(attemptId, s.rpc, mailConfig, reject);
  const before = await (await s.detail(id)).json();
  assert.deepEqual(before.mailAttempts.map((a: { state: string }) => a.state), ['failed', 'failed']);
  assert.deepEqual(s.mailJobs, [id, attemptId]);
  assert.equal(calls, 2);
  const counts = await s.stored(id);
  assert.deepEqual(counts, { receipts: 1, jobs: 1, attempts: 2 });
  await s.at('31T10:00:00');
  assert.equal((await s.retry(id, attemptId)).status, 404);
  assert.deepEqual(await s.stored(id), counts);
  assert.deepEqual(s.mailJobs, [id, attemptId]);
  for (const job of await s.rpc<string[]>('cs_mail_due', {})) await deliverMail(job, s.rpc, mailConfig, reject);
  assert.equal(calls, 2);
});

test('D07: 5分差で受け付けた依頼のリンクと配信履歴はそれぞれの期限で失効する', async t => {
  const s = await retentionTest(t);
  await answerJob(await s.post(), s.rpc, model, defaultAnswerModel);
  const turns = await s.adminTurns();
  const a = await s.accept('first@example.test');
  await s.at('01T10:05:00');
  const b = await s.accept('second@example.test');
  assert.notEqual(a, b);
  assert.equal((await s.call(s.chat + '/close', s.key, {})).status, 200);
  assert.equal((await s.call(s.chat + '/handoffs', s.key, { requestId: randomUUID(), replyTo: 'late@example.test',
    summary: '終了後', consented: true })).status, 410);
  await s.at('31T09:59:59');
  await s.rpc('cs_maintenance', {});
  assert.deepEqual((await (await s.call(s.base + '/conversations', actor)).json()).items, []);
  assert.deepEqual((await (await s.call(s.list, actor)).json()).items.map((i: {id: string}) => i.id), [b,a]);
  assert.equal((await (await s.detail(a)).json()).replyTo, 'first@example.test');
  assert.equal((await (await s.detail(b)).json()).replyTo, 'second@example.test');
  await s.at('31T10:00:00');
  assert.equal((await s.detail(a)).status, 404);
  assert.equal((await s.detail(b)).status, 200);
  await s.rpc('cs_maintenance', {});
  assert.deepEqual(await s.stored(a), { receipts: 0, jobs: 0, attempts: 0 });
  assert.deepEqual(await s.stored(b), { receipts: 1, jobs: 1, attempts: 1 });
  const detail = await (await s.detail(b)).json();
  assert.deepEqual(detail.turns, turns);
  const source = detail.turns[0].sources[0];
  assert.equal(source.documentId, s.published.documentId);
  assert.match((await (await s.call(citationPath(s.botId, source), actor)).json()).text, /翌月20日/);
  assert.equal(detail.replyTo, 'second@example.test');
  assert.ok(!JSON.stringify(detail).includes('first@example.test'));
  await s.at('31T10:05:00');
  assert.equal((await s.detail(a)).status, 404);
  assert.equal((await s.detail(b)).status, 404);
  await s.rpc('cs_maintenance', {});
  assert.deepEqual(await s.stored(b), { receipts: 0, jobs: 0, attempts: 0 });
  await s.assertConversationDeleted();
});

test('担当者の提案だけでは依頼は作られず、回答テストの同意は模擬受付になる', async () => {
  const s = await setup();
  const reason = '「校正開始」を選ぶ案内はありますが、404が表示された場合の対処は公開情報で確認できませんでした。';
  for (const [modelText, expected] of [
    [reason, reason],
    [reason + '個別に確認する必要があるため、担当者へ引き継ぎます。', reason + '個別に確認する必要があるためです。'],
    [reason + '担当者に相談してください。', reason],
  ]) {
    const job = await s.post('校正開始を選ぶと404が表示されます。');
    await answerJob(job, s.rpc, async () => ({ kind: 'handoff', text: modelText }), defaultAnswerModel);
    const chat = await (await s.call(s.chat, s.key)).json();
    assert.equal(chat.turns.at(-1).answer, expected);
    assert.equal(chat.handoffEnabled, false);
    assert.equal(chat.handoffSuggested, false);
    assert.deepEqual(chat.handoffs, []);
  }
  const base = '/admin/bots/' + s.botId, testChat = base + '/test-chat/conversations';
  const {conversationId} = await (await s.call(testChat, actor, {})).json();
  const chat = testChat + '/' + conversationId;
  const body = { requestId: randomUUID(), consented: true, replyTo: 'test@example.test', summary: '個別確認' };
  assert.equal((await s.call(chat + '/handoffs', actor, body)).status, 409);
  const simulation = await (await s.call(chat + '/messages', actor, { requestId: randomUUID(), text: '担当者に相談したい' })).json();
  await answerJob(simulation.jobId,s.rpc,async () => ({kind:'handoff',text:'この内容は個別の確認が必要です。'}),'fixed');
  const preview = await (await s.call(chat,actor)).json();
  assert.equal(preview.handoffEnabled,true);
  assert.equal(preview.handoffSuggested,true);
  assert.deepEqual(await (await s.call(chat + '/handoffs', actor, body)).json(), { handoffId: body.requestId, status: 'simulated' });
  assert.deepEqual((await (await s.call(base + '/handoffs', actor)).json()).items, []);
});

test('担当者が返信後に依頼単位で対応済みにでき、二重操作・保存期限・所属の制約を守る', async () => {
  const s = await setup();
  const base = '/admin/bots/' + s.botId;
  const list = base + '/handoffs';
  await s.call(base + '/handoff-settings', actor, { expectedVersion: 1, email: 'staff@example.test', days: 30 });
  await s.post();
  async function accept(summary: string) {
    const res = await s.call(s.chat + '/handoffs', s.key, {
      requestId: randomUUID(), replyTo: 'user@example.test', summary, consented: true,
    });
    assert.equal(res.status, 202);
    return res.json();
  }
  const first = await accept('入金の確認'), second = await accept('契約内容の確認');
  await s.call(s.chat + '/close', s.key, {});
  const detail = list + '/' + first.handoffId, mark = detail + '/handled';
  const { botId: anotherBot } = await (await s.call('/admin/bots', actor, { name: '別窓口' })).json();
  assert.equal((await s.call(mark, other, {})).status, 404);
  assert.equal((await s.call(mark, s.key, {})).status, 401);
  assert.equal((await s.call('/admin/bots/' + anotherBot + '/handoffs/' + first.handoffId + '/handled', actor, {})).status, 404);
  assert.equal((await s.call(mark, actor)).status, 405);
  assert.equal((await s.call(list + '?state=invalid', actor)).status, 400);
  async function ids(query = '') {
    return (await (await s.call(list + query, actor)).json()).items.map((row: { id: string }) => row.id);
  }
  assert.deepEqual(await ids(), [second.handoffId, first.handoffId]);
  assert.deepEqual(await ids('?state=handled'), []);
  assert.equal((await (await s.call(detail, actor)).json()).handledAt, null);
  const results = await Promise.all([s.call(mark, actor, {}), s.call(mark, actor, {})]);
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  const completed = await results[0].json();
  assert.ok(Number.isFinite(Date.parse(completed.handledAt)));
  assert.deepEqual(await results[1].json(), completed);
  assert.deepEqual(await ids(), [second.handoffId]);
  assert.deepEqual(await ids('?state=handled'), [first.handoffId]);
  const saved = await (await s.call(detail, actor)).json();
  assert.equal(saved.handledAt, completed.handledAt);
  assert.equal(saved.expiresAt, first.expiresAt);
  assert.equal(saved.replyTo, 'user@example.test');
  const jobs = await local.db.query('select handoff_id from cs_private.handoff_delivery_jobs where handoff_id=$1', [first.handoffId]);
  assert.deepEqual(jobs.rows, [{ handoff_id: first.handoffId }]);
  await local.db.query('update cs_private.handoffs set expires_at=now() where conversation_id=$1', [s.conversationId]);
  assert.equal((await s.call(mark, actor, {})).status, 404);
  assert.equal((await s.call(list + '/' + second.handoffId + '/handled', actor, {})).status, 404);
  assert.equal((await s.call(detail, actor)).status, 404);
  assert.deepEqual(await ids('?state=handled'), []);
});

test('1,000件の引き継ぎ依頼を対応状況ごとに絞り込み、新しい順に25件ずつ取得する', async () => {
  const s = await setup();
  const list = '/admin/bots/' + s.botId + '/handoffs';
  await local.db.query(`insert into cs_private.handoffs(bot_id,conversation_id,request_id,reply_to,summary,expires_at,handled_at)
    select $1,$2,gen_random_uuid(),'test@example.test',g.n::text,now()+interval '30 days',
      case when g.n%2=0 then now() end from generate_series(1,1000) as g(n) order by g.n`, [s.botId,s.conversationId]);
  for (const state of ['pending','handled']) {
    const summaries: number[] = [];
    let cursor: string | null = null;
    do {
      const url = list + '?state=' + state + (cursor ? '&before=' + cursor : '');
      const response = await s.call(url, actor);
      assert.equal(response.status, 200);
      const page = await response.json();
      assert.equal(page.items.length, 25);
      summaries.push(...page.items.map((row: {summary: string}) => Number(row.summary)));
      assert.ok(summaries.length <= 500);
      cursor = page.next;
    } while (cursor);
    assert.deepEqual(summaries, Array.from({ length: 500 }, (_, index) => (state === 'handled' ? 1000 : 999) - 2 * index));
  }
});

const mailConfig = { sender: 'bot@example.test', adminOrigin: site, scope: 'resend:test' };
test('8件以上前の報告も同じ会話から撤回し、訂正後の手順を依頼詳細と通知に使う', async () => {
  const s = await setup();
  const base = '/admin/bots/' + s.botId;
  await s.call(base + '/handoff-settings', actor, { expectedVersion: 1, email: 'staff@example.test', days: 7 });
  const router = 'ルーターの電源をいったん落として戻しました。';
  const cable = 'ケーブルを交換しました。';
  const app = 'アプリを再起動しました。';
  const filler = '点滅の意味を教えてください。';
  const otherChat = await (await s.call('/chat/conversations', s.key, {}, 'member-b')).json();
  const otherStep = '別の端末でログインしました。';
  const otherJob = await (await s.call('/chat/conversations/' + otherChat.conversationId + '/messages', s.key,
    { text: otherStep, requestId: randomUUID() }, 'member-b')).json();
  await answerJob(otherJob.jobId, s.rpc, model, 'fixture');
  await answerJob(await s.post(router + cable), s.rpc, async () => ({
    kind: 'clarify', text: 'ランプの色は何色ですか？', attemptedSteps: [router, cable],
  }), 'fixture');
  for (let i = 0; i < 8; i++) await answerJob(await s.post(filler), s.rpc, model, 'fixture');
  const correction = await s.post('先ほど電源を入れ直したのはルーターではありません。' + app);
  const next = await s.post('担当者に相談したいです。');
  await answerJob(correction, s.rpc, async (_model, input) => {
    assert.deepEqual(input.history.map(t => t.question), Array(8).fill(filler));
    assert.deepEqual(JSON.parse(modelConversation(input)).priorAttemptedSteps, [router, cable]);
    assert.ok(!('reportTurns' in input));
    // The adapter requests a plan, then the worker supplies a research fallback.
    if (input.requestItemPlan) return { kind: 'research', terms: [] };
    return resolveAnswer({ kind: 'insufficient', attemptedSteps: [app], correctedSteps: [router, otherStep, filler] }, input);
  }, 'fixture', undefined, async () => []);
  await answerJob(next, s.rpc, async (_model, input) => {
    assert.deepEqual(input.priorAttemptedSteps, [cable, app]);
    return { kind: 'handoff', text: '担当者が確認できます。' };
  }, 'fixture');
  const turns = await s.turns();
  assert.deepEqual(turns.at(-2).correctedSteps, [router]);
  const steps = attemptedStepsDraft(turns).text;
  assert.equal(steps, [cable, app].join('\n'));
  const receipt = await (await s.call(s.chat + '/handoffs', s.key, { requestId: randomUUID(), consented: true,
    replyTo: 'visitor@example.test', summary: '点滅の理由を確認したい', attemptedSteps: steps })).json();
  const detail = await (await s.call(base + '/handoffs/' + receipt.handoffId, actor)).json();
  assert.equal(detail.attemptedSteps, steps);
  let mailText = '';
  await deliverMail(receipt.handoffId, s.rpc, mailConfig, async (_id, payload) => {
    mailText = JSON.parse(payload).text;
    return { state: 'sent', id: 'accepted' };
  });
  assert.ok(mailText.includes('試した手順\n' + steps));
  assert.ok(!mailText.includes(router));
});

test('過去の実行報告を下書きし、本人が確定した手順だけを依頼詳細とメールに保存する', async () => {
  const s = await setup();
  const base = '/admin/bots/' + s.botId;
  await s.call(base + '/handoff-settings', actor, { expectedVersion: 1, email: 'staff@example.test', days: 7 });
  const report = '別の端末から入り直しましたが、白い画面のままです。';
  await answerJob(await s.post(report), s.rpc, async () => ({
    kind: 'clarify', text: 'アプリを更新してください。', attemptedSteps: [report, 'アプリを更新しました。'],
  }), 'fixture');
  await s.post('担当者に相談したいです。');
  const draft = attemptedStepsDraft(await s.turns());
  assert.equal(draft.text, report);
  assert.deepEqual(s.mailJobs, []);

  const steps = 'タブレットでログインし直しましたが、白い画面のままです。';
  const form = { requestId: randomUUID(), replyTo: 'visitor@example.test', consented: true,
    summary: '画面の表示を確認してほしい', attemptedSteps: steps };
  const submit = (body: typeof form) => s.call(s.chat + '/handoffs', s.key, body);
  assert.equal((await submit({ ...form, attemptedSteps: 'あ'.repeat(4001) })).status, 400);
  const accepted = await (await submit(form)).json();
  assert.ok(accepted.handoffId);
  assert.deepEqual(await (await submit(form)).json(), accepted);
  assert.equal((await submit({ ...form, attemptedSteps: '' })).status, 409);
  const path = base + '/handoffs/' + accepted.handoffId;
  assert.equal((await (await s.call(path, actor)).json()).attemptedSteps, steps);
  assert.equal((await s.call(path, other)).status, 404);
  let deliveries = 0;
  const send = async (_job: string, payload: string) => {
    deliveries++;
    const { text } = JSON.parse(payload);
    assert.ok(text.includes('試した手順\n' + steps));
    assert.ok(!text.includes(report));
    return { state: 'sent' as const, id: 'accepted' };
  };
  await deliverMail(accepted.handoffId, s.rpc, mailConfig, send);
  await deliverMail(accepted.handoffId, s.rpc, mailConfig, send);
  assert.equal(deliveries, 1);
});

async function prepareMail(queueOffline = false) {
  const s = await setup(queueOffline);
  const base = '/admin/bots/' + s.botId;
  await s.call(base + '/handoff-settings', actor, { expectedVersion: 1, email: 'staff@example.test', days: 7 });
  await s.post('請求書の内訳を確認できますか？');
  const form = { requestId: randomUUID(), replyTo: 'member@example.test', summary: '請求明細の再表示を試しました。', consented: true };
  const accepted = await (await s.call(s.chat + '/handoffs', s.key, form)).json();
  const id: string = accepted.handoffId;
  assert.ok(id);
  const path = base + '/handoffs/' + id;
  const history = async () => (await (await s.call(path, actor)).json()).mailAttempts;
  const retry = (token: string, attempt = id) => s.call(path + '/retry-mail', token, { failedAttemptId: attempt });
  const review = (outcome: string, evidence: string, attemptId = id, token = actor) =>
    s.call(path + '/reconcile-mail', token, { attemptId, outcome, evidence });
  return { ...s, form, id, path, history, retry, review, accepted };
}

test('メールの受付直後にワーカーが停止しても、同じキーと内容を使い1通だけ確定する', async () => {
  const s = await prepareMail(true);
  assert.deepEqual(s.mailJobs, []);
  assert.ok((await s.rpc<string[]>('cs_mail_due', {})).includes(s.id));
  const submissions = new Map<string, string>();
  let calls = 0;
  const provider = resend('test', async (url, init) => {
    assert.equal(url, 'https://api.resend.com/emails');
    const key = new Headers(init?.headers).get('idempotency-key')!;
    assert.equal(key, s.id);
    const payload = String(init?.body);
    if (submissions.has(key)) assert.equal(payload, submissions.get(key));
    submissions.set(key, payload); calls++;
    return Response.json({ id: 'accepted-once' });
  });
  await assert.rejects(deliverMail(s.id, (name, args) => {
    if (name === 'cs_finish_mail') throw new Error('interrupted');
    return s.rpc(name, args);
  }, mailConfig, provider), /interrupted/);
  assert.equal((await s.history())[0].state, 'checking');
  assert.equal((await s.retry(actor)).status, 409);
  await deliverMail(s.id, s.rpc, mailConfig, provider);
  assert.equal(calls, 1);
  await local.db.query("update cs_private.handoff_mail_attempts set lease_until=now() where id=$1", [s.id]);
  await deliverMail(s.id, s.rpc, { ...mailConfig, scope: 'another-account' }, provider);
  assert.equal(calls, 1);
  await local.db.query("update cs_private.handoff_mail_attempts set next_try=now() where id=$1", [s.id]);
  await deliverMail(s.id, s.rpc, { ...mailConfig, sender: 'new@example.test', adminOrigin: 'https://new.test' }, provider);
  await deliverMail(s.id, s.rpc, mailConfig, provider);
  assert.equal(calls, 2);
  assert.equal(submissions.size, 1);
  const mail = JSON.parse(submissions.get(s.id)!);
  assert.deepEqual(mail.to, ['staff@example.test']);
  assert.deepEqual(mail.tags, [{ name: 'attempt_id', value: s.id }]);
  assert.equal(mail.reply_to, s.form.replyTo);
  for (const value of [s.form.summary, '請求書の内訳を確認できますか？', site + '/admin/?bot=' + s.botId + '&handoff=' + s.id])
    assert.ok(mail.text.includes(value));
  assert.deepEqual((await s.history()).map((a: { state: string }) => a.state), ['sent']);
  assert.equal((await (await s.call(s.chat, s.key)).json()).handoffs[0].deliveryState, 'sent');
});

test('確定したメール失敗のみ再送でき、同時操作でも新しい試行は1件で期限を引き継ぐ', async () => {
  const s = await prepareMail();
  assert.deepEqual(s.mailJobs, [s.id]);
  await s.call(s.chat + '/close', s.key, {});
  const rejected = resend('test', async () => Response.json({ name: 'validation_error' }, { status: 422 }));
  await deliverMail(s.id, s.rpc, mailConfig, rejected);
  assert.equal((await s.history())[0].state, 'failed');
  assert.equal((await s.retry(other)).status, 404);
  assert.equal((await s.retry(s.key)).status, 401);
  const retries = await Promise.all([s.retry(actor), s.retry(actor)]);
  assert.deepEqual(retries.map(r => r.status), [202, 202]);
  const { attemptId } = await retries[0].json();
  assert.notEqual(attemptId, s.id);
  assert.deepEqual(await retries[1].json(), { attemptId });
  const states = async () => (await s.history()).map((a: { state: string }) => a.state);
  assert.deepEqual(await states(), ['pending', 'failed']);
  await deliverMail(attemptId, s.rpc, mailConfig, async () => ({ state: 'sent', id: 'delivered' }));
  assert.deepEqual(await states(), ['sent', 'failed']);
  assert.equal((await (await s.call(s.path, actor)).json()).expiresAt, s.accepted.expiresAt);
  await local.db.query('update cs_private.handoffs set expires_at=now() where id=$1', [s.id]);
  assert.equal((await s.retry(actor)).status, 404);
  await s.rpc('cs_maintenance', {});
  assert.deepEqual((await local.db.query('select id from cs_private.handoff_mail_attempts where handoff_id=$1', [s.id])).rows, []);
});

test('送信前の期限切れ、応答不明時の再送期限、デッドレターの確定失敗を区別する', async () => {
  const s = await prepareMail();
  await s.rpc('cs_mail_dead_letter', { job: s.id });
  const { attemptId } = await (await s.retry(actor)).json();
  const unknown = resend('test', async () => { throw new Error('response lost'); });
  await deliverMail(attemptId, s.rpc, mailConfig, unknown);
  await s.rpc('cs_mail_dead_letter', { job: attemptId });
  assert.equal((await s.history())[0].state, 'checking');
  await local.db.query("update cs_private.handoff_mail_attempts set started_at=now()-interval '24 hours',next_try=now() where id=$1", [attemptId]);
  let calls = 0;
  const count: SendMail = async () => { calls++; return { state: 'sent', id: 'unexpected' }; };
  await deliverMail(attemptId, s.rpc, mailConfig, count);
  assert.ok(!(await s.rpc<string[]>('cs_mail_due', {})).includes(attemptId));
  assert.equal((await s.retry(actor, attemptId)).status, 409);
  const fresh = await prepareMail();
  await local.db.query('update cs_private.handoffs set expires_at=now() where id=$1', [fresh.id]);
  await deliverMail(fresh.id, fresh.rpc, mailConfig, count);
  assert.equal(calls, 0);
});

test('C07: 応答断後に手動照合し、受付済みの1通を履歴に確定する。遅延ワーカーと再操作でも増えない', async () => {
  const s = await prepareMail();
  const ref = 'test-resend-email-id';
  assert.equal((await s.review('accepted',ref)).status,409);
  const submissions: string[] = [];
  let oldLease: unknown;
  await assert.rejects(deliverMail(s.id, (name,args) => {
    if (name === 'cs_finish_mail') {
      oldLease = args.token;
      throw Error('response lost');
    }
    return s.rpc(name,args);
  },mailConfig,async id => { submissions.push(id); return {state:'sent',id:ref}; }), /response lost/);
  assert.equal((await s.review('accepted',ref)).status,409);
  await local.db.query("update cs_private.handoff_mail_attempts set started_at=now()-interval '23 hours 55 minutes' where id=$1",[s.id]);
  assert.equal((await s.history())[0].needsReview,false);
  assert.equal((await s.review('accepted',ref)).status,409); // The worker still owns its last lease.
  await local.db.query('update cs_private.handoff_mail_attempts set lease_until=now() where id=$1',[s.id]);
  await s.call('/admin/bots/' + s.botId + '/handoff-settings',actor,{expectedVersion:2,email:'new@example.test',days:2});
  const detail = await (await s.call(s.path,actor)).json();
  assert.equal(detail.recipient,'staff@example.test');
  assert.equal(detail.mailAttempts[0].needsReview,true);
  assert.ok(detail.mailAttempts[0].startedAt);
  assert.equal((await s.retry(actor)).status,409);
  assert.ok(!(await s.rpc<string[]>('cs_mail_due',{})).includes(s.id));
  for (const [token,code] of [[other,404],[s.key,401]] as const)
    assert.equal((await s.review('accepted',ref,s.id,token)).status,code);
  assert.equal((await s.review('accepted',ref,randomUUID())).status,409);
  for (const [outcome,evidence] of [['unknown',ref],['not_accepted','  '],['accepted','a'.repeat(301)]])
    assert.equal((await s.review(outcome,evidence)).status,400);
  assert.equal((await s.call(s.path+'/handled',actor,{})).status,200);
  assert.equal((await s.history())[0].needsReview,true);
  const records = await Promise.all([s.review('accepted',ref),s.review('accepted',ref)]);
  assert.deepEqual(records.map(r => r.status),[200,200]);
  const [saved] = await s.history();
  assert.equal(saved.state,'sent');
  assert.equal(saved.needsReview,false);
  assert.deepEqual(saved.review,{at:saved.finishedAt,by:actor,evidence:ref});
  assert.ok(saved.finishedAt);
  assert.equal((await s.review('not_accepted','different record')).status,409);
  assert.equal((await s.retry(actor)).status,409);
  await s.rpc('cs_finish_mail',{job:s.id,token:oldLease,outcome:'checking',reference_id:null,reason_code:'response_unknown'});
  await s.rpc('cs_mail_dead_letter',{job:s.id});
  await deliverMail(s.id,s.rpc,mailConfig,async id => { submissions.push(id); return {state:'sent',id:ref}; });
  assert.deepEqual(await s.history(),[saved]);
  assert.deepEqual(submissions,[s.id]);
  assert.deepEqual(s.mailJobs,[s.id]);
  const receipt = (await (await s.call(s.chat,s.key)).json()).handoffs[0];
  assert.equal(receipt.deliveryState,'sent');
  assert.ok(!JSON.stringify(receipt).includes(ref) && !('review' in receipt));
  const after = await (await s.call(s.path,actor)).json();
  assert.ok(after.handledAt);
  assert.equal(after.expiresAt,s.accepted.expiresAt);
  assert.equal(after.acceptedAt,s.accepted.acceptedAt);
});

test('C04: 未受付の手動確定は再送せず、明示した再送だけが新しい試行を作る。保存期限後は照合不可', async () => {
  const s = await prepareMail();
  await deliverMail(s.id,s.rpc,mailConfig,async () => ({state:'checking',reason:'response_unknown'}));
  await local.db.query("update cs_private.handoff_mail_attempts set started_at=now()-interval '24 hours' where id=$1",[s.id]);
  const evidence = '配信サービスの回答番号 support-123';
  assert.equal((await s.review('not_accepted',evidence)).status,200);
  const [failed] = await s.history();
  assert.equal(failed.state,'failed');
  assert.equal(failed.review.evidence,evidence);
  assert.equal(failed.reason,'confirmed_not_accepted');
  assert.deepEqual(s.mailJobs,[s.id]);
  assert.ok(!(await s.rpc<string[]>('cs_mail_due',{})).includes(s.id));
  assert.equal((await s.review('not_accepted',evidence)).status,200);
  assert.deepEqual(await s.history(),[failed]);
  const retries = await Promise.all([s.retry(actor),s.retry(actor)]);
  const {attemptId} = await retries[0].json();
  assert.notEqual(attemptId,s.id);
  assert.deepEqual(await retries[1].json(),{attemptId});
  assert.equal((await s.review('accepted','別記録')).status,409);
  assert.deepEqual((await s.history()).map((a:{state:string}) => a.state),['pending','failed']);
  await deliverMail(attemptId,s.rpc,mailConfig,async () => ({state:'checking',reason:'response_unknown'}));
  await local.db.query("update cs_private.handoff_mail_attempts set started_at=now()-interval '24 hours' where id=$1",[attemptId]);
  await local.db.query('update cs_private.handoffs set expires_at=now() where id=$1',[s.id]);
  assert.equal((await s.review('accepted','late',attemptId)).status,404);
  assert.equal((await s.call(s.path,actor)).status,404);
  await s.rpc('cs_maintenance',{});
  assert.deepEqual((await local.db.query('select review_evidence from cs_private.handoff_mail_attempts where handoff_id=$1',[s.id])).rows,[]);
  const privileges = await local.db.query("select rolname from pg_roles where rolname in ('authenticated','anon','service_role') and has_function_privilege(rolname,'public.cs_reconcile_handoff_mail(uuid,uuid,uuid,uuid,text,text)','execute')");
  assert.deepEqual(privileges.rows,[{rolname:'service_role'}]);
});

test('Mailpitで通知の本文・返信先を受信し、結果を失った後も同じ1通を照合する', { skip: !process.env.MAILPIT_URL }, async () => {
  const origin = process.env.MAILPIT_URL!;
  const send = mailpit(origin);
  const s = await prepareMail();
  const config = { ...mailConfig, scope: 'mailpit' };
  await deliverMail(s.id, s.rpc, config, async (...args) => {
    const result = await send(...args);
    assert.equal(result.state, 'sent');
    throw new Error('lost after acceptance');
  });
  assert.equal((await s.history())[0].state, 'checking');
  await local.db.query('update cs_private.handoff_mail_attempts set next_try=now() where id=$1', [s.id]);
  await deliverMail(s.id, s.rpc, config, send);
  assert.equal((await s.history())[0].state, 'sent');
  const query = new URL('/api/v1/search', origin);
  query.searchParams.set('query', 'message-id:' + s.id + '@cs-chatbot.test');
  const found = await (await fetch(query)).json();
  assert.equal(found.messages.length, 1);
  const received = await (await fetch(new URL('/api/v1/message/' + found.messages[0].ID, origin))).json();
  assert.equal(received.To[0].Address, 'staff@example.test');
  assert.equal(received.ReplyTo[0].Address, s.form.replyTo);
  assert.equal(received.Subject, 'サポート窓口に新しい相談が届きました');
  assert.ok(received.Text.includes(s.form.summary));
  assert.ok(received.Text.includes('請求書の内訳を確認できますか？'));
  assert.ok(received.Text.includes(site + '/admin/?bot=' + s.botId + '&handoff=' + s.id));
});


test('OpusのExcel回答をコードブロックから確定し、不正な最終JSONでは原本を再分析しない', async t => {
  const s = await setup();
  await (await uploadFixture(s, '窓口別配送料.xlsx', '窓口別配送料')).publish();
  await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, { expectedVersion: 1, answerModel: 'claude-opus-5-5' });
  const select = answerEngines({ ANTHROPIC_API_KEY: 'test' }, s.storage);
  const expected = '（780円＋135円）×6箱＝5,490円（税込）です。';
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === 'https://api.anthropic.com/v1/files') return Response.json({ id: 'file_test' });
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    const req = JSON.parse(String(init.body));
    assert.equal(req.model, 'claude-opus-5-5');
    const materials = req.messages[0].content.find((b: { type: string }) => b.type === 'text');
    const source = materials.text.match(/\[(S\d+)\] Excel原本/)[1];
    const answer = JSON.stringify({ kind: 'answer', text: expected, cited: [source], excelCells: [
      { source, sheet: '窓口案内', range: 'A3:C3' }, { source, sheet: '地域加算', range: 'A1002:B1002' },
    ] });
    const final = ++calls === 1 ? answer : answer.slice(0, -1);
    return Response.json({ stop_reason: 'end_turn', content: [
      { type: 'text', text: 'ファイルを確認します。' },
      { type: 'bash_code_execution_tool_result', content: { type: 'bash_code_execution_result', return_code: 0 } },
      { type: 'text', text: ['```json', final, '```'].join('\n') },
    ] });
  });
  const question = '北浜窓口から離島へ6箱送るといくら？';
  for (const count of [1, 2]) {
    const job = await s.post(question);
    await runAnswerJob(job, s.rpc, select);
    await runAnswerJob(job, s.rpc, select);
    assert.equal(calls, count);
    const turn = (await s.adminTurns()).at(-1);
    if (count === 1) {
      assert.equal(turn.answer, expected);
      assert.deepEqual(turn.sources.map(citationLabel), [{ title: '窓口別配送料', version: 1, location: '窓口案内 A3:C3、地域加算 A1002:B1002' }]);
    } else {
      assert.equal(turn.status, 'failed');
      assert.equal(turn.answer, null);
      const { rows } = await local.db.query('select attempts,failure_reason from cs_private.turns where id=$1', [job]);
      assert.deepEqual(rows, [{ attempts: 1, failure_reason: 'invalid_answer_json' }]);
    }
  }
});

test('A13: 回答時の原本の引用セルから3箱の送料を再現し、同額の回答でも誤った行は不合格にする', async t => {
  const s = await setup();
  const title = '窓口別配送料', filename = title + '.xlsx';
  const first = await uploadFixture(s, filename, title);
  const { documentId } = await (await first.publish()).json();
  const question = '北浜窓口から離島へ3箱送る場合の税込送料は？';
  const text = '税込2,745円です。';
  const cases = [
    { office: ['A3:C3'], surcharge: ['A1002:B1002'], passes: true },
    { office: ['C3', 'A3', 'B3'], surcharge: ['B1002', 'A1002'], passes: true },
    { office: ['A3:C3'], surcharge: ['A2:B2'], passes: false },
  ];
  let citations = cases[0];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === 'https://api.openai.com/v1/files') return Response.json({ id: 'file-a13' });
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const body = JSON.parse(String(init.body));
    const corpus: string = body.input[1].content[0].text;
    const source = corpus.match(/\[(S\d+)\] Excel原本/)![1];
    const excelCells = [
      ...citations.office.map(range => ({ source, sheet: '窓口案内', range })),
      ...citations.surcharge.map(range => ({ source, sheet: '地域加算', range })),
    ];
    return Response.json({ status: 'completed', output: [
      { type: 'code_interpreter_call', status: 'completed' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text',
        text: JSON.stringify({ kind: 'answer', text, cited: [source], excelCells }) }] },
    ] });
  });
  const generate = openai('a13-test', '30m', s.storage);
  for (const scenario of cases) {
    citations = scenario;
    await answerJob(await s.post(question), s.rpc, generate, defaultAnswerModel);
  }
  const revision = await uploadFixture(s, '保管料.xlsx', title, documentId, 1);
  assert.equal((await revision.publish()).status, 200);

  const history = await s.adminTurns(), customer = await s.turns();
  assert.equal(history.length, cases.length);
  for (const [i, turn] of history.entries()) {
    assert.equal(turn.answer, text);
    assert.equal(customer[i].answer, text);
    assert.deepEqual(customer[i].sources, []);
    assert.equal(turn.sources.length, 1);
    const [citation] = turn.sources;
    assert.equal(citation.documentId, documentId);
    assert.equal(citation.version, 1);
    const detail = await (await s.call(citationPath(s.botId, citation), actor)).json();
    assert.deepEqual(detail, { importId: first.id, filename });
    const original = await s.call('/admin/bots/' + s.botId + '/imports/' + detail.importId + '/original', actor, {});
    const download = await s.storage.handle(new Request((await original.json()).url));
    assert.equal(download.status, 200);
    const cells = await citedShippingCells(new Uint8Array(await download.arrayBuffer()), citation.location);
    const base = cells.get('窓口案内!C3'), extra = cells.get('地域加算!B1002');
    const supported = cells.get('窓口案内!A3') === '北浜'
      && cells.get('窓口案内!B3') === 'K-7' && cells.get('地域加算!A1002') === 'K-7'
      && base === '780' && extra === '135'
      && turn.answer === '税込' + ((Number(base) + Number(extra)) * 3).toLocaleString('ja-JP') + '円です。';
    assert.equal(supported, cases[i].passes, citation.location);
    if (!cases[i].passes) {
      assert.equal(cells.get('地域加算!A2'), 'R-0002');
      assert.equal(cells.get('地域加算!B2'), '0');
    }
  }
});

test('公開したExcelの原本だけを分析環境に渡し、参照セルを保存し、改定・停止後は旧ファイルを使わない', async t => {
  const s = await setup();
  const complex = '窓口別配送料.xlsx', regular = '保管料.xlsx';
  const first = await uploadFixture(s, complex, '窓口別配送料');
  assert.deepEqual(first.draft.sections.map((p: { location: string }) => p.location), ['窓口案内', '地域加算']);
  const simple = await uploadFixture(s, regular, '保管料');
  await simple.publish();
  const elsewhere = await setup(), foreign = await uploadFixture(elsewhere, complex, '他社のブック');
  await foreign.publish();
  const originals = new Map<string, Buffer>([
    [first.id, await readFixture(complex)],
    [simple.id, await readFixture(regular)],
  ]);
  let uploads: string[] = [], attached: string[] = [];
  let expectedBooks = [simple.id], evidence = simple.id, sheet = '保管料', range = 'A3:D3';
  let stopDuringGeneration: (() => Promise<void>) | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url === 'https://api.openai.com/v1/files') {
      const form = init.body as FormData, file = form.get('file') as File;
      const id = file.name.replace(/\.xlsx$/, '');
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), originals.get(id));
      assert.equal(form.get('expires_after[seconds]'), '3600');
      uploads.push(id);
      return Response.json({ id: 'file-' + id });
    }
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, defaultAnswerModel);
    assert.ok(body.input[0].content.includes(workbookInstructions));
    attached = body.tools.flatMap((tool: { container: { file_ids: string[] } }) => tool.container.file_ids);
    assert.deepEqual([...attached].sort(), expectedBooks.map(id => 'file-' + id).sort());
    const stable = body.input[1].content[0].text as string;
    assert.ok(stable.includes('翌月20日'));  // non-Excel material is still present
    assert.equal(stable.includes('窓口案内'), expectedBooks.includes(first.id));
    assert.equal(stable.includes('地域加算'), expectedBooks.includes(first.id));
    assert.ok(!stable.includes('640円') && !stable.includes('他社のブック'));
    const cited = stable.match(new RegExp('\\[(S\\d+)\\] Excel原本 ' + evidence))![1];
    if (stopDuringGeneration) await stopDuringGeneration();
    return Response.json({ status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '原本を確認します。' }] },
      { type: 'code_interpreter_call', status: 'completed' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify({
        kind: 'answer', text: '資料で確認しました。', cited: [cited], excelCells: [{ source: cited, sheet, range }],
      }) }] },
    ] });
  });
  const generate = openai('mock-original-test', '30m', s.storage);
  async function ask() {
    const job = await s.post('該当する行を確認してください');
    await answerJob(job, s.rpc, generate, defaultAnswerModel);
    return (await s.adminTurns()).at(-1);
  }
  await ask(); // first is still a draft
  assert.deepEqual(uploads, [simple.id]);
  const { documentId } = await (await first.publish()).json();
  expectedBooks.push(first.id); evidence = first.id; sheet = '地域加算'; range = 'A1002:B1002';
  assert.deepEqual((await ask()).sources.map(citationLabel), [{ title: '窓口別配送料', version: 1, location: '地域加算 A1002:B1002' }]);
  assert.deepEqual(uploads, [simple.id, first.id]);
  const revision = await uploadFixture(s, regular, '窓口別配送料', documentId, 1);
  originals.set(revision.id, originals.get(simple.id)!);
  await revision.publish();
  expectedBooks = [simple.id, revision.id]; evidence = revision.id; sheet = '保管料'; range = 'A3:D3';
  assert.deepEqual((await ask()).sources.map(citationLabel), [{ title: '窓口別配送料', version: 2, location: '保管料 A3:D3' }]);
  assert.deepEqual(uploads, [simple.id, first.id, revision.id]);
  const history = (await (await s.call('/admin/bots/' + s.botId + '/conversations/' + s.conversationId, actor)).json()).turns;
  for (const [index, edition, filename, cells] of [
    [1, first, complex, '地域加算 A1002:B1002'], [2, revision, regular, '保管料 A3:D3'],
  ] as const) {
    const cited = history[index].sources[0];
    assert.equal(cited.location, cells);
    const record = await (await s.call(citationPath(s.botId, cited), actor)).json();
    assert.deepEqual(record, { importId: edition.id, filename });
    const { url } = await (await s.call('/admin/bots/' + s.botId + '/imports/' + record.importId + '/original', actor, {})).json();
    const download = await s.storage.handle(new Request(url));
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), await readFixture(filename));
  }
  stopDuringGeneration = async () => {
    const stop = '/admin/bots/' + s.botId + '/documents/' + documentId + '/stop';
    assert.equal((await s.call(stop, actor, { expectedVersion: 2 })).status, 200);
  };
  const interrupted = await ask();
  assert.equal(interrupted.status, 'pending');
  stopDuringGeneration = undefined; expectedBooks = [simple.id]; evidence = simple.id;
  await answerJob(interrupted.jobId, s.rpc, generate, defaultAnswerModel);
  assert.deepEqual(attached, ['file-' + simple.id]);
  assert.equal((await s.adminTurns()).at(-1).sources[0].title, '保管料');
  assert.equal((await s.adminTurns())[1].sources[0].location, '地域加算 A1002:B1002');
});

test('Wordの本文と該当セクションのフッターだけにある例外を公開版から回答し、出典を履歴に残す', async () => {
  const s = await setup();
  const title = '倉庫の集荷案内';
  const file = await uploadFixture(s, '集荷案内.docx', title, undefined, 0, undefined, await warehouseGuide());
  assert.equal((await file.publish()).status, 200);
  const location = 'セクション2 › 西倉庫';
  await answerJob(await s.post('西倉庫の通常と土曜の締切は？'), s.rpc, async (_, input) => {
    const sourceAt = (place: string) => input.sources.find(source => source.title === title && source.location === place)!;
    const body = sourceAt(location), footer = sourceAt(location + ' › フッター');
    return { kind: 'answer', text: body.text + footer.text, cited: [body.id, footer.id] };
  }, 'fixed');
  const turn = (await s.adminTurns()).at(-1);
  assert.equal(turn.answer, '通常の集荷は18時まで。土曜は14時まで。');
  assert.deepEqual(turn.sources.map((source: { location: string }) => sourceLocation('en', source)).sort(),
    ['Section 2 › 西倉庫', 'Section 2 › 西倉庫 › Footer']);
  assert.deepEqual(turn.sources.map(citationLabel).sort((a: {location: string}, b: {location: string}) => a.location.length - b.location.length),
    [location, location + ' › フッター'].map(location => ({ title, version: 1, location })));
});

test('Wordの2枚目の画像認識から再開し、公開後の回答に結合表・入れ子表・図・脚注の出典を残す', async () => {
  const s = await setup();
  const raw = await illustratedWord();
  const title = '図解付き配送料';
  const file = await uploadFixture(s, '図解.docx', title, undefined, 0, undefined, raw);
  assert.equal(file.draft.error, 'image_ocr_disabled');
  assert.equal((await s.call(file.item + '/ingest', actor, {})).status, 202);
  const calls: string[] = [];
  const readers: Readers = { image: async (_bytes, mime) => {
    calls.push(mime);
    if (calls.length === 2) throw new OcrError('image_ocr_unavailable');
    return [{ location: '右上', text: mime === 'image/png' ? '通知ボタン' : '保存ボタン' }];
  } };
  await assert.rejects(ingest(file.id, s.rpc, s.storage, readers), /image_ocr_unavailable/);
  const interrupted = await (await s.call(file.item, actor)).json();
  assert.equal(interrupted.status, 'queued');
  assert.ok(!interrupted.sections?.length);
  assert.equal((await file.publish()).status, 409);
  await ingest(file.id, s.rpc, s.storage, readers);
  assert.deepEqual(calls, ['image/png', 'image/jpeg', 'image/jpeg']);
  const preview = await (await s.call(file.item, actor)).json();
  assert.equal(preview.status, 'review');
  assert.equal(preview.sections.length, 5);
  assert.equal((await local.db.query<{ done: boolean }>(
    'select word_ocr_progress is null as done from cs_private.file_imports where id=$1', [file.id])).rows[0].done, true);
  assert.equal((await file.publish()).status, 200);
  await answerJob(await s.post('離島の追加料金と対象者、保存の場所は？'), s.rpc, async (_, input) => {
    const parts = input.sources.filter(src => src.title === title);
    assert.match(parts[0].text, /1行・1〜2列：適用地域/);
    assert.match(parts[1].text, /追加300円/);
    assert.match(parts[3].text, /法人のみ/);
    assert.match(parts[4].text, /右上：保存ボタン/);
    return { kind: 'answer', text: '法人の離島加算は300円です。右上で保存します。', cited: parts.map(p => p.id) };
  }, 'test');
  const [answer] = await s.adminTurns();
  assert.deepEqual(answer.sources.map((source: { location: string }) => source.location).sort(),
    preview.sections.map((section: { location: string }) => section.location).sort());
});

test('同梱の検証用Wordで結合セル・入れ子表・図・脚注・文末脚注を画像認識なしで抽出できる', async () => {
  const s = await setup();
  const file = await uploadFixture(s, '潮見ロッカー受取延長_検証用.docx', '潮見ロッカーの受取延長ガイド');
  assert.equal(file.draft.status, 'review');
  const text = new Map<string, string>(file.draft.sections.map((p: { location: string; text: string }) =>
    [p.location, p.text]));
  const table = text.get('延長料金と受付条件')!;
  assert.match(table, /1行・2〜3列：受取延長の条件/);
  assert.match(table, /2〜3行・1列：潮見ロッカー/);
  assert.match(table, /17時まで〔脚注1〕/);
  assert.match(table, /3行・3列：〔入れ子表1〕/);
  assert.ok(text.get('延長料金と受付条件 › 入れ子表1')?.includes('| 2日 | 410円 |'));
  assert.match(text.get('延長料金と受付条件 › 脚注1')!, /日本時間.*送信が完了/);
  assert.match(text.get('受付結果の通知')!, /〔図1〕[\s\S]*照会番号〔文末脚注1〕/);
  assert.match(text.get('受付結果の通知 › 図1')!, /受け取る.*右下の「変更を保存」/);
  assert.match(text.get('受付結果の通知 › 文末脚注1')!, /「SL」.*6桁の数字/);
  assert.equal((await file.publish()).status, 200);
});


test('E08: 英語の氏名・住所の後の製品と機能だけを一般検索に渡す', async () => {
  for (const question of [
    "My name's Jane Doe. My address is 42 Sample Street, Exampleville, TX. How do I enable versioning in Amazon S3?",
    'Name:\nJane Doe\nShipping address:\n42 Sample Street\nExampleville, TX\nHow do I enable versioning in Amazon S3?',
    'My shipping address is 42 Sample Street\nExampleville, TX. How do I enable versioning in Amazon S3?',
    'My name is Jane Doe, and I need help with Amazon S3 versioning.',
    'The feature name is Amazon S3 versioning. How can I enable it?',
    "I'm Jane A. Doe. How do I use Amazon S3 versioning?",
    "I'm Dr. Jane Doe. How do I use Amazon S3 versioning?",
    "I'm jane doe. How do I use Amazon S3 versioning?",
    'Hi, Jane Doe here. How do I enable Amazon S3 versioning?',
    'This is Jane Doe. How do I use Amazon S3 versioning?',
    'My name is Jane Doe. Does Amazon S3 support versioning?',
    'Name: Jane Doe\nCan Amazon S3 versioning be disabled?',
    'My name is Jane Doe. Amazon S3 versioning is not working.',
    'My name is Jane Doe. I get an error when I enable Amazon S3 versioning.',
    'My name is Jane Doe and I need help with Amazon S3 versioning.',
    'My name is Jane Doe. I am unable to turn on Amazon S3 versioning.',
    'This is Amazon S3 versioning. How do I configure it?',
    'My address is 42 Sample Street. My question is about Amazon S3 versioning.',
    'My name is Jane Doe. Amazon S3のversioningはどう使うの？',
  ]) {
    // Use a fresh conversation so no earlier question can qualify these terms.
    const sent: { terms: string[]; targets?: string[][] }[] = [];
    const s = await setup(false, local, undefined, async (terms, _start, _deadline, _goal, targets) => {
      sent.push({ terms, targets });
      return [];
    });
    await answerJob(await s.post(question), s.rpc, async (_, input) => resolveAnswer({
      kind: 'research', terms: ['Amazon S3', 'Jane Doe', 'Jane', 'Sample Street'],
      items: [{ label: 'Versioning', terms: ['versioning', 'Doe', 'Exampleville', 'TX'] }],
    }, input), 'fixed', undefined, s.web.search);
    assert.ok(sent.length, question);
    for (const call of sent) assert.deepEqual(call, { terms: ['Amazon S3'], targets: [['versioning']] }, question);
  }
});

test('E08: 過去の発言から氏名の続きを除外してから一般検索に渡す', async () => {
  const sent: { terms: string[]; targets?: string[][] }[] = [];
  const s = await setup(false, local, undefined, async (terms, _start, _deadline, _goal, targets) => {
    sent.push({ terms, targets });
    return [];
  });
  for (const text of ['My name is', 'Jane Doe']) {
    await answerJob(await s.post(text), s.rpc, async () => ({ kind: 'insufficient' }), 'fixed');
  }
  await answerJob(await s.post('How do I enable Amazon S3 versioning?'), s.rpc, async (_, input) => resolveAnswer({
    kind: 'research', terms: ['Amazon S3', 'Jane Doe'], items: [{ label: 'Versioning', terms: ['Doe', 'versioning'] }],
  }, input), 'fixed', undefined, s.web.search);
  assert.ok(sent.length);
  for (const call of sent) assert.deepEqual(call, { terms: ['Amazon S3'], targets: [['versioning']] });
});

test('E08: 氏名欄が直近の履歴から外れても、値だけを検索語に使わない', async () => {
  for (const [label, followups, failedLabel] of [
    ['My name is', 7, false], ['氏名：', 0, false], ['氏名：', 7, true],
  ] as const) {
    const sent: { terms: string[]; targets?: string[][] }[] = [];
    const s = await setup(false, local, undefined, async (terms, _start, _deadline, _goal, targets) => {
      sent.push({ terms, targets });
      return [];
    });
    const context = [label, 'Jane Doe', ...Array.from({ length: followups }, (_, i) => 'Thank you for step ' + (i + 1) + '.')];
    for (const [i, text] of context.entries()) {
      await answerJob(await s.post(text), s.rpc, async () => i === 0 && failedLabel ? {} : { kind: 'insufficient' }, 'fixed');
    }
    // Confirm both the plan filter and the search adapter's independent check.
    const search: SearchPages = async (job, token, terms, start, deadline, goal, targets, ownership, readCitedBodies) => {
      assert.deepEqual(terms, ['Amazon S3']);
      assert.deepEqual(targets, [['versioning']]);
      assert.equal(await s.rpc('cs_web_search_history', { job, token: randomUUID() }), null);
      return s.web.search(job, token, ['Amazon S3', 'Jane Doe'], start, deadline, goal, [['Doe', 'versioning']], ownership, readCitedBodies);
    };
    await answerJob(await s.post('How do I enable Amazon S3 versioning?'), s.rpc, async (_, input) => {
      assert.ok(input.history.length <= 8);
      return resolveAnswer({
        kind: 'research', terms: ['Amazon S3', 'Jane Doe'],
        items: [{ label: 'Versioning', terms: ['Doe', 'versioning'] }],
      }, input);
    }, 'fixed', undefined, search);
    assert.ok(sent.length);
    for (const call of sent) assert.deepEqual(call, { terms: ['Amazon S3'], targets: [['versioning']] }, label);
  }
});

test('E08: 複数の発言に分けた注文番号と住所を一般検索の両方の語から除く', async () => {
  const sent: { terms: string[]; targets?: string[][] }[] = [];
  const search: SearchWeb = async (terms, _start, _deadline, _goal, targets) => {
    sent.push({ terms, targets });
    return [];
  };
  const s = await setup(false, local, undefined, search);
  for (const question of ['注文番号：', 'ExampleAB', 'Shipping address: 42 Sample Street', 'Exampleville, EX.']) {
    await answerJob(await s.post(question), s.rpc, model, 'fixed');
  }
  await answerJob(await s.post('How do I enable Amazon S3 versioning?'), s.rpc, async () => ({
    kind: 'research', terms: ['Amazon S3', 'ExampleAB'],
    items: [{ label: 'Versioning', terms: ['versioning', 'ExampleAB', 'Exampleville'] }],
  }), 'fixed', undefined, s.web.search);
  assert.ok(sent.length > 0);
  for (const call of sent) assert.deepEqual(call, { terms: ['Amazon S3'], targets: [['versioning']] });
});

test('E08: 住所の続きと表記を変えた番号を除外し、明示した製品名で検索する', async () => {
  const sent: { terms: string[]; targets?: string[][] }[] = [];
  const s = await setup(false, local, undefined, async (terms, _start, _deadline, _goal, targets) => {
    sent.push({ terms, targets });
    return [];
  });
  await answerJob(await s.post('Order number:'), s.rpc, model, 'fixed');
  await answerJob(await s.post('Example-AB'), s.rpc, model, 'fixed');
  await answerJob(await s.post('Shipping address: 42 Sample Street'), s.rpc,
    async () => ({ kind: 'clarify', text: 'Which product are you using?' }), 'fixed');
  await answerJob(await s.post('Exampleville'), s.rpc, async () => ({
    kind: 'research', terms: ['Exampleville'],
    items: [{ label: 'Product', terms: ['Exampleville'] }],
  }), 'fixed', undefined, s.web.search);
  assert.deepEqual(sent, []);
  await answerJob(await s.post('Product name: Amazon S3'), s.rpc, model, 'fixed');
  const search: SearchPages = (job, token, terms, start, deadline, goal, targets, ownership, readBodies) => {
    assert.deepEqual(terms, ['Amazon S3']);
    assert.deepEqual(targets, [['versioning']]);
    // The last search boundary must also omit a previously labelled value.
    return s.web.search(job, token, [...terms, 'ExampleAB', 'Exampleville'], start, deadline, goal,
      [['versioning', 'ExampleAB', 'Exampleville']], ownership, readBodies);
  };
  await answerJob(await s.post('For ExampleAB, how do I enable versioning?'), s.rpc, async () => ({
    kind: 'research', terms: ['Amazon S3', 'ExampleAB'],
    items: [{ label: 'Versioning', terms: ['versioning', 'ExampleAB'] }],
  }), 'fixed', undefined, search);
  assert.ok(sent.length > 0);
  for (const call of sent) assert.deepEqual(call, { terms: ['Amazon S3'], targets: [['versioning']] });
});

test('E08: ピリオドのある番号と助詞付きで伝えた番号は断片・再掲とも一般検索に渡さない', async () => {
  const sent: { terms: string[]; targets?: string[][] }[] = [];
  const s = await setup(false, local, undefined, async (terms, _start, _deadline, _goal, targets) => {
    sent.push({ terms, targets });
    return [];
  });
  for (const question of ['Order number BX.7QZ.', '注文番号：CD-8RTで配送状況を確認したいです。']) {
    await answerJob(await s.post(question), s.rpc, model, 'fixed');
  }
  const terms = ['Dropbox', '7QZ', 'BX7QZ', 'CD8RT', '8RT'];
  const focus = ['sync', ...terms.slice(1)];
  const search: SearchPages = (job, token, filtered, start, deadline, goal, targets, ownership, readBodies) => {
    // Check the worker's selection independently of the adapter's check.
    assert.deepEqual(filtered, ['Dropbox']);
    assert.deepEqual(targets, [['sync']]);
    return s.web.search(job, token, terms, start, deadline, goal, [focus], ownership, readBodies);
  };
  await answerJob(await s.post('For BX7QZ and CD8RT (7QZ and 8RT), can Dropbox resume sync?'), s.rpc, async () => ({
    kind: 'research', terms, items: [{ label: 'Sync', terms: focus }],
  }), 'fixed', undefined, search);
  assert.ok(sent.length > 0);
  for (const call of sent) assert.deepEqual(call, { terms: ['Dropbox'], targets: [['sync']] });
});

test('E08: メール欄に値が入力された後は欄名のない製品名を検索できる', async () => {
  for (const questions of [
    ['Email: alex.fixture@example.test', 'Adobe Acrobat'],
    ['メールアドレス：', 'あおい@example.test', 'Adobe Acrobat'],
  ]) {
    const sent: string[][] = [];
    const s = await setup(false, local, undefined, async terms => { sent.push(terms); return []; });
    for (const question of questions.slice(0, -1)) {
      await answerJob(await s.post(question), s.rpc, async () => ({ kind: 'clarify', text: 'Which product are you using?' }), 'fixed');
    }
    const terms = ['Adobe Acrobat', 'alex', 'あおい', 'example.test'];
    await answerJob(await s.post(questions.at(-1)!), s.rpc, async () => ({
      kind: 'research', terms, items: [{ label: 'Product', terms }],
    }), 'fixed', undefined, s.web.search);
    assert.ok(sent.length > 0);
    for (const words of sent) assert.deepEqual(words, ['Adobe Acrobat']);
  }
});

test('E08: 一つの欄の複数番号と日本語の語句に連結した番号を一般検索から除く', async () => {
  for (const first of [
    'Order numbers: BX-7QZ and CD-8RT.',
    'My order IDs are BX-7QZ and CD-8RT.',
    '注文番号はBX-7QZとCD-8RTです。',
    'Order IDs BX-7QZ\n- CD-8RT',
    'Order number: BX-7QZ, correction: CD-8RT.',
    'My order numbers are BX-7QZ (old) and CD-8RT (new).',
    '注文番号：BX-7QZ（旧）、訂正：CD-8RT（新）',
    'Order number: BX-7QZ, correction: CD 8RT.',
    'Order numbers: BX-\n7QZ and CD-8RT.',
    'Order numbers: BX－\r\n  7QZ and CD-8RT.',
    'Order IDs BX-\n7QZ and CD-8RT.',
  ]) {
    const sent: { terms: string[]; targets?: string[][] }[] = [];
    const s = await setup(false, local, undefined, async (terms, _start, _deadline, _goal, targets) => {
      sent.push({ terms, targets });
      return [];
    });
    await answerJob(await s.post(first), s.rpc, model, 'fixed');
    const question = 'BX7QZとCD8RTの同期設定について。Dropboxで7QZの機能を調べてください。';
    const terms = ['BX7QZ', 'CD8RT', 'CD8RTの同期設定', '7QZの機能', 'Dropbox'];
    const search: SearchPages = (job, token, filtered, start, deadline, goal, targets, ownership, readBodies) => {
      assert.deepEqual(filtered, ['Dropbox'], first);
      assert.deepEqual(targets, [['同期設定']], first);
      return s.web.search(job, token, terms, start, deadline, goal, [['同期設定', ...terms.slice(0, 4)]], ownership, readBodies);
    };
    await answerJob(await s.post(question), s.rpc, async () => ({
      kind: 'research', terms, items: [{ label: '同期設定', terms: ['同期設定', ...terms.slice(0, 4)] }],
    }), 'fixed', undefined, search);
    assert.ok(sent.length, first);
    for (const call of sent) assert.deepEqual(call, { terms: ['Dropbox'], targets: [['同期設定']] }, first);
  }
});

test('E06: 英字の長い製品名を含む日本語の質問と、日本語の引用がある英語の質問を区別する', async () => {
  const s = await setup();
  const path = '/admin/bots/' + s.botId + '/chat-settings';
  assert.equal((await s.call(path, actor, { expectedVersion: 1, displayLanguage: 'en', answerLanguage: 'auto' })).status, 200);
  for (const [question, expected] of [
    ['Microsoft Teamsの料金は？', 'ja'], ['ChatGPT Plusとは？', 'ja'], ['Amazon S3の料金は？', 'ja'],
    ['Microsoft Teamsの設定方法', 'ja'], ['What does 「会話が終了しました」 mean?', 'en'],
    ['Microsoft Teamsって何？', 'ja'], ['Microsoft Teamsを使えない（Windows 11）', 'ja'],
    ['Microsoft Teamsの設定方法 (Windows 11)', 'ja'], ['Pleaseの意味は？', 'ja'],
    ['I cannot find 設定の変更方法', 'en'], ['I need help with パスワードの再設定', 'en'],
    ['I need help with お支払い', 'en'],
    ['Microsoft Teams 設定方法', 'ja'], ['Microsoft Teamsにログインできない。Error AADSTS50020', 'ja'],
    ['I lost my パスワード', 'en'], ['My screen shows 住所を入力してください', 'en'],
    ['Error: パスワードが違います. What should I do?', 'en'], ['The button says 会話が終了しました', 'en'],
    ['How do I use Microsoft Teams?', 'en'], ['123', 'en'],
  ]) {
    const job = await s.post(question);
    const result = await local.db.query('select answer_language from cs_private.turns where id=$1', [job]);
    assert.deepEqual(result.rows, [{ answer_language: expected }], question);
    await answerJob(job, s.rpc, async () => ({ kind: 'insufficient' }), 'fixed');
  }
});

test('E06: 引用された画面の文言と質問を区別し、検索語形式や省略された英語の質問を判定する', async () => {
  const s = await setup();
  const path = '/admin/bots/' + s.botId + '/chat-settings';
  assert.equal((await s.call(path, actor, { expectedVersion: 1, displayLanguage: 'en', answerLanguage: 'auto' })).status, 200);
  for (const [question, expected] of [
    ['Microsoft Teams ログイン', 'ja'], ['Microsoft Teams パスワード', 'ja'],
    ['Please sign in again と出るのですが、どうすればいいですか？', 'ja'],
    ['Microsoft Teamsに入れない。Please sign in again と表示されます。', 'ja'],
    ['Unable to find パスワードの再設定', 'en'],
    ['「パスワードが違います」 What does this mean?', 'en'],
    ['“サインインできません。” What should I do?', 'en'],
    ['I am using Microsoft Teams. ログイン方法を教えてください。', 'ja'],
    ['「Access denied」と表示されます。How do I fix this?', 'en'],
    ['What does this error message mean?\nパスワードが違います。', 'en'],
    ['What does this error message mean?\nパスワードを入力してください。', 'en'],
    ['Explain this dialog.\nパスワードが違います。', 'en'],
    ['Explain パスワードの再設定', 'en'],
    ['次の画面の文言を説明してください。\nWhat is your email address?', 'ja'],
    ['Could you explain this error message\nパスワードが違います。', 'en'],
    ['I need help with this error.\nログインに失敗しました。', 'en'],
    ['次のエラーの解決方法を教えてください。\nPlease sign in again.', 'ja'],
    ['Please explain the message below.\nパスワードの有効期限が切れました。', 'en'],
    ['Microsoft Teamsの設定方法は？\nPlease sign in again.', 'ja'],
  ]) {
    const job = await s.post(question);
    await answerJob(job, s.rpc, async (_, input) => {
      assert.equal(input.answerLanguage, expected, question);
      return { kind: 'insufficient' };
    }, 'fixed');
    assert.equal((await s.turns()).at(-1).status, 'answered', question);
  }
});

test('E06: 結びの挨拶と日本語での回答依頼を区別する', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'auto' })).status, 200);
  for (const [question, expected] of [
    ['How can I change my billing address?\nよろしくお願いします。', 'en'],
    ['How can I change my billing address? どうぞよろしくお願いいたします。', 'en'],
    ['How can I change my billing address?\n日本語での説明をお願いします。', 'ja'],
    ['How can I change my billing address?\n日本語でお願いいたします。', 'ja'],
    ['How can I change my billing address?\n日本語での説明をお願い致します。', 'ja'],
    ['How can I fix this?\nThe screen says: 本人確認をお願いいたします。', 'en'],
    ['How can I fix this?\nMessage: 本人確認をお願いいたします。', 'en'],
    ['Can you explain this? Screen: 管理者へのご連絡をお願い致します。', 'en'],
    ['How can I fix this?\nMessage: 本人確認をお願いいたします。\n日本語でお願いいたします。', 'ja'],
    ['次のボタンの意味をお願いいたします。\nWhat is your email address?', 'ja'],
    ['請求先住所の変更方法を教えてください。\nPlease answer in English.', 'en'],
    ['Password reset\nよろしくお願いします。', 'en'],
    ['Change billing address。何卒、宜しくお願いいたします。', 'en'],
    ['請求先住所の変更方法を教えてください。\nよろしくお願いします。', 'ja'],
    ['よろしくお願いします。', 'ja'],
  ]) {
    await answerJob(await s.post(question), s.rpc, async (_, input) => {
      assert.equal(input.answerLanguage, expected, question);
      return { kind: 'insufficient' };
    }, 'fixed');
    assert.equal((await s.turns()).at(-1).status, 'answered', question);
  }
});

test('E06: 改行・複数文・コードを含む表示文言と、その後の依頼を区別する', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'auto' })).status, 200);
  for (const [message, expected] of [
    ['The screen says:\n本人確認をお願いいたします。', 'en'],
    ['The screen says: 本人確認が必要です。確認書類のアップロードをお願いいたします。', 'en'],
    ['Error: E403 本人確認をお願いいたします。', 'en'],
    ['The screen says: IDの再入力をお願いいたします。', 'en'],
    ['The button says: 本人確認をお願いいたします。', 'en'],
    ['The screen says:\n本人確認をお願いいたします。\n日本語で回答をお願いします。', 'ja'],
    ['The screen says: 本人確認が必要です。日本語で回答をお願いします。', 'ja'],
    ['The screen says: 「認証に失敗しました」\n解決するにはどうすればいいですか？', 'ja'],
    ['The dialog reads: "Access denied"\n解決方法を教えてください。', 'ja'],
    ['The dialog says: 本人確認が必要です。回答は日本語でお願いします。', 'ja'],
    ['The dialog says: 本人確認が必要です。できれば日本語で説明をお願いします。', 'ja'],
    ['The screen says:\nアカウントがロックされています。\n管理者に連絡をお願いします。', 'en'],
    ['The dialog says: 新しいバージョンがあります。今すぐ更新しますか？', 'en'],
    ['The dialog says:\n新しいバージョンがあります。\n今すぐ更新しますか？', 'en'],
    ['The screen says: 本人確認が必要です。\n\nパスワードを変える必要があるか、確認をお願いします。', 'ja'],
    ['Message: 認証が必要です。\r\n  \r\nスマートフォンで認証できるか、確認をお願いします。', 'ja'],
    ['Error: E403 本人確認が必要です。どうすればいいですか？', 'ja'],
    ['The screen says: 本人確認が必要です。\n解決方法を教えてください。', 'ja'],
  ]) {
    await answerJob(await s.post('How can I fix this?\n' + message), s.rpc, async (_, input) =>
      ({ kind: 'insufficient', text: input.answerLanguage }), 'fixed');
    const turn = (await s.turns()).at(-1);
    assert.equal(turn.answerLanguage, expected, message);
    assert.equal(turn.answer, expected, message);
  }
});

test('E06: 表示ラベルの後の空行、項目名の引用、ダイアログの確認文を扱う', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'auto' })).status, 200);
  for (const [question, expected] of [
    ['How can I sign in?\nMessage:\n\n今すぐログインしますか？', 'en'],
    ['ログインの手順を教えてください。\nMessage:\n\nDo you want to sign in again?', 'ja'],
    ['What should I do?\nMessage:「新規登録」を押して続行します。今すぐ更新しますか？', 'en'],
    ['ログイン方法を教えてください。\nMessage: Changing the "Display name" updates the profile. Do you want to continue?', 'ja'],
    ['What should I do?\nMessage: 登録情報がありません。\nお手続きを続けてもよろしいでしょうか？', 'en'],
    ['ログインの手順を教えてください。\nError: Your session has expired. What happened?', 'ja'],
    ['What should I do?\nThe login screen shows: アカウントの有効期限が切れています。今すぐ更新しますか？', 'en'],
    ['ログインの方法を教えてください。\n画面表示：\nDo you want to reset your password?', 'ja'],
    ['本人確認の手順を教えてください。\nThe dialog says: Check the recovery details. Is this information correct?', 'ja'],
    ['How do I close this safely?\nThe dialog says: 保存されていない変更があります。保存せずに閉じてもよろしいでしょうか？', 'en'],
    ['What should I do?\nThe login screen shows: 「認証に失敗しました」\n別の端末で試してもよろしいでしょうか？', 'ja'],
  ]) {
    await answerJob(await s.post(question), s.rpc, async (_, input) =>
      ({ kind: 'insufficient', text: input.answerLanguage }), 'fixed');
    const turn = (await s.turns()).at(-1);
    assert.equal(turn.answerLanguage, expected, question);
    assert.equal(turn.answer, expected, question);
  }
});

test('E06: 日本語の依頼の後に貼った英語の画面と、利用者自身の追加質問を区別する', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'auto' })).status, 200);
  for (const [question, expected] of [
    ['解決方法を教えてください。\nMessage:\nWhat is your email address?', 'ja'],
    ['どうすればログインできますか？\nError: Access denied. Can you use a different account?', 'ja'],
    ['どうすればログインできますか？\nError: Access denied.\n\nPlease reply in English.', 'en'],
    ['どうすればログインできますか？\nError: Access denied. How do I fix this?', 'en'],
    ['本人確認の方法を教えてください。\nThe screen says: 本人確認が必要です。\nHow long does verification take?', 'en'],
    ['本人確認の方法を教えてください。 Error: 本人確認が必要です。 Please provide instructions for verifying an account.', 'en'],
    ['How can I fix this?\nError: ログインできません。\nパスワードの再設定が必要ですか？', 'ja'],
    ['How can I fix this?\nError: ログインできません。\nこの場合、職場の管理者に再設定を依頼する必要がありますか？', 'ja'],
    ['ログインするにはどうすればいいですか？\nMessage: Session expired.\nWould you like to sign in again?', 'ja'],
    ['ログインできません。\nMessage:\nDo you want to reset your password?', 'ja'],
    ['ログインできません。\nMessage: Session expired.\nDo you need help?', 'ja'],
    ['操作方法を教えてください。\nMessage: Session expired. Would you like us to send you another code?', 'ja'],
    ['使い方を教えてください。\nMessage: Authentication failed. Unable to sign in.', 'ja'],
    ['ログインするにはどうすればいいですか？\nMessage: Session expired.\nCan you send me a link?', 'en'],
    ['I cannot get past the security screen. What should I do?\nThe dialog says:\nご利用の端末を確認しています。\n本人確認が必要です。\n今すぐ続行しますか？', 'en'],
    ['My account is locked.\nMessage:\nログインできません。', 'en'],
  ]) {
    await answerJob(await s.post(question), s.rpc, async (_, input) =>
      ({ kind: 'insufficient', text: input.answerLanguage }), 'fixed');
    const turn = (await s.turns()).at(-1);
    assert.equal(turn.answerLanguage, expected, question);
    assert.equal(turn.answer, expected, question);
  }
});

test('E06: 空行やダッシュを挟んだ画面文言と英語の操作依頼を区別する', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'auto' })).status, 200);
  for (const [question, expected] of [
    ['次の画面の文言を説明してください。\n\nWhat is your email address?', 'ja'],
    ['次のボタンはどういう意味ですか？\nWhat is your email address?', 'ja'],
    ['What does this dialog mean?\r\n\r\nパスワードを再設定しますか？', 'en'],
    ['Show instructions for パスワードの再設定', 'en'],
    ['新規登録してください – what does this mean?', 'en'],
    ['以下のエラーを説明してください：\n\nWhat is your email address?', 'ja'],
    ['How can I fix the following?\n\nログインできません。どうすればいいですか？', 'en'],
    ['Microsoft Teamsの通知を止めたいです。\nDo not disturb.', 'ja'],
    ["What does 'パスワードが無効ですと表示されます' mean?", 'en'],
    ['What does ‘パスワードが無効ですと表示されます’ mean?', 'en'],
    ["I can't open 設定の変更方法. What does 'パスワードが無効ですと表示されます' mean?", 'en'],
    ["この 'What is your email address?' はどういう意味ですか？", 'ja'],
    ['Hi, what does パスワード再設定 mean?', 'en'],
    ['Thanks, how do I fix パスワードが無効です?', 'en'],
    ['Please provide instructions for this warning.\n今すぐ更新しますか？', 'en'],
    ['Microsoft Teams （ログインできません）', 'ja'],
    ['Microsoft Teams（ログインできない）（Windows 11）', 'ja'],
    ['How do I change a setting? (Windows 11)', 'en'],
  ]) {
    const job = await s.post(question);
    await answerJob(job, s.rpc, async (_, input) => {
      assert.equal(input.answerLanguage, expected, question);
      return { kind: 'insufficient' };
    }, 'fixed');
    assert.equal((await s.turns()).at(-1).answerLanguage, expected, question);
  }
});

test('E06: 括弧外の依頼を優先し、括弧内にしかない障害報告も判定する', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'auto' })).status, 200);
  for (const [question, expected] of [
    ['How can I fix this? (パスワードを再設定しますか？)', 'en'],
    ['How do I get past this screen? （今すぐ更新しますか？）（Windows 11）', 'en'],
    ['How do I get past this screen? （今すぐ更新しますか？（必須））', 'en'],
    ['How do I get past this screen? （今すぐ更新しますか？（必須））.', 'en'],
    ['How can I sign in? (今すぐ更新しますか？（必須）) (Windows 11)', 'en'],
    ['How do I reset my password? （パスワードをリセットしますか？）\nError code: AADSTS50020', 'en'],
    ['How can I sign in? （ログインしますか？（必須））\nエラーコード：AADSTS50020', 'en'],
    ['Please help. （パスワードをリセットしますか？）', 'en'],
    ['設定を開くにはどうすればいいですか？（Do you want to update now?）', 'ja'],
    ['Microsoft Teams（通知が届きません）', 'ja'],
    ['Microsoft Teams（通知が届きません（Windows 11））', 'ja'],
    ['Microsoft Teams（ログインに失敗しました）', 'ja'],
    ['Microsoft Teams（画面が真っ白です）（Windows 11）', 'ja'],
    ['Chrome（エラーが出た）', 'ja'],
    ['Microsoft Teams（エラーが出る）', 'ja'],
    ['Slack（昨日から音が出ません）.', 'ja'],
    ['Open the preference menu (管理者向け)', 'en'],
    ['（ログインできません。どうすればいいですか？）', 'ja'],
  ]) {
    await answerJob(await s.post(question), s.rpc, async (_, input) => {
      assert.equal(input.answerLanguage, expected, question);
      return { kind: 'insufficient' };
    }, 'fixed');
    const turn = (await s.turns()).at(-1);
    assert.equal(turn.answerLanguage, expected, question);
    assert.equal(turn.question, question);
  }
});

test('E06: 診断情報の角括弧で言語が変わらず、受付済みの言語は維持する', async t => {
  const previous = await localDatabase('202612100029_legacy_markdown_body_chunks.sql');
  t.after(() => previous.db.close());
  await previous.db.query('insert into auth.users values ($1)', [actor]);
  const s = await setup(false, previous);
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'auto' })).status, 200);
  const report = 'Microsoft Dynamics Enterprise Professional (画面が開かない)';
  const annotated = report + ' [Error code: E403]';
  const before = await s.post(annotated);
  await previous.db.exec(await readFile(new URL('../supabase/migrations/202612100030_strip_diagnostic_annotations.sql', import.meta.url), 'utf8'));
  const verify = async (job: string, question: string, language: string) => {
    await answerJob(job, s.rpc, async (_, input) => {
      assert.equal(input.answerLanguage, language, question);
      assert.equal(input.question, question);
      return { kind: 'insufficient' };
    }, 'fixed');
    const turn = (await s.turns()).at(-1);
    assert.equal(turn.answerLanguage, language, question);
    assert.equal(turn.question, question);
  };
  await verify(before, annotated, 'en');
  for (const [question, language] of [
    [annotated, 'ja'],
    [report + ' ［エラーコード：E403］ [Screenshot]', 'ja'],
    [report + ' Error code: E403 [Screenshot attached]', 'ja'],
    ['How can I open Settings? (画面が開かない) [Error code: E403]', 'en'],
  ]) {
    await verify(await s.post(question), question, language);
  }
  const described = report + ' [Error code: E403 (Forbidden)]';
  const earlier = await s.post(described);
  await previous.db.exec(await readFile(new URL('../supabase/migrations/202612100032_diagnostic_annotation_details.sql', import.meta.url), 'utf8'));
  await verify(earlier, described, 'en');
  for (const question of [described, report + ' [Error code: E403 - Forbidden]',
    report + ' [Screenshot] Error code: E403 [Screenshot]']) {
    await verify(await s.post(question), question, 'ja');
  }
});

test('E06: 表示言語を変えても回答に失敗した質問の受付時言語を返す', async () => {
  const s = await setup();
  const settings = '/admin/bots/' + s.botId + '/chat-settings';
  assert.equal((await s.call(settings, actor,
    { expectedVersion: 1, displayLanguage: 'ja', answerLanguage: 'en' })).status, 200);
  const job = await s.post('Can I track a parcel?');
  assert.equal((await s.call(settings, actor,
    { expectedVersion: 2, answerLanguage: 'ja' })).status, 200);
  const claim = await s.rpc<Claim>('cs_claim_answer', { job });
  assert.equal(claim.answerLanguage, 'en');
  await s.rpc('cs_fail_answer', { job, token: claim.token, reason: 'invalid_model_result' });
  for (const turns of [await s.turns(), await s.adminTurns()]) {
    assert.equal(turns[0].status, 'failed');
    assert.equal(turns[0].answer, null);
    assert.equal(turns[0].answerLanguage, 'en');
  }
});

test('E06: 言語判定の更新前に受け付けた質問では保存済みの回答言語を使う', async t => {
  const previous = await localDatabase('202612100005_source_locations.sql');
  t.after(() => previous.db.close());
  await previous.db.query('insert into auth.users values ($1)', [actor]);
  const s = await setup(false, previous);
  const path = '/admin/bots/' + s.botId + '/chat-settings';
  assert.equal((await s.call(path, actor, { expectedVersion: 1, answerLanguage: 'auto' })).status, 200);
  const question = 'Microsoft Teams ログイン';
  const old = await s.post(question);
  const migration = '../supabase/migrations/202612100006_quoted_question_language.sql';
  await previous.db.exec(await readFile(new URL(migration, import.meta.url), 'utf8'));
  const fresh = await s.post(question);
  const selected = await previous.db.query('select question,answer_language from cs_private.turns order by position');
  assert.deepEqual(selected.rows, [{ question, answer_language: 'en' }, { question, answer_language: 'ja' }]);
  const languages: (string | undefined)[] = [];
  for (const job of [old, fresh]) await answerJob(job, s.rpc, async (_, input) => {
    languages.push(input.answerLanguage);
    return { kind: 'insufficient' };
  }, 'fixed');
  assert.deepEqual(languages, ['en', 'ja']);
});

test('E06: 貼り付けた文の判定を更新しても受付済みの質問の回答言語と原文を保つ', async t => {
  const previous = await localDatabase('202612100006_quoted_question_language.sql');
  t.after(() => previous.db.close());
  await previous.db.query('insert into auth.users values ($1)', [actor]);
  const s = await setup(false, previous);
  const path = '/admin/bots/' + s.botId + '/chat-settings';
  assert.equal((await s.call(path, actor, { expectedVersion: 1, answerLanguage: 'auto' })).status, 200);
  const question = 'What does this error message mean?\nパスワードが違います。';
  const old = await s.post(question);
  const migration = '../supabase/migrations/202612100007_question_request_language.sql';
  await previous.db.exec(await readFile(new URL(migration, import.meta.url), 'utf8'));
  const fresh = await s.post(question);
  const selected = await previous.db.query('select question,answer_language from cs_private.turns order by position');
  assert.deepEqual(selected.rows, [{ question, answer_language: 'ja' }, { question, answer_language: 'en' }]);
  const languages: (string | undefined)[] = [];
  for (const job of [old, fresh]) await answerJob(job, s.rpc, async (_, input) => {
    languages.push(input.answerLanguage);
    return { kind: 'insufficient' };
  }, 'fixed');
  assert.deepEqual(languages, ['ja', 'en']);
});

for (const [before, migration, question, original = 'ja', updated = 'en'] of [
  ['202612100009_web_search_history.sql', '202612100010_pasted_question_language.sql', 'Explain this dialog.\nパスワードが違います。'],
  ['202612100041_legacy_trimmed_image_sections.sql', '202612100042_displayed_message_context.sql',
    'How can I fix this?\nThe screen says:\n本人確認をお願いいたします。'],
  ['202612100042_displayed_message_context.sql', '202612100043_request_after_display.sql',
    'Can you help me?\nThe screen says: 「認証に失敗しました」\n解決方法を教えてください。', 'en', 'ja'],
  ['202612100043_request_after_display.sql', '202612100044_display_paragraphs.sql',
    'How can I fix this?\nThe screen says: 本人確認が必要です。\n\nパスワードを変える必要があるか、確認をお願いします。', 'en', 'ja'],
  ['202612100044_display_paragraphs.sql', '202612100045_display_requests.sql',
    '本人確認の方法を教えてください。\nThe screen says: 本人確認が必要です。\nHow long does verification take?', 'ja', 'en'],
  ['202612100045_display_requests.sql', '202612100046_display_message_boundaries.sql',
    'How can I sign in?\nMessage:\n\n今すぐログインしますか？', 'ja', 'en'],
]) {
  test('E06: 依頼文の判定を更新しても原文と受付時に選んだ言語を維持する ' + migration, async t => {
    const previous = await localDatabase(before);
    t.after(() => previous.db.close());
    await previous.db.query('insert into auth.users values ($1)', [actor]);
    const s = await setup(false, previous);
    assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, {
      expectedVersion: 1, answerLanguage: 'auto',
    })).status, 200);
    const old = await s.post(question);
    await previous.db.exec(await readFile(new URL('../supabase/migrations/' + migration, import.meta.url), 'utf8'));
    const fresh = await s.post(question);
    const languages: (string | undefined)[] = [];
    for (const job of [old, fresh]) await answerJob(job, s.rpc, async (_, input) => {
      assert.equal(input.question, question);
      languages.push(input.answerLanguage);
      return { kind: 'insufficient' };
    }, 'fixed');
    assert.deepEqual(languages, [original, updated]);
  });
}

test('E06: 英語の部分回答で未確認項目、再試行後の案内も英語を使う', async () => {
  const s = await setup();
  const path = '/admin/bots/' + s.botId + '/chat-settings';
  const primary = 'gpt-6.1-terra', retry = 'gpt-6.2-sol';
  assert.equal((await s.call(path, actor, { expectedVersion: 1, answerLanguage: 'en', answerModel: primary })).status, 200);
  const fact = { item: 1, text: 'Payment is due on the 20th of the following month.', evidence: [{ source: 'S1', quote: '翌月20日' }] };
  const generate: Generate = async (model, input) => {
    assert.equal(input.answerLanguage, 'en');
    if (!input.checkItems) return {
      kind: 'research', items: [{ label: 'Due date' }, { label: 'Invoice status' }, { label: '返金状況' }], findings: [fact],
    };
    if (model === retry) return { kind: 'findings', findings: [
      { ...fact, item: 2, text: 'The invoice lists a payment deadline.' },
    ] };
    return { kind: 'handoff', text: 'A billing agent needs to check the account.' };
  };
  const ask = async () => {
    await runAnswerJob(await s.post('支払期限と請求・返金状況は？'), s.rpc, model => ({ model, generate }));
    const text = (await s.turns()).at(-1).answer;
    assert.ok(text.startsWith(fact.text));
    assert.doesNotMatch(text, /[ぁ-ゖァ-ヺ一-龯]/u);
    assert.match(text, /could not verify item 3/);
    return text;
  };
  assert.match(await ask(), /could not verify “Invoice status”/);
  assert.equal((await s.call(path, actor, { expectedVersion: 2, retryModel: retry })).status, 200);
  assert.match(await ask(), /The invoice lists a payment deadline\.[\s\S]*The remaining items need individual review\./);
});

test('E07: TryとPleaseで始まる案内の実行報告がWorkerとフォームで一致し、撤回後に残らない', async () => {
  for (const [instruction, report] of [
    ['Try restarting the router.', 'I tried it.'], ['Please restart the router.', 'I tried it.'],
    ['Try restarting the router.', "I tried it, but it didn't work."],
    ['Please restart the router.', 'I tried it, but it did not help.'],
    ['Please try restarting the router.', "I tried it, but it didn't work."],
    ['Try restarting the router.', 'I tried it, but I did not succeed.'],
    ['Please restart the router.', "I've tried it."],
    ['Please enable cookies.', 'I tried it.'],
    ['Try disabling the VPN.', 'I tried it.'],
    ['Please unplug the router.', "I tried it. It didn't work."],
    ['Try restarting the router.', "I tried it. It didn't work."],
    ['Please restart the router.', '試しました。'],
    ['ルーターを再起動してください。', 'I tried it.'],
  ]) {
    const s = await setup();
    await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, { expectedVersion: 1, answerLanguage: 'en' });
    await answerJob(await s.post('The connection dropped.'), s.rpc, async () => ({ kind: 'clarify', text: instruction }), 'fixed');
    await answerJob(await s.post(report), s.rpc, async () => ({ kind: 'insufficient', attemptedSteps: [] }), 'fixed');
    const draft = attemptedStepsDraft(await s.turns()).text;
    assert.equal(draft, report === '試しました。' ? '案内「' + instruction + '」への返答「試しました。」'
      : 'Reply “' + report + '” to “' + instruction + '”');
    const correction = await s.post('Correction: I did not perform that step after all.');
    await answerJob(correction, s.rpc, async (_, input) => {
      assert.deepEqual(input.priorAttemptedSteps, [draft]);
      return { kind: 'insufficient', correctedSteps: [draft] };
    }, 'fixed');
    const turns = await s.turns();
    assert.deepEqual(turns.at(-1).correctedSteps, [draft]);
    assert.equal(attemptedStepsDraft(turns).text, '');
    const reports: (string[] | undefined)[] = [];
    await answerJob(await s.post('What should I do next?'), s.rpc, async (_, input) => {
      reports.push(input.priorAttemptedSteps);
      return { kind: 'insufficient' };
    }, 'fixed');
    assert.deepEqual(reports, [undefined]);
  }
});

test('E07: 複数操作を確定後も保持し、聞き直しには撤回した操作を渡さない', async () => {
  const restart = 'I restarted the router';
  const diagnostics = 'ran the diagnostic.';
  const settings = 'I opened Settings';
  for (const [first, second, retained] of [
    [settings, 'restarted the router at 10 a.m. yesterday, but it still failed.', settings],
    [restart, diagnostics, diagnostics],
  ]) {
    const s = await setup();
    const report = first + ' and ' + second;
    const job = await s.post(report);
    assert.equal(attemptedStepsDraft(await s.turns()).text, [first, second].join('\n'));
    await answerJob(job, s.rpc, async () => ({ kind: 'insufficient', attemptedSteps: [report] }), 'fixed');
    assert.deepEqual((await s.turns()).at(-1).attemptedSteps, [report]);
    assert.equal(attemptedStepsDraft(await s.turns()).text, [first, second].join('\n'));
    await answerJob(await s.post('Actually, I did not restart the router.'), s.rpc, async () => ({ kind: 'insufficient' }), 'fixed');
    assert.equal(attemptedStepsDraft(await s.turns()).text, retained);
    await answerJob(await s.post('What should I try next?'), s.rpc, async (_, input) => {
      assert.deepEqual(input.priorAttemptedSteps, [retained]);
      return { kind: 'insufficient' };
    }, 'fixed');
  }
});

test('E07: 旧形式の一括撤回と別の操作の否定を下書きと次の回答の両方に反映する', async () => {
  const s = await setup();
  const first = 'I restarted the router, checked the cable';
  const last = 'ran the diagnostic.';
  const report = first + ', and ' + last;
  await answerJob(await s.post(report), s.rpc, async () => ({ kind: 'insufficient', attemptedSteps: [report] }), 'fixed');
  const job = await s.post('The first two actions were incorrectly reported. Actually, I did not run the diagnostic.');
  const { token } = await s.rpc<Claim>('cs_claim_answer', { job });
  assert.equal(await s.rpc('cs_complete', { job, token, body: 'Thanks for clarifying.', cited: [],
    route: { correctedSteps: [first, last] } }), true);
  const turns = await s.turns();
  assert.deepEqual(turns.at(-1).correctedSteps, [first, last]);
  assert.equal(attemptedStepsDraft(turns).text, '');
  await answerJob(await s.post('What should I try next?'), s.rpc, async (_, input) => {
    assert.equal(input.priorAttemptedSteps, undefined);
    return { kind: 'insufficient' };
  }, 'fixed');
});

test('E07: ボタン名の列挙で別の操作を撤回しない', async () => {
  for (const [report, denial] of [
    ['I opened Settings.', 'Actually, I did not select either Restart Router or Open Settings.'],
    ['I downloaded settings.', 'I did not open either upload options or download settings.'],
  ]) {
    const s = await setup();
    for (const question of [report, denial]) {
      await answerJob(await s.post(question), s.rpc, async () => ({
        kind: 'insufficient', attemptedSteps: question === report ? [report] : [],
      }), 'fixed');
    }
    assert.equal(attemptedStepsDraft(await s.turns()).text, report);
    await answerJob(await s.post('What should I try next?'), s.rpc, async (_, input) => {
      assert.deepEqual(input.priorAttemptedSteps, [report]);
      return { kind: 'insufficient' };
    }, 'fixed');
  }
});

test('E07: 否定に続けて報告した代わりの操作を下書きと回答入力に残す', async () => {
  for (const [correction, expected] of [
    ['I did not check the router, and reset the password instead.', 'reset the password instead.'],
    ['Actually, I did not check the router, and reset the password instead.', 'reset the password instead.'],
    ['I did not check the router and then reset the password.', 'reset the password.'],
    ['Actually, I did not check the router and instead reset my password.', 'reset my password.'],
    ['Actually, I did not check the router but reset my password instead.', 'reset my password instead.'],
    ['I did not check the router, but did reset my password.', 'did reset my password.'],
    ['I did not check the router, but I did update the app.', 'I did update the app.'],
    ['I did not check the router; instead, I restarted my phone.', 'I restarted my phone.'],
    ['I did not check the router and instead, reset my password.', 'reset my password.'],
  ]) {
    const s = await setup();
    for (const report of ['I checked the router.', correction]) {
      await answerJob(await s.post(report), s.rpc, async () => ({ kind: 'insufficient', attemptedSteps: [report] }), 'fixed');
    }
    assert.equal(attemptedStepsDraft(await s.turns()).text, expected);
    await answerJob(await s.post('What should I try next?'), s.rpc, async (_, input) => {
      assert.deepEqual(input.priorAttemptedSteps, [expected]);
      return { kind: 'insufficient' };
    }, 'fixed');
  }
});

test('E07: 時刻を含む旧形式の一括記録を訂正しても、別の操作を下書きと回答入力に残す', async () => {
  for (const [correction, keepCable, target = 'the cable'] of [
    ['Actually, I did not restart the router at 10 AM.', true],
    ['Actually, I did not restart the router at 10 AM, but I did check the cable.', true],
    ['Actually, I did not restart the router at 10 AM or check the cable.', false],
    ['Actually, I did not restart the router at 10 AM or check DNS settings.', false, 'DNS settings'],
    ['Actually, I did not restart the router at 10 AM and did not check the cable.', false],
  ] as const) {
    const s = await setup();
    const group = 'I restarted the router at 10 AM, checked ' + target;
    const report = group + ', and ran the diagnostic.';
    await answerJob(await s.post(report), s.rpc, async () => ({ kind: 'insufficient', attemptedSteps: [report] }), 'fixed');
    const job = await s.post(correction);
    const { token } = await s.rpc<Claim>('cs_claim_answer', { job });
    assert.equal(await s.rpc('cs_complete', { job, token, body: 'Thanks for clarifying.', cited: [],
      route: { correctedSteps: [group] } }), true);
    const expected = [...(keepCable ? ['checked the cable'] : []), 'ran the diagnostic.'];
    assert.equal(attemptedStepsDraft(await s.turns()).text, expected.join('\n'));
    await answerJob(await s.post('What should I try next?'), s.rpc, async (_, input) => {
      assert.deepEqual(input.priorAttemptedSteps, expected);
      return { kind: 'insufficient' };
    }, 'fixed');
  }
});

test('E07: 相談を送信する前に英語の転送・受付完了を表示せず、確認済みの説明は残す', async () => {
  const s = await setup();
  await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, { expectedVersion: 1, answerLanguage: 'en' });
  const fact = 'Your invoice is due next month.';
  for (const [kind, claim] of [
    ['handoff', "I've forwarded your request to support."],
    ['handoff', 'I’ll forward your request to support.'],
    ['handoff', 'Your request has been forwarded to support.'],
    ['handoff', 'We’ve already escalated this to an agent.'],
    ['handoff', 'I have notified our support team.'],
    ['handoff', "I'll put you in touch with a support agent."],
    ['handoff', "I've passed your request to the support team."],
    ['handoff', 'Our support team has been notified.'],
    ['handoff', 'Your request has been forwarded to our billing team.'],
    ['handoff', 'Your request has been forwarded to our customer service team.'],
    ['handoff', 'I’m transferring you to a support agent now.'],
    ['handoff', 'I have notified our technical support team.'],
    ['handoff', 'I will connect you with a human agent.'],
    ['handoff', 'A support ticket has been created for you.'],
    ['handoff', 'Your request has already been forwarded to support.'],
    ['handoff', 'You have been connected to our support team.'],
    ['insufficient', 'Your support ticket has been submitted.'],
    ['answer', 'I have opened a support ticket for you.'],
    ['clarify', 'I will send this to support.'],
  ]) {
    const reason = kind === 'clarify' ? 'Which invoice do you mean?' : fact;
    await answerJob(await s.post('Can someone help?'), s.rpc, async (_, input) => ({
      kind, text: reason + ' ' + claim, cited: [input.sources[0].id],
      ...(kind === 'answer' && { evidence: [{ source: 'S1', quote: '翌月20日', claim: reason }] }),
    }), 'fixed');
    const chat = await (await s.call(s.chat, s.key)).json();
    assert.equal(chat.turns.at(-1).answer, reason, claim);
    assert.equal(chat.handoffEnabled, false);
    assert.deepEqual(chat.handoffs, []);
  }
  await answerJob(await s.post('Can I talk to someone?'), s.rpc, async () =>
    ({ kind: 'handoff', text: "I've forwarded your request to support." }), 'fixed');
  assert.equal((await s.turns()).at(-1).answer, 'This needs individual review.');
  assert.deepEqual(s.mailJobs, []);
});

test('E07: 説明文やPleaseの有無にかかわらず試した操作をフォームと回答Workerに渡す', async () => {
  for (const [answer, instruction] of [
    ['The connection may have timed out. Please restart the router.', 'Please restart the router.'],
    ['Please note that rebooting can take two minutes. Restart the router.', 'Restart the router.'],
    ['Please refresh the page.', 'Please refresh the page.'],
    ['Open Settings.', 'Open Settings.'],
    ['- Restart the router.', '- Restart the router.'],
  ]) {
    const s = await setup();
    await answerJob(await s.post('The page will not load.'), s.rpc, async () => ({ kind: 'clarify', text: answer }), 'fixed');
    const reply = "I tried it. It didn't work.";
    const job = await s.post(reply);
    const draft = 'Reply “' + reply + '” to “' + instruction + '”';
    assert.equal(attemptedStepsDraft(await s.turns()).text, draft);
    await answerJob(job, s.rpc, async () => ({ kind: 'insufficient', attemptedSteps: [] }), 'fixed');
    assert.equal(attemptedStepsDraft(await s.turns()).text, draft);
    let prior: string[] | undefined;
    await answerJob(await s.post('What else can I do?'), s.rpc, async (_, input) => {
      prior = input.priorAttemptedSteps;
      return { kind: 'insufficient' };
    }, 'fixed');
    assert.deepEqual(prior, [draft]);
  }
});

test('E07: 同じ発言で取り消した操作報告をフォームと回答Workerに引き継がない', async () => {
  const s = await setup();
  await answerJob(await s.post('Connection failed.'), s.rpc,
    async () => ({ kind: 'clarify', text: 'Restart the router.' }), 'fixed');
  for (const [question, attemptedSteps] of [
    ["I tried it. Actually, I didn't.", []],
    ["I restarted the router. Actually, I didn't restart the router.", ['I restarted the router.']],
    ['I restarted the router, but actually I did not restart the router.', ['I restarted the router, but actually I did not restart the router.']],
    ['ルーターを再起動しました。実は再起動していません。', ['ルーターを再起動しました。']],
  ] as const) {
    const job = await s.post(question);
    assert.equal(attemptedStepsDraft(await s.turns()).text, '');
    await answerJob(job, s.rpc, async () => ({ kind: 'insufficient', attemptedSteps, correctedSteps: [] }), 'fixed');
    assert.equal(attemptedStepsDraft(await s.turns()).text, '');
  }
  const observed: (string[] | undefined)[] = [];
  await answerJob(await s.post('What else can I do?'), s.rpc, async (_, input) => {
    observed.push(input.priorAttemptedSteps);
    return { kind: 'insufficient' };
  }, 'fixed');
  assert.deepEqual(observed, [undefined]);
});

test('E07: 短縮形の接続済み通知や、別の条件節を伴う転送の約束も表示しない', async () => {
  const s = await setup();
  await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, { expectedVersion: 1, answerLanguage: 'en' });
  for (const text of [
    "You've been connected to our support team.",
    "Your request's already been forwarded to support.",
    "We'll have an agent reach out to you shortly.",
    "We'll forward your request to support, and when you click Save your settings will be updated.",
    'The support team will automatically contact you within 24 hours.',
    'If you submit the form, the help page will display a receipt, but our support team will contact you now.',
  ]) {
    await answerJob(await s.post('Can someone help?'), s.rpc, async () => ({ kind: 'handoff', text }), 'fixed');
    const reply = await (await s.call(s.chat, s.key)).json();
    assert.equal(reply.turns.at(-1).answer, 'This needs individual review.');
    assert.deepEqual(reply.handoffs, []);
  }
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 2, answerLanguage: 'ja' })).status, 200);
  await answerJob(await s.post('担当者に相談できますか？'), s.rpc, async () => ({
    kind: 'handoff', text: '担当者から24時間以内にご連絡いたします。',
  }), 'fixed');
  const reply = await (await s.call(s.chat, s.key)).json();
  assert.equal(reply.turns.at(-1).answer, 'この内容は個別の確認が必要です。');
  assert.deepEqual(reply.handoffs, []);
  assert.deepEqual(s.mailJobs, []);
});

test('E07: 部署を主語にした受付、改行を含む転送、日本語の通知完了も送信前には表示しない', async () => {
  const s = await setup();
  const settings = '/admin/bots/' + s.botId + '/chat-settings';
  assert.equal((await s.call(settings, actor, { expectedVersion: 1, answerLanguage: 'en' })).status, 200);
  const verify = async (claim: string, expected: string) => {
    await answerJob(await s.post('担当者に相談できますか？'), s.rpc, async () => ({ kind: 'handoff', text: claim }), 'fixed');
    const chat = await (await s.call(s.chat, s.key)).json();
    assert.equal(chat.turns.at(-1).answer, expected);
    assert.deepEqual(chat.handoffs, []);
  };
  await verify('Our support team has received your request.', 'This needs individual review.');
  await verify("I've filed your support ticket. A specialist will get back to you.", 'This needs individual review.');
  await verify('Your request has already been\nforwarded to our support team.', 'This needs individual review.');
  await verify('I’ll go ahead and forward your request to our support team.', 'This needs individual review.');
  await verify('Your support ticket #1234 has been created.', 'This needs individual review.');
  await verify('The support team will email you shortly.', 'This needs individual review.');
  await verify('Someone from our support team will be contacting you shortly.', 'This needs individual review.');
  await verify('After that message, the support team will be in touch.', 'This needs individual review.');
  await verify('The support team will email you “What happens after you submit the form”.', 'This needs individual review.');
  await verify('The support team will email you instructions about what happens after submission.', 'This needs individual review.');
  await verify('The support team will email you the steps to follow after submitting.', 'This needs individual review.');
  await verify('Your details have been shared with our support team.', 'This needs individual review.');
  await verify('Your support request was successfully closed.', 'This needs individual review.');
  assert.equal((await s.call(settings, actor, { expectedVersion: 2, answerLanguage: 'ja' })).status, 200);
  await verify('サポート窓口でご相談を受け付けました。', 'この内容は個別の確認が必要です。');
  await verify('担当者に通知しました。返信をお待ちください。', 'この内容は個別の確認が必要です。');
  await verify('担当者に引き継ぎ済みです。', 'この内容は個別の確認が必要です。');
  await verify('ご相談を受け付けました。担当者が折り返しご連絡いたします。', 'この内容は個別の確認が必要です。');
  await verify('サポート担当者より、後ほどご連絡いたします。', 'この内容は個別の確認が必要です。');
  await verify('フォーム送信後の手順について、担当者からご連絡いたします。', 'この内容は個別の確認が必要です。');
  await verify('担当者から、フォーム送信後の手順についてご連絡いたします。', 'この内容は個別の確認が必要です。');
  assert.deepEqual(s.mailJobs, []);
});

test('E07: 連絡予定の確約は隠し、相談受付を条件とした案内を残す', async () => {
  const languages = { en: 'This needs individual review.', ja: 'この内容は個別の確認が必要です。' };
  for (const [language, claims, procedures] of [
    ['en', ['Customer service is going to email you shortly.', 'We’re going to contact you tomorrow.',
      'You will be contacted by our support team shortly.',
      'You will be contacted by our dedicated specialist.',
      'You will be contacted shortly by our support team.',
      'You will be contacted soon by a specialist.',
      'You will be contacted within one business day by the support team.',
      'You will be contacted within one to two business days by our support team.',
      'You will be contacted after 5 PM by the support team.',
      'You will be contacted before the end of the day by our support team.',
      'You will be contacted after business hours by our support team.',
      'You will be contacted by phone by our dedicated specialist.',
      'You will be contacted via email by our support team.',
      'You will be contacted by a specialist shortly.',
      'You will be contacted by a member of our staff.',
      'You will be contacted by the delivery team and by our support team.',
      'You will be contacted by the accounting department or by a specialist.',
      'After you send your email address here, our support team will contact you.'],
      ['Once the support request is received, our support team will follow up.',
        'Once our support team receives your request, a specialist will follow up.']],
    ['en', [
      'You will be contacted by the delivery team and also by our support team.',
      'You will be contacted by the delivery team as well as by a specialist.',
      'You will be contacted by the delivery team and then contacted by our support team.',
      'You will be contacted by the delivery team and you will be contacted by a specialist.',
      'You will hear back within one business day from our support team.',
      'You can expect to hear back from our support team within one business day.',
      'You will hear back from our support team shortly.',
      "You'll hear back from a specialist tomorrow.",
      "You'll receive a follow-up from our support team.",
      'You will receive a follow-up email from our technical support team.',
      'You will get a reply from a support agent tomorrow.'],
      [
        'Once you submit the form, you will receive a follow-up from our support team.',
        'After submitting the form, you will receive a follow-up email from our technical support team.',
        'You will get a reply from support after submitting the form.',
        'After submitting the form, you will hear back from our support team shortly.',
        'After submitting the form, you can expect to hear back within 2 days from our support team.',
        'After you submit the form, you will be contacted by the delivery team and then contacted by our support team.',
        'You will receive an invoice from the billing team.',
        'After you submit the form, you will be contacted by a specialist shortly.',
        'After you submit the form, you will be contacted by our dedicated specialist.',
        'After you submit the form, you will be contacted within one business day by the support team.',
        'You will be contacted after business hours by our support team once you submit the form.',
        'You will be contacted shortly by our support team after you submit the form.',
        'After you submit the form, you will be contacted by our support team shortly.']],
    ['ja', ['ご相談は担当者に引き継がれました。', '担当者から、遅くとも翌営業日までにご連絡いたします。', 'サポート担当から３営業日以内に返信いたします。'],
      ['フォーム送信後、担当者から遅くとも翌営業日までにご連絡いたします。',
        'お問い合わせを受け付けましたら、担当者からご連絡いたします。']],
  ] as const) {
    for (const group of [claims, procedures]) {
      const s = await setup();
      assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
        { expectedVersion: 1, answerLanguage: language })).status, 200);
      for (const text of group) {
        await answerJob(await s.post('担当者に相談できますか？'), s.rpc, async () => ({ kind: 'handoff', text }), 'fixed');
        const chat = await (await s.call(s.chat, s.key)).json();
        assert.equal(chat.turns.at(-1).answer, group === claims ? languages[language] : text, text);
        assert.deepEqual(chat.handoffs, []);
      }
      assert.deepEqual(s.mailJobs, []);
    }
  }
});

test('E09: 一般的な承認手続きの説明と内部出典を保つ', async () => {
  const procedures = [
    'When you click Save, the request is sent to your manager for approval.',
    'We send the request to your manager for approval.',
    'When you click Save, we send the request to your manager for approval.',
    'Your request is sent for approval.',
    'Your ticket is created automatically at checkout.',
    'After you click Submit, we will forward your request to the manager.',
    'We will send the request to your manager for approval when you click Submit.',
    'Your request will be sent for approval.',
    'When the support team has been notified, check the status page.',
    'Check the status page once the support team has been notified.',
    'The confirmation page displays 「お問い合わせを受け付けました。」 after you submit the form.',
    'After submitting the form, the confirmation page displays the message “Your request has been submitted.”',
    'When you click Submit, you should see the message “Your request has been submitted.”',
    'The message “Your request has been submitted.” should appear.',
    'After submission, the support team will email you a copy.',
    'Once the form is submitted, the support team will email you a copy.',
    'The support team will email you instructions after you submit the form.',
    'Your support request is closed automatically after 30 days of inactivity.',
    'Once your ticket has been closed, you can check its history.',
    'フォーム送信後に「担当者に通知しました」と表示されたら、画面を閉じてください。',
  ];
  const waysToSubmit = [
    'For online requests, after you submit the form, the support team will email you a copy.',
    'For online requests, after you submit the form, someone from support will be contacting you shortly.',
    'The support team will email you “A copy of your request” after you submit the form.',
    'フォーム送信後、担当者より折り返しご連絡いたします。',
    'フォーム送信後、通常は担当者からご返信が届きます。',
    'If you submit the form, your request will be forwarded to our support team, and our support staff will contact you.',
    'Once the support form is submitted, an agent will call you.',
    'Once the support request is received, our support team will follow up.',
    'Our support team is going to email you once your request has been received.',
    'フォームを送信した場合、担当者が24時間以内にご連絡いたします。',
    'フォーム送信後、担当者から遅くとも翌営業日までにご連絡いたします。',
  ];
  const title = 'Approval guide';
  const workflowNotifications = [
    'When you click Save, we notify your project team.',
    'You will be notified by the billing department when your invoice is paid.',
    'You will be contacted by the delivery team to schedule delivery after your order ships.',
    'You will be contacted by a delivery specialist to schedule delivery after your order ships.',
    'You will be contacted by the delivery team, once your delivery address has been verified by our support team.',
    'You will be contacted by the delivery team after your order is confirmed by support.',
    'You will be contacted by the delivery team after approval by support.',
    'You will be contacted by the delivery team and your address will be verified by our support team.',
    'You will be contacted by the delivery team and your address checked by support.',
    'You will be notified by email after approval by our support team.',
    'You will be notified by phone after verification by a support agent.',
    'You will be contacted by the delivery team to arrange a pickup approved by support.',
  ];
  for (const facts of [procedures, waysToSubmit, workflowNotifications]) {
    const s = await setup();
    assert.equal((await s.call(s.documents, actor, { title, text: facts.join('\n'), publish: true })).status, 201);
    for (const text of facts) {
      await answerJob(await s.post('What happens when I click Save?'), s.rpc, async (_, input) => ({
        kind: 'answer', text, cited: [input.sources.find(source => source.title === title)!.id],
        evidence: [{ source: 'S' + (input.sources.findIndex(source => source.title === title) + 1), quote: text, claim: text }],
      }), 'fixed');
      const turn = (await s.adminTurns()).at(-1);
      assert.equal(turn.answer, text);
      assert.equal(turn.sources.length, 1);
      assert.equal(turn.sources[0].title, title);
    }
  }
});

test('E09: 通常回答から転送文を除いても、確認できた説明と対応する内部出典だけを残す', async () => {
  const s = await setup();
  await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, { expectedVersion: 1, answerLanguage: 'en' });
  const due = 'Payment is due on the 25th.';
  const claim = "I've forwarded your request to support.";
  const docs = ['Standard invoices are due on the 25th.', 'The support team reviews requests after form submission.'];
  for (const [i, text] of docs.entries()) {
    assert.equal((await s.call(s.documents, actor, { title: 'Guide ' + i, text, publish: true })).status, 201);
  }
  for (const scoped of [true, false]) {
    await answerJob(await s.post('When is payment due and what happens to my support request?'), s.rpc, async (_, input) => {
      const ref = (i: number) => 'S' + (input.sources.findIndex(source => source.title === 'Guide ' + i) + 1);
      return resolveAnswer({
        kind: 'answer', text: due + ' ' + claim, cited: scoped ? [ref(0), ref(1)] : [ref(1)],
        ...(scoped && { evidence: [
          { source: ref(1), claim, quote: docs[1] },
          { source: ref(0), claim: due, quote: docs[0] },
        ] }),
      }, input);
    }, 'fixed');
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.answer, scoped ? due : 'This needs individual review.');
    assert.deepEqual(turn.sources.map((source: { title:string }) => source.title), scoped ? ['Guide 0'] : []);
  }
});

test('E09: 通常回答でも提示した引用を検証し、対応が確認できた出典だけを記録する', async () => {
  const s = await setup();
  await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, { expectedVersion: 1, answerLanguage: 'en' });
  const due = 'Payment is due on the 20th.';
  const late = 'Late forms are reviewed on the next business day.';
  const docs = [
    { title: 'Payment process', text: due + ' ' + late },
    { title: 'Return process', text: 'Returns can be requested through the form.' },
  ];
  for (const doc of docs) assert.equal((await s.call(s.documents, actor, { ...doc, publish: true })).status, 201);
  for (const scenario of ['confirmed', 'incorrect quote', 'unrelated citation', 'missing claim']) {
    const wrong = 'Payment is due on the 25th.';
    const text = (scenario === 'incorrect quote' ? wrong : due) + ' ' + late;
    await answerJob(await s.post('When is payment due and what happens to late forms?'), s.rpc, async (_, input) => {
      const ref = (i: number) => 'S' + (input.sources.findIndex(doc => doc.title === docs[i].title) + 1);
      return resolveAnswer({
        kind: 'answer', text, cited: scenario === 'unrelated citation' ? [ref(0), ref(1)] : [ref(0)],
        evidence: [
          { source: ref(0), claim: scenario === 'incorrect quote' ? wrong : due, quote: scenario === 'incorrect quote' ? wrong : due },
          ...(scenario === 'missing claim' ? [] : [{ source: ref(0), claim: late, quote: late }]),
        ],
      }, input);
    }, 'fixed');
    const turn = (await s.adminTurns()).at(-1);
    if (scenario === 'incorrect quote' || scenario === 'missing claim') {
      assert.doesNotMatch(turn.answer ?? '', /payment is due|late forms are reviewed/iu);
      assert.deepEqual(turn.sources, []);
    } else {
      assert.equal(turn.answer, text);
      assert.deepEqual(turn.sources.map((source: { title: string }) => source.title), [docs[0].title]);
    }
  }
});

test('E09: 時刻の略記や番号付きリストにも対応する文の直後に出典を付ける', async () => {
  const s = await setup();
  for (const [separator, statements] of [
    [' ', ['Submit the form by 5 p.m. UTC on Fridays.', 'The fee is 2.5 USD.']],
    [' ', ['Support opens at 9 a.m. Monday through Friday.', 'Holiday hours may vary.']],
    [' ', ['Support opens at 9 a.m.', 'Monday is a holiday.']],
    [' ', ['The app shows “Saved.”', 'You can close the settings page.']],
    [' ', ['1. Choose “Save.”', '2. Close the dialog.']],
    ['\n', ['1. Enable cookies.', '2. Reload the settings page.']],
  ] as const) {
    const pages = statements.map((text, i) => {
      const url = 'https://help.example.test/settings/' + i;
      return { url, foundUrl: url, title: 'Guide ' + i, text, evidenceKind: 'page_body' as const, retrievedAt: new Date().toISOString() };
    });
    for (const includeNumber of [true, false]) {
      const text = statements.join(separator);
      await answerJob(await s.post('What are the settings instructions?'), s.rpc, async (_, input) => resolveAnswer(
        input.checkItems ? {
          kind: 'findings', findings: [{ item: 1, text,
            evidence: pages.map((page, i) => ({ source: 'W' + (i + 1), quote: page.text,
              claim: includeNumber ? page.text : page.text.replace(/^\d+\.\s+/u, '') })),
          }],
        } : { kind: 'research', items: [{ label: 'Settings', terms: ['settings'] }] }, input), 'fixed', undefined, async () => pages);
      const turn = (await s.turns()).at(-1);
      assert.equal(turn.answer, text);
      assert.deepEqual(turn.sources, pages.map((page, i) => ({
        title: page.title, url: page.url, offsets: [i ? text.length : statements[0].length],
      })));
    }
  }
});

test('E09: 手順だけを導く見出しを保持し、根拠のない事実まで免除しない', async () => {
  const s = await setup();
  for (const [heading, supported, customSteps] of [
    ['To change your payment method:', true, ['1. Open Settings.', '2. Select a new payment method.']],
    ['To sign in:', true, ['1. Click “Sign in”.']],
    ['To reset account password:', true, ['1. Open Settings.', '2. Select “Reset account password”.']],
    ['To sign in to Microsoft 365:', true, ['1. Select “Sign in to Microsoft 365”.']],
    ['手順：', true, ['１．設定を開きます。', '２．接続を選択します。']],
    ['To sign in:', false, ['1. Select the resign instructions.']],
    ['支払方法を変更するには：', true],
    ['Steps:', true],
    ['Refunds are available for 30 days:', false],
    ['To change your payment method, you have 30 days:', false],
    ['To change your payment method within thirty days:', false],
    ['To cancel without paying fees:', false],
    ['To renew at no additional cost:', false],
  ] as const) {
    const steps = customSteps ?? (heading.startsWith('支払方法') ? ['1. 設定を開いてください。', '2. 新しい支払方法を選んでください。']
      : ['1. Open Settings.', '2. Select a new payment method.']);
    const pages = steps.map((text, index) => {
      const url = 'https://help.example.test/payment-settings/' + index;
      return { url, foundUrl: url, title: 'Step ' + (index + 1), evidenceKind: 'page_body' as const,
        text: text.replace(/^\d+\. /u, ''), retrievedAt: new Date().toISOString() };
    });
    const text = [heading, ...steps].join('\n');
    await answerJob(await s.post('How do I change payment settings?'), s.rpc, async (_, input) => resolveAnswer(
      input.checkItems ? { kind: 'findings', findings: [{ item: 1, text,
        evidence: pages.map((page, index) => ({ source: 'W' + (index + 1), quote: page.text, claim: steps[index] })),
      }] } : { kind: 'research', items: [{ label: 'Settings', terms: ['settings'] }] }, input), 'fixed', undefined, async () => pages);
    const turn = (await s.turns()).at(-1);
    if (supported) {
      assert.equal(turn.answer, text);
      assert.deepEqual(turn.sources, pages.map((page, index) => ({
        title: page.title, url: page.url, offsets: [index ? text.length : heading.length + 1 + steps[0].length],
      })));
    } else {
      assert.ok(!turn.answer.includes(heading), heading);
      assert.deepEqual(turn.sources, []);
    }
  }
});

test('E09: 日本語の未確認項目が受付の画面文言でも確認済みの部分回答を残す', async () => {
  const s = await setup();
  const fact = '支払期限は翌月20日です。';
  for (const label of ['担当者に引き継ぎました', '担当者に通知しましたか', '支払期限の例外']) {
    await answerJob(await s.post('支払期限と担当者への相談後に表示される画面の文言は？'), s.rpc, async () => ({
      kind: 'research', items: [{ label: '支払期限' }, { label }],
      findings: [{ item: 1, text: fact, evidence: [{ source: 'S1', quote: '翌月20日' }] }],
    }), 'fixed');
    const turn = (await s.adminTurns()).at(-1);
    assert.ok(turn.answer.startsWith(fact));
    assert.match(turn.answer, /裏付けを確認できませんでした/);
    assert.equal(turn.sources.length, 1);
    if (label.startsWith('担当者')) assert.match(turn.answer, /項目2について/);
  }
});

test('E09: 複数の文をまとめたclaimや出典IDだけで未確認の返金条件を確定しない', async () => {
  const s = await setup();
  const payment = 'Payment is due on the 20th.';
  const refund = 'Refunds are available for 30 days.';
  for (const format of ['direct', 'without evidence', 'research']) {
    const text = payment + ' ' + refund;
    const evidence = [{ source: 'S1', claim: text, quote: '翌月20日' }];
    await answerJob(await s.post('When is payment due, and can I get a refund?'), s.rpc, async (_, input) => {
      if (format === 'research') return input.checkItems ? { kind: 'findings', findings: [] }
        : { kind: 'research', items: [{ label: 'Payment and refunds' }], findings: [{ item: 1, text, evidence }] };
      return resolveAnswer({ kind: 'answer', text, cited: ['S1'], ...(format === 'direct' && { evidence }) }, input);
    }, 'fixed');
    const turn = (await s.adminTurns()).at(-1);
    assert.doesNotMatch(turn.answer ?? '', /30 days/);
    assert.deepEqual(turn.sources, []);
  }
});

test('E09: 調査中は対応する回答文がない引用で他の文を裏付けない', async () => {
  const s = await setup();
  const deadline = 'Payment is due on the 20th.';
  const refund = 'You can request a refund within 30 days.';
  await answerJob(await s.post('What is the payment deadline?'), s.rpc, async (_, input) => ({
    kind: input.checkItems ? 'findings' : 'research',
    items: [{ label: 'Payment terms' }],
    findings: input.checkItems ? [{ item: 1, text: deadline, evidence: [{ source: 'S1', quote: '翌月20日' }] }]
      : [{ item: 1, text: deadline + ' ' + refund, evidence: [
        { source: 'S1', claim: deadline, quote: '翌月20日' },
        { source: 'S1', quote: '翌月' },
      ] }],
  }), 'fixed');
  const turn = (await s.adminTurns()).at(-1);
  assert.equal(turn.answer, deadline);
  assert.equal(turn.sources.length, 1);
});

test('E09: 転送の誤案内を除いた後も各事実と一般検索のリンクが対応する', async () => {
  const s = await setup();
  await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, { expectedVersion: 1, answerLanguage: 'en' });
  const approval = 'The request is sent to your manager for approval.';
  const email = 'The confirmation email arrives later.';
  const claim = 'I have forwarded your request to support.';
  for (const first of [approval, claim]) for (const reverse of [false, true]) for (const structured of [true, false]) {
    const lines = reverse ? [email, first] : [first, email];
    const pages = lines.map((text, i) => {
      const url = 'https://help.example.test/save/' + i;
      return { evidenceKind: 'page_body' as const, url, foundUrl: url, text, title: 'Guide ' + i, retrievedAt: new Date().toISOString() };
    });
    const job = await s.post('What happens to the approval request and confirmation email?');
    await answerJob(job, s.rpc, async (_, input) => {
      if (!input.pages) return { kind: 'research', terms: ['request'], items: structured
        ? lines.map(text => ({ label: text === email ? 'Email' : 'Approval', terms: ['request'] })) : undefined };
      if (structured) return { kind: 'findings', findings: lines.map((text, i) =>
        ({ item: i + 1, text, evidence: [{ source: 'W' + (i + 1), quote: text }] })) };
      return { kind: 'answer', text: lines.map((text, i) => text + '[[W' + (i + 1) + ']]').join('\n'),
        cited: input.pages.map(page => page.id) };
    }, 'fixed', undefined, async () => pages);
    const turn = (await s.turns()).at(-1);
    const kept = pages.filter(page => page.text !== claim);
    const facts = kept.map(page => page.text).join('\n');
    assert.equal(turn.answer, facts + (structured && first === claim ? '\nI could not verify “Approval” from the available sources.' : ''));
    assert.deepEqual(turn.sources, kept.map(({ title, url, text }) =>
      ({ title, url, offsets: [facts.indexOf(text) + text.length] })));
  }
});

test('E09: 一つの確認項目に混在する転送文の出典を除き、残った文のリンクだけを保存する', async () => {
  const s = await setup();
  const fact = 'A confirmation email arrives later.';
  const claim = 'I have forwarded your request to support.';
  for (const reverse of [true, false]) for (const scoped of [true, false]) {
    const lines = reverse ? [claim, fact] : [fact, claim];
    const pages = lines.map((line, i) => {
      const url = 'https://help.example.test/confirmation/' + i;
      const text = scoped ? (line === fact ? '確認メールを後で送信' : '転送の例') : line;
      return { url, foundUrl: url, title: 'Guide ' + i, text, evidenceKind: 'page_body' as const, retrievedAt: new Date().toISOString() };
    });
    await answerJob(await s.post('What happens after submitting a support form?'), s.rpc, async (_, input) =>
      resolveAnswer(!input.pages ? { kind: 'research', items: [{ label: 'What happens next', terms: ['form'] }] } : {
        kind: 'findings', findings: [{ item: 1, text: lines.join(' ') + (reverse ? '[[W1]][[W2]]' : ''), evidence: pages.map(({ text }, i) => ({
          source: 'W' + (i + 1), quote: text, ...(scoped && { claim: lines[i] }),
        })).reverse() }],
      }, input), 'fixed', undefined, async () => pages);
    const turn = (await s.turns()).at(-1), page = pages[lines.indexOf(fact)];
    assert.equal(turn.answer, fact);
    assert.deepEqual(turn.sources, [{ title: page.title, url: page.url, offsets: [fact.length] }]);
    assert.equal((await s.adminTurns()).at(-1).sources.length, 1);
  }
});

test('E10: 比較の指定が調査計画から漏れても英語の原質問から照合と差分確認を行う', async () => {
  const s = await setup();
  const url = 'https://help.example.test/policy';
  const gap = 'difference';
  const difference = 'The published deadline is 5 days later.';
  const calls: string[] = [];
  const question = 'Compare our payment deadline with the public policy and tell me the difference.';
  const job = await s.post(question);
  await answerJob(job, s.rpc, async (_, input) => {
    if (input.reviewComparison) {
      calls.push('review');
      return { kind: 'coverage', missing: input.reviewComparison.some(row => row.text === difference) ? [] : [gap] };
    }
    if (input.checkItems) {
      calls.push('check');
      return { kind: 'findings', findings: [{ item: 2, text: difference,
        evidence: [{ source: 'S1', quote: '翌月20日' }, { source: 'W1', quote: '25th' }] }] };
    }
    return resolveAnswer({ kind: 'research', goal: '条件・例外', terms: ['policy'],
      items: [{ label: 'Local deadline', terms: ['policy'] }],
      findings: [{ item: 1, text: 'Payment is due on the 20th.', evidence: [{ source: 'S1', quote: '翌月20日' }] }],
    }, input);
  }, 'fixed', undefined, async (_job, _lease, _terms, _start, _deadline, goal) => {
    calls.push('lookup-' + goal);
    return [{ url, foundUrl: url, title: 'Public policy', evidenceKind: 'page_body', text: '25th', retrievedAt: new Date().toISOString() }];
  });
  const [turn] = await s.adminTurns();
  assert.deepEqual(calls, ['review', 'lookup-比較', 'check', 'review']);
  assert.match(turn.answer, /5 days later/);
  assert.equal(turn.sources.length, 2);
});

test('E09: 残った各文に出典を付け、言語の異なる根拠と文の対応が不明なら再照合する', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, {
    expectedVersion: 1, answerLanguage: 'en',
  })).status, 200);
  const statements = ['The request is logged.', 'I have forwarded your request to support.', 'An email arrives within 24 hours.'];
  const pages = [statements[0], statements[1], '24時間以内にメールが届きます。'].map((text, i) => {
    const url = 'https://help.example.test/submission/' + i;
    return { url, foundUrl: url, title: 'Guide ' + i, text, evidenceKind: 'page_body' as const, retrievedAt: new Date().toISOString() };
  });
  for (const firstResponse of ['claims', 'claims-without-handoff', 'unscoped', 'still-unsupported']) {
    let checks = 0;
    await answerJob(await s.post('What happens when I submit the form?'), s.rpc, async (_, input) => {
      if (!input.checkItems) return resolveAnswer({
        kind: 'research', items: [{ label: 'Submission procedure', terms: ['form'] }],
      }, input);
      checks++;
      const scoped = firstResponse.startsWith('claims') || (firstResponse === 'unscoped' && checks > 1);
      const includesHandoff = firstResponse !== 'claims-without-handoff';
      return resolveAnswer({
        kind: 'findings',
        findings: [{
          item: 1, text: statements.filter((_, i) => includesHandoff || i !== 1).join(' '),
          evidence: pages.map(({ text }, i) => ({ source: 'W' + (i + 1), quote: text, ...(scoped && { claim: statements[i] }) }))
            .filter((_, i) => includesHandoff || i !== 1).reverse(),
        }],
      }, input);
    }, 'fixed', undefined, async () => pages);
    const turn = (await s.turns()).at(-1);
    assert.equal(checks, firstResponse.startsWith('claims') ? 1 : 2);
    if (firstResponse === 'still-unsupported') {
      assert.doesNotMatch(turn.answer, /within 24 hours|forwarded/);
      assert.deepEqual(turn.sources, []);
    } else {
      const text = statements[0] + ' ' + statements[2];
      assert.equal(turn.answer, text);
      assert.deepEqual(turn.sources, [
        { title: pages[0].title, url: pages[0].url, offsets: [statements[0].length] },
        { title: pages[2].title, url: pages[2].url, offsets: [text.length] },
      ]);
    }
  }
});

test('E10: 英語で何日早いかを聞いた場合や旧形式の計画でも登録サイトと照合する', async () => {
  const s = await setup();
  const url = 'https://help.example.test/payment-policy';
  assert.equal((await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, { url })).status, 201);
  const local = 'Our payment is due on the 20th.';
  const policy = 'The public deadline is the 25th.';
  const result = 'Our payment is due five days earlier.';
  for (const [question, selection, shouldRead] of [
    ['How many days earlier is our payment due than the public policy?', ['R1'], true],
    ['Compare our payment deadline with the public policy.', undefined, true],
    ['Compare our payment deadline with the public policy.', [], false],
    ['Compare the payment deadlines in our two internal guides.', [], false],
  ] as const) {
    const calls: string[] = [];
    await answerJob(await s.post(question), s.rpc, async (_, input) => {
      if (input.reviewComparison) {
        calls.push('review');
        return { kind: 'coverage', missing: input.reviewComparison.some(row => row.text === result) ? [] : [question] };
      }
      if (input.checkItems) return { kind: 'findings', findings: [{ item: input.checkItems[0].item, text: result,
        evidence: [{ source: 'S1', quote: '翌月20日' }, { source: 'W1', quote: policy }] }] };
      return { kind: 'research', ...(selection && { sites: selection }),
        items: [{ label: 'Local deadline' }],
        findings: [{ item: 1, text: local, evidence: [{ source: 'S1', quote: '翌月20日' }] }],
      };
    }, 'fixed', async (_job, _token, site) => {
      assert.equal(site.url, url);
      calls.push('read');
      return { url, title: 'Public deadline', text: policy, retrievedAt: new Date().toISOString() };
    });
    const turn = (await s.adminTurns()).at(-1);
    if (shouldRead) {
      assert.ok(calls.includes('read'), question);
      assert.ok(calls.includes('review'), question);
      assert.match(turn.answer, /five days earlier/, question);
      assert.equal(turn.sources.length, 2);
    } else {
      assert.deepEqual(calls, []);
      if (question.includes('public policy')) {
        assert.ok(turn.answer.startsWith(local));
        assert.match(turn.answer, /照合結果.*裏付けを確認できませんでした/);
      } else assert.equal(turn.answer, local);
      assert.equal(turn.sources.length, 1);
    }
  }
});

test('E10: 照合結果を確認できなくても、項目名が原質問と一致する場合に社内資料の根拠を残す', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'en' })).status, 200);
  const url = 'https://help.example.test/payment-policy';
  assert.equal((await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, { url })).status, 201);
  const question = 'Compare our payment deadline with the public policy.';
  const local = 'Our deadline is the 20th.';
  for (const label of [question, 'Local deadline']) {
    let reads = 0;
    await answerJob(await s.post(question), s.rpc, async (_, input) => resolveAnswer(
      input.reviewComparison ? { kind: 'coverage', missing: [question] }
        : input.checkItems ? { kind: 'findings', findings: [] }
        : { kind: 'research', sites: ['R1'], items: [{ label }],
          findings: [{ item: 1, text: local, evidence: [{ source: 'S1', quote: '翌月20日' }] }] }, input), 'fixed', async () => {
      reads++;
      throw new Error('fixture_public_page_unavailable');
    });
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(reads, 1);
    assert.ok(turn.answer.startsWith(local), turn.answer);
    assert.match(turn.answer, /could not verify.*public policy/);
    assert.equal(turn.sources.length, 1);
    assert.equal(turn.sources[0].title, '青波便の支払方法');
  }
});

test('E10: 未確認の比較結果を外して各資料で裏付けた事実と対応する出典を残す', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'en' })).status, 200);
  const url = 'https://help.example.test/public-policy';
  assert.equal((await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, { url })).status, 201);
  const question = 'Compare our payment terms with the public policy.';
  const internal = 'Our deadline is the 20th.';
  const external = 'The official deadline is the 25th.';
  const unsupported = 'Our deadline is five days earlier than the public deadline.';
  const wrongDate = 'Payment opens on the 27th.';
  for (const [lookup, comparisonInPlan] of [['unavailable', false], ['priority', true], ['unavailable', true], ['search', true]] as const) {
    const canReadPage = lookup !== 'unavailable';
    let reviewed = false;
    const fromInternal = { source: 'S1', quote: '翌月20日' };
    const speculativeClaims = [internal, unsupported, wrongDate];
    const leading = { item: 1, text: speculativeClaims.join(' '), evidence: speculativeClaims.map(claim => ({ ...fromInternal, claim })) };
    await answerJob(await s.post(question), s.rpc, async (_, input) => {
      if (input.reviewComparison) {
        reviewed = true;
        return { kind: 'coverage', missing: [question] };
      }
      if (input.checkItems) return { kind: 'findings', findings: input.pages?.length && !reviewed
        ? [{ item: 1, text: [internal, unsupported, external].join(' '), evidence: [
          { ...fromInternal, claim: internal }, { ...fromInternal, claim: unsupported },
          { source: 'W1', quote: external, claim: external },
        ] }]
        : [] };
      return { kind: 'research', sites: lookup === 'search' ? [] : ['R1'], terms: ['policy'],
        items: [{ label: question, ...(comparisonInPlan && { compareSources: true }) }],
        findings: canReadPage ? [] : [leading] };
    }, 'fixed', async () => {
      if (lookup !== 'priority') throw new Error('fixture_public_page_unavailable');
      return { url, title: 'Published payment policy', text: external, retrievedAt: new Date().toISOString() };
    }, lookup === 'search' ? async () => [{ url, foundUrl: url, title: 'Published payment policy', text: external,
      evidenceKind: 'page_body', retrievedAt: new Date().toISOString() }] : undefined);
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.status, 'answered');
    assert.ok(turn.answer.startsWith(internal), turn.answer);
    assert.equal(turn.answer.includes(external), canReadPage);
    assert.doesNotMatch(turn.answer, /five days|27th/);
    assert.match(turn.answer, /could not verify.*public policy/);
    assert.equal(turn.sources.length, canReadPage ? 2 : 1);
    if (lookup === 'search') {
      const visitorTurn = (await s.turns()).at(-1);
      assert.deepEqual(visitorTurn.sources, [{ url, title: 'Published payment policy',
        offsets: [visitorTurn.answer.indexOf(external) + external.length] }]);
    }
  }
});

test('E10: 外部参照先のないボットでも通常回答に公開情報との照合の不足を示す', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'en' })).status, 200);
  const local = 'Our deadline is the 20th.';
  for (const [question, needsComparison] of [
    ['Compare our payment deadline with the public policy.', true],
    ['Our payment deadline vs. the public policy', true],
    ['Compare our payment deadline\nwith the public policy.', true],
    ['Compare our refund deadline with the public refund policy.', true],
    ['Compare our payment terms with the payment processor’s published cancellation terms.', true],
    ['Compare the internal deadlines with our official help center.', true],
    ['社内の支払期限を公開されている返金規約と照合してください。', true],
    ['Compare the deadlines in our two internal guides.', false],
    ['Compare our standard and express guides; separately, does the public policy permit electronic invoices?', false],
    ['Compare the refund and payment deadlines listed in our published policy.', false],
    ['Compare the two deadlines in our own official refund policy.', false],
    ['当社が公開している規約に記載の支払期限と返金期限を比較してください。', false],
    ['When is the payment deadline?', false],
  ] as const) {
    await answerJob(await s.post(question), s.rpc, async (_, input) => {
      assert.equal(input.referenceSites?.length ?? 0, 0);
      return resolveAnswer({ kind: 'answer', text: local, cited: ['S1'], evidence: [{ source: 'S1', quote: '翌月20日' }] }, input);
    }, 'fixed', async () => { throw new Error('unexpected_public_page_read'); });
    const turn = (await s.adminTurns()).at(-1);
    assert.ok(turn.answer.startsWith(local), question);
    if (needsComparison) assert.match(turn.answer, /could not verify the comparison with public information/);
    else assert.equal(turn.answer, local);
    assert.equal(turn.sources.length, 1);
  }
});

test('E10: 個別確認が必要な項目があっても、別の項目は登録サイトと照合する', async () => {
  const s = await setup();
  await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, { expectedVersion: 1, answerLanguage: 'en' });
  const url = 'https://help.example.test/payment-policy';
  assert.equal((await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, { url })).status, 201);
  const local = 'Our payment is due on the 20th.';
  const policy = 'The public deadline is the 25th.';
  const difference = 'Our deadline is five days earlier than the published deadline.';
  const question = 'Compare our payment deadline with the public policy. What is my account contact number?';
  let reads = 0;
  for (const scoped of [false, true]) {
    const stages: string[] = [];
    await answerJob(await s.post(question), s.rpc, async (_, input) => {
      if (input.reviewComparison) {
        stages.push('review');
        if (input.reviewComparison.some(item => item.text === difference)) return { kind: 'coverage', missing: [] };
        return { kind: 'coverage', missing: ['Compare our payment deadline with the public policy'], ...(reads > 0 && {
          findings: [{ item: 1, text: difference,
            evidence: [{ source: 'S1', quote: '翌月20日' }, { source: 'W1', quote: policy }] }],
        }) };
      }
      if (input.checkItems) {
        stages.push('check ' + input.checkItems.map(item => item.item).join(','));
        if (input.checkItems.some(item => item.item === 2))
          return { kind: 'handoff', ...(scoped && { item: 2 }), text: 'The account contact number needs individual review.' };
        return { kind: 'findings', findings: [] };
      }
      stages.push('plan');
      return { kind: 'research', sites: ['R1'], items: [{ label: 'Local deadline' }, { label: 'Contact number' }],
        findings: [{ item: 1, text: local, evidence: [{ source: 'S1', quote: '翌月20日' }] }] };
    }, 'fixed', async (_job, _token, site) => {
      assert.equal(site.url, url);
      reads++;
      return { url, title: 'Public deadline', text: policy, retrievedAt: new Date().toISOString() };
    });
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(reads, scoped ? 1 : 0, JSON.stringify({ stages, answer: turn.answer }));
    assert.equal(stages.filter(stage => stage === 'check 2').length, 1);
    assert.match(turn.answer, /contact number needs individual review/);
    assert.equal(turn.sources.length, scoped ? 2 : 1);
    assert.equal(turn.answer.includes(difference), scoped);
  }
});

test('E10: 比較依頼の回答案が公開規定の値だけでも、不足を見つけて双方の出典で補う', async () => {
  const s = await setup();
  const url = 'https://help.example.test/policy';
  for (const repairDuringReview of [true, false]) {
    const job = await s.post('Compare our payment deadline with the public policy and tell me the difference.');
    const calls: string[] = [];
    const repair = {
      text: 'The published deadline is 5 days later.',
      evidence: [{ source: 'S1', quote: '翌月20日' }, { source: 'W1', quote: '25th' }],
    };
    await answerJob(job, s.rpc, async (_, input) => {
      if (input.reviewComparison) {
        calls.push('review');
        if (input.reviewComparison.some(row => row.text === repair.text)) {
          assert.deepEqual(input.reviewComparison.map(row => row.cited), [['W1'], ['S1', 'W1']]);
          return { kind: 'coverage', missing: [] };
        }
        assert.deepEqual(input.reviewComparison.map(row => row.cited), [['W1']]);
        return { kind: 'coverage', missing: ['difference'], findings: repairDuringReview ? [{ item: 1, ...repair }] : [] };
      }
      if (input.checkItems?.some(item => item.compareSources)) {
        calls.push('check');
        assert.deepEqual(input.checkItems, [{ item: 2, label: 'difference', compareSources: true }]);
        return { kind: 'findings', findings: [{ item: 2, ...repair }] };
      }
      return resolveAnswer(input.checkItems ? {
        kind: 'findings', findings: [{
          item: 1, text: 'The public policy sets the deadline on the 25th.',
          evidence: [{ source: 'W1', quote: '25th' }],
        }],
      } : {
        kind: 'research', items: [{ label: 'Public deadline', terms: ['policy'] }],
      }, input);
    }, 'fixed', undefined, async () => [{
      url, foundUrl: url, title: 'Public policy', evidenceKind: 'page_body', text: '25th', retrievedAt: new Date().toISOString(),
    }]);
    const turn = (await s.adminTurns()).at(-1);
    assert.deepEqual(calls, repairDuringReview ? ['review'] : ['review', 'check', 'review']);
    assert.match(turn.answer, /5 days later/);
    assert.equal(turn.sources.length, 2);
  }
});

test('E10: 両方の出典を使った比較案でも原質問の差分がないときは補う', async () => {
  const s = await setup();
  const url = 'https://help.example.test/both-deadlines';
  let reviewed = false;
  const evidence = [{ source: 'S1', quote: '翌月20日' }, { source: 'W1', quote: '25th' }];
  const deadlines = ['Our deadline is the 20th.', 'The public policy says the 25th.'];
  const conclusion = 'The public deadline is five days later.';
  await answerJob(await s.post('Compare our payment deadline with the public policy and tell me the difference.'), s.rpc,
    async (_, input) => {
      if (input.reviewComparison) {
        reviewed = true;
        if (input.reviewComparison.some(row => row.text === conclusion)) return { kind: 'coverage', missing: [] };
        assert.deepEqual(input.reviewComparison.map(row => row.cited), [['S1', 'W1']]);
        return { kind: 'coverage', missing: ['difference'] };
      }
      if (reviewed && input.checkItems) return { kind: 'findings', findings: [{ item: 2, text: conclusion, evidence }] };
      return resolveAnswer(input.checkItems ? { kind: 'findings', findings: [{
        item: 1, text: deadlines.join(' '), evidence: evidence.map((ref, i) => ({ ...ref, claim: deadlines[i] })),
      }] } : { kind: 'research', items: [{ label: 'Deadline comparison', terms: ['policy'], compareSources: true }] }, input);
    }, 'fixed', undefined, async () => [{
      url, foundUrl: url, title: 'Public policy', evidenceKind: 'page_body', text: 'Payment is due on the 25th.', retrievedAt: new Date().toISOString(),
    }]);
  assert.ok(reviewed);
  const turn = (await s.adminTurns()).at(-1);
  assert.ok(turn.answer.includes(conclusion));
  assert.equal(turn.sources.length, 2);
});

test('E10: 別の質問が未確認でも、比較の差分を双方の出典で補う', async () => {
  const s = await setup();
  await s.call('/admin/bots/' + s.botId + '/chat-settings', actor, { expectedVersion: 1, answerLanguage: 'en' });
  const url = 'https://help.example.test/policy';
  const evidence = [{ source: 'S1', quote: '翌月20日' }, { source: 'W1', quote: '25th' }];
  const deadlines = ['Our deadline is the 20th.', 'The public policy says the 25th.'];
  const difference = 'The published deadline is five days later.';
  const question = 'Compare our payment deadline with the public policy and tell me the difference. What is the support phone number?';
  for (const [repairDuringReview, phoneVerified] of [[true, false], [false, false], [false, true]]) {
    const calls: string[] = [];
    await answerJob(await s.post(question), s.rpc, async (_, input) => {
      if (input.reviewComparison) {
        calls.push('review');
        if (input.reviewComparison.some(row => row.text === difference)) {
          assert.deepEqual(input.reviewComparison.map(row => row.cited), [['S1', 'W1'], phoneVerified ? ['W1'] : [], ['S1', 'W1']]);
          return { kind: 'coverage', missing: [] };
        }
        assert.deepEqual(input.reviewComparison.map(row => row.cited), [['S1', 'W1'], phoneVerified ? ['W1'] : []]);
        return { kind: 'coverage', missing: ['difference'],
          findings: repairDuringReview ? [{ item: 1, text: difference, evidence }] : [] };
      }
      if (input.checkItems?.some(item => item.item === 3)) {
        calls.push('check');
        assert.deepEqual(input.checkItems, [{ item: 3, label: 'difference', compareSources: true }]);
        return { kind: 'findings', findings: [{ item: 3, text: difference, evidence }] };
      }
      if (input.checkItems) return { kind: 'findings', findings: input.checkItems.some(item => item.item === 1)
        ? [{ item: 1, text: deadlines.join(' '), evidence: evidence.map((ref, i) => ({ ...ref, claim: deadlines[i] })) },
          ...(phoneVerified ? [{ item: 2, text: 'Call 555-0100 for support.', evidence: [{ source: 'W1', quote: '555-0100' }] }] : [])]
        : [] };
      return resolveAnswer({ kind: 'research', items: [
        { label: 'Payment deadlines', terms: ['policy'], compareSources: true },
        { label: 'Support phone number', terms: ['phone'] },
      ] }, input);
    }, 'fixed', undefined, async () => [{
      url, foundUrl: url, title: 'Public policy', evidenceKind: 'page_body', text: 'Payment is due on the 25th. Call 555-0100 for support.',
      retrievedAt: new Date().toISOString(),
    }]);
    assert.deepEqual(calls, repairDuringReview ? ['review'] : ['review', 'check', 'review']);
    const turn = (await s.adminTurns()).at(-1);
    assert.ok(turn.answer.includes(difference));
    if (phoneVerified) assert.match(turn.answer, /Call 555-0100 for support/);
    else assert.match(turn.answer, /could not verify “Support phone number”/);
    assert.equal(turn.sources.length, 2);
  }
});

test('E10: 別の質問の検索が空でも、点検で補った比較を検索する', async () => {
  const s = await setup();
  const question = 'Compare our payment deadline with the public policy and tell me the difference. What is the support phone number?';
  const localDeadline = 'Our deadline is the 20th.';
  const difference = 'The public deadline is five days later.';
  const url = 'https://help.example.test/payment-policy';
  const searched: string[][] = [];
  await answerJob(await s.post(question), s.rpc, async (_, input) => {
    if (input.reviewComparison) {
      const draft = input.reviewComparison.map(row => row.text);
      if (draft.includes(difference)) {
        assert.deepEqual(draft, [localDeadline, '', difference]);
        return { kind: 'coverage', missing: [] };
      }
      assert.deepEqual(draft, [localDeadline, '']);
      return { kind: 'coverage', missing: ['difference'] };
    }
    if (input.checkItems) return { kind: 'findings', findings: input.checkItems.some(item => item.item === 3)
      ? [{ item: 3, text: difference, evidence: [{ source: 'S1', quote: '翌月20日' }, { source: 'W1', quote: '25th' }] }] : [] };
    return { kind: 'research', terms: ['policy'], items: [
      { label: 'Payment deadline' }, { label: 'Support phone number', terms: ['phone'] },
    ], findings: [{ item: 1, text: localDeadline, evidence: [{ source: 'S1', quote: '翌月20日' }] }] };
  }, 'fixed', undefined, async (_job, _token, _terms, _start, _deadline, _goal, targets) => {
    searched.push(...targets ?? []);
    return targets?.some(words => words.includes('policy'))
      ? [{ url, foundUrl: url, title: 'Payment policy', evidenceKind: 'page_body', text: '25th', retrievedAt: new Date().toISOString() }] : [];
  });
  assert.ok(searched.some(words => words.includes('policy')));
  const turn = (await s.adminTurns()).at(-1);
  assert.ok(turn.answer.includes(difference));
  assert.equal(turn.sources.length, 2);
});

test('E10: 前の点検で空だった比較項目が最後の検索で埋まったら差分を点検する', async () => {
  const s = await setup();
  const question = 'How many days apart are our payment deadline and the public policy, and what is the support phone number?';
  const comparisonQuestion = 'How many days apart are our payment deadline and the public policy';
  const deadlines = ['Our deadline is the 20th.', 'The public policy sets the 25th.'];
  const difference = 'Our deadline is five days earlier.';
  const phone = 'Call 555-0100 for support.';
  const reviews: string[][] = [];
  const searches: string[][][] = [];
  const page = (path: string, text: string) => {
    const url = 'https://help.example.test/' + path;
    return { url, foundUrl: url, title: path, evidenceKind: 'page_body' as const, text, retrievedAt: new Date().toISOString() };
  };
  await answerJob(await s.post(question), s.rpc, async (_, input) => {
    const evidence = [{ source: 'S1', quote: '翌月20日' }, { source: 'W2', quote: 'the 25th' }];
    if (input.reviewComparison) {
      const draft = input.reviewComparison.map(row => row.text);
      reviews.push(draft);
      if (!draft[0]) return { kind: 'coverage', missing: [] };
      return { kind: 'coverage', missing: [comparisonQuestion],
        findings: [{ item: 1, text: difference, evidence }] };
    }
    if (!input.checkItems) return { kind: 'research', items: [
      { label: 'Deadline comparison', terms: ['policy'], compareSources: true },
      { label: 'Support phone number', terms: ['phone'] },
    ] };
    return { kind: 'findings', findings: input.pages!.length === 1
      ? [{ item: 2, text: phone, evidence: [{ source: 'W1', quote: '555-0100' }] }]
      : [{ item: 1, text: deadlines.join(' '), evidence: evidence.map((ref, i) => ({ ...ref, claim: deadlines[i] })) }] };
  }, 'fixed', undefined, async (_job, _token, _terms, _start, _deadline, _goal, targets) => {
    searches.push(targets ?? []);
    return searches.length === 1 ? [page('Support', phone)] : [page('Policy', deadlines[1])];
  });
  assert.equal(searches.length, 2);
  assert.deepEqual(reviews, [['', phone], [deadlines.join(' '), phone]]);
  const turn = (await s.adminTurns()).at(-1);
  assert.ok(turn.answer.includes(difference));
  assert.ok(turn.answer.includes(phone));
  assert.equal(turn.sources.length, 3);
});

test('E10: 取得済みページでの再照合が値の再掲だけなら、確定前の点検で差分を補うか未確認に戻す', async () => {
  const s = await setup();
  const question = 'Compare our payment deadline with the public policy and tell me the difference.';
  const text = 'Our deadline is the 20th. The public deadline is the 25th.';
  const conclusion = 'Our deadline is five days earlier.';
  const url = 'https://help.example.test/billing';
  const evidence = [{ source: 'S1', quote: '翌月20日' }, { source: 'W1', quote: 'the 25th' }];
  const deadlines = ['Our deadline is the 20th.', 'The public deadline is the 25th.'];
  for (const canComplete of [true, false]) {
    let reviews = 0;
    let reassessments = 0;
    await answerJob(await s.post(question), s.rpc, async (_, input) => {
      if (input.reviewComparison) {
        reviews++;
        const draft = input.reviewComparison.map(row => row.text);
        assert.deepEqual(draft, reviews === 1 ? [text] : [text, text]);
        return { kind: 'coverage', missing: [reviews === 1 ? 'difference' : 'tell me the difference'], findings: (reviews > 1 && canComplete)
          ? [{ item: 1, text: conclusion, evidence }] : [] };
      }
      if (input.checkItems) {
        const item = input.checkItems[0].item;
        if (item === 2) reassessments++;
        return { kind: 'findings', findings: [{ item, text, evidence: evidence.map((ref, i) => ({ ...ref, claim: deadlines[i] })) }] };
      }
      return { kind: 'research', items: [{ label: 'Deadlines', terms: ['policy'], compareSources: true }] };
    }, 'fixed', undefined, async () => [{
      url, foundUrl: url, title: 'Public policy', evidenceKind: 'page_body', text: deadlines[1], retrievedAt: new Date().toISOString(),
    }]);
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(reviews, 2);
    assert.equal(reassessments, 1);
    assert.equal(turn.answer.split(text).length, 2);
    if (canComplete) assert.ok(turn.answer.includes(conclusion));
    else {
      assert.doesNotMatch(turn.answer, /five days/);
      assert.match(turn.answer, /difference/);
    }
  }
});

test('E10: 一つの比較依頼が二つの差分に分かれても、確認できた差分を残す', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'en' })).status, 200);
  const title = 'Fees';
  const internal = 'Our shipping fee is $20.';
  const external = 'The public shipping fee is $25.';
  assert.equal((await s.call(s.documents, actor, { title, text: internal, publish: true })).status, 201);
  const question = 'Compare our fees with the public policy. What is the difference in shipping fees and the difference in annual fees?';
  const difference = 'Our shipping fee is $5 lower.';
  const url = 'https://help.example.test/fees';
  let reviews = 0;
  await answerJob(await s.post(question), s.rpc, async (_, input) => {
    const internalId = 'S' + (input.sources.findIndex(source => source.title === title) + 1);
    const evidence = [{ source: internalId, quote: internal }, { source: 'W1', quote: external }];
    if (input.reviewComparison) {
      if (++reviews === 1) return { kind: 'coverage', missing: ['difference'] };
      return { kind: 'coverage', missing: ['difference in shipping fees', 'difference in annual fees'],
        findings: [{ item: 1, text: difference, evidence }] };
    }
    if (!input.checkItems) return { kind: 'research', items: [{ label: 'Fees', terms: ['policy'], compareSources: true }] };
    return { kind: 'findings', findings: input.checkItems.filter(item => item.label !== 'difference in annual fees')
      .map(({ item }) => ({ item, text: internal + ' ' + external,
        evidence: evidence.map(ref => ({ ...ref, claim: ref.quote })) })) };
  }, 'fixed', undefined, async () => [{
    url, foundUrl: url, title: 'Public policy', evidenceKind: 'page_body', text: external, retrievedAt: new Date().toISOString(),
  }]);
  assert.equal(reviews, 2);
  const turn = (await s.adminTurns()).at(-1);
  assert.ok(turn.answer.includes(difference));
  assert.match(turn.answer, /could not verify “difference in annual fees”/);
  assert.doesNotMatch(turn.answer, /could not verify “difference in shipping fees”/);
  assert.equal(turn.sources.length, 2);
});

test('E10: 期限直前や再照合の確認質問に不備がある場合も、確認済みの値と不足を返す', async t => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'en' })).status, 200);
  const question = 'Compare our payment deadline with the public policy and tell me the difference.';
  const values = ['Our deadline is the 20th.', 'The public deadline is the 25th.'];
  const url = 'https://help.example.test/payment-policy';
  const now = Date.now;
  let nearDeadline: number | undefined;
  t.mock.method(Date, 'now', () => nearDeadline ?? now());
  const rpc: Rpc = (name, args, budget) => {
    // Advance only the worker's clock during review. The database retains its real lease clock.
    if (name === 'cs_complete') nearDeadline = undefined;
    return s.rpc(name, args, budget);
  };
  for (const failure of ['deadline', 'malformed clarification']) {
    let reviews = 0;
    try {
      await answerJob(await s.post(question), rpc, async (_, input, _start, deadline) => {
        if (input.reviewComparison) {
          reviews++;
          return { kind: 'coverage', missing: ['difference'] };
        }
        if (!input.checkItems) return { kind: 'research', items: [{ label: 'Deadlines', terms: ['policy'], compareSources: true }] };
        if (input.checkItems.some(item => item.label === 'difference')) return { kind: 'clarify', text: '' };
        if (failure === 'deadline') nearDeadline = deadline! - 1500;
        return { kind: 'findings', findings: [{ item: 1, text: values.join(' '), evidence: [
          { source: 'S1', quote: '翌月20日', claim: values[0] }, { source: 'W1', quote: 'the 25th', claim: values[1] },
        ] }] };
      }, 'fixed', undefined, async () => [{
        url, foundUrl: url, title: 'Public policy', evidenceKind: 'page_body', text: values[1], retrievedAt: new Date().toISOString(),
      }]);
    } finally {
      nearDeadline = undefined;
    }
    assert.equal(reviews, failure === 'deadline' ? 0 : 1);
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.status, 'answered', failure);
    assert.ok(turn.answer.includes(values.join(' ')), failure);
    assert.match(turn.answer, /could not verify .*?(?:comparison|difference)/, failure);
    assert.equal(turn.sources.length, 2, failure);
  }
});

test('E10: 点検できない初回案は差分を外し、確認できた双方の値と出典を残す', async t => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'en' })).status, 200);
  const question = 'Compare our payment deadline with the public policy and tell me the difference.';
  const [internal, external] = ['Our deadline is the 20th.', 'The public deadline is the 25th.'];
  const wrong = 'Our deadline is four days earlier than the public deadline.';
  const correct = 'Our deadline is five days earlier than the public deadline.';
  const url = 'https://help.example.test/payment-policy';
  const refs = [{ source: 'S1', quote: '翌月20日' }, { source: 'W1', quote: external }];
  const now = Date.now;
  let nearDeadline: number | undefined;
  t.mock.method(Date, 'now', () => nearDeadline ?? now());
  const rpc: Rpc = (name, args, budget) => {
    if (name === 'cs_complete') nearDeadline = undefined;
    return s.rpc(name, args, budget);
  };
  for (const scenario of ['期限直前', '無効な点検応答', '別のラベルで未確認', '点検で修正']) {
    try {
      await answerJob(await s.post(question), rpc, async (_, input, _start, deadline) => {
        if (input.reviewComparison) {
          if (scenario === '無効な点検応答') return { kind: 'clarify', text: '' };
          return { kind: 'coverage', missing: ['the difference'], findings: scenario === '点検で修正'
            ? [{ item: 1, text: correct, evidence: refs }] : [] };
        }
        if (!input.checkItems) return { kind: 'research', items: [{ label: 'Deadline comparison', terms: ['policy'], compareSources: true }] };
        if (!input.pages?.length || !input.checkItems.some(item => item.item === 1))
          return { kind: 'findings', findings: [] };
        if (scenario === '期限直前') nearDeadline = deadline! - 1500;
        return { kind: 'findings', findings: [{ item: 1, text: [internal, external, wrong].join(' '),
          evidence: [{ ...refs[0], claim: internal }, { ...refs[1], claim: external }, ...refs.map(ref => ({ ...ref, claim: wrong }))] }] };
      }, 'fixed', undefined, async () => [{ url, foundUrl: url, title: 'Public policy',
        evidenceKind: 'page_body', text: external, retrievedAt: new Date().toISOString() }]);
    } finally {
      nearDeadline = undefined;
    }
    const turn = (await s.adminTurns()).at(-1);
    assert.ok(turn.answer.includes(internal) && turn.answer.includes(external), scenario);
    assert.ok(!turn.answer.includes(wrong), scenario);
    if (scenario === '点検で修正') assert.ok(turn.answer.includes(correct), scenario);
    else assert.match(turn.answer, /could not verify .*?(?:comparison|difference)/, scenario);
    assert.equal(turn.sources.length, 2, scenario);
    const visitor = (await s.turns()).at(-1);
    assert.ok(visitor.sources[0].offsets.includes(visitor.answer.indexOf(external) + external.length), scenario);
  }
});

test('E10: 公開出典を取得できない通常回答と調査回答から、比較の結論だけを除く', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'en' })).status, 200);
  const question = 'How many days earlier is our deadline than the public policy?';
  const local = 'Our deadline is the 20th.';
  const unverified = 'Our deadline comes four days before the public deadline.';
  const fact = { source: 'S1', quote: '翌月20日', claim: local };
  for (const mode of ['direct', 'direct with both cited', 'research']) {
    const evidence = mode === 'direct' ? [fact] : [fact, { ...fact, claim: unverified }];
    const text = local + ' ' + unverified;
    await answerJob(await s.post(question), s.rpc, async (_, input) => {
      if (mode !== 'research') return { kind: 'answer', text, evidence, cited: [input.sources[0].id] };
      if (input.checkItems) return { kind: 'findings', findings: [] };
      return { kind: 'research', items: [{ label: 'Deadline difference', compareSources: true }],
        findings: [{ item: 1, text, evidence }] };
    }, 'fixed');
    const turn = (await s.adminTurns()).at(-1);
    assert.ok(turn.answer.startsWith(local), mode);
    assert.doesNotMatch(turn.answer, /four days/, mode);
    assert.match(turn.answer, /could not verify/, mode);
    assert.equal(turn.sources.length, 1, mode);
  }
});

test('E10: 比較指定がない短い差分も、点検が未確認にした場合は表示しない', async () => {
  const s = await setup();
  const question = '社内の支払期限を公開規定と照合し、差が何日か教えてください。';
  const url = 'https://help.example.test/billing';
  const policy = '支払期限は翌月25日です。';
  const wrong = '差は4日です。';
  await answerJob(await s.post(question), s.rpc, async (_, input) => {
    if (input.reviewComparison) return { kind: 'coverage', missing: ['差が何日か'] };
    if (!input.checkItems) return { kind: 'research', items: [{ label: '支払期限の差', terms: ['公開規定'] }] };
    return { kind: 'findings', findings: input.pages?.length && input.checkItems.some(i => i.item === 1) ?
      [{ item: 1, text: wrong, evidence: [{ source: 'S1', quote: '翌月20日' }, { source: 'W1', quote: policy }] }] : [] };
  }, 'fixed', undefined, async () => [{ url, foundUrl: url, title: '公開規定',
    evidenceKind: 'page_body', text: policy, retrievedAt: new Date().toISOString() }]);
  assert.ok(!(await s.adminTurns()).at(-1).answer.includes(wrong));
});

test('E10: 点検は元の項目番号で対応付け、他の差分を保ち、値だけの補足を未確認にする', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'en' })).status, 200);
  const deadlineGap = 'how many days earlier the deadline is';
  const feeGap = 'which late fee is higher';
  const question = 'Compare our payment rules with the public policy. Tell me ' + deadlineGap + ' and ' + feeGap + '.';
  const url = 'https://help.example.test/payment-policy';
  const internal = 'Our deadline is the 20th.';
  const external = 'The public deadline is the 25th.';
  const right = 'Our deadline is five days earlier than the public deadline.';
  const wrong = 'Our deadline is four days earlier than the public deadline.';
  const refs = [{ source: 'S1', quote: '翌月20日' }, { source: 'W1', quote: external }];
  for (const scenario of ['other gap', 'new label', 'legacy label', 'values only']) {
    let checkedAgain = false;
    let reviewed = false;
    await answerJob(await s.post(question), s.rpc, async (_, input) => {
      if (input.reviewComparison) {
        assert.equal(input.reviewComparison[0].item, 1);
        reviewed = true;
        const missing = scenario === 'other gap' ? [{ span: feeGap, item: 2 }]
          : scenario === 'legacy label' ? [deadlineGap] : [{ span: deadlineGap, item: 1 }];
        const findings = scenario === 'other gap' ? []
          : [{ item: 1, text: scenario === 'values only' ? 'Our deadline is the 20th and the public deadline is the 25th.' : right,
            evidence: refs }];
        return { kind: 'coverage', missing, findings };
      }
      if (!input.checkItems) return { kind: 'research', items: [
        { label: 'Deadline difference', terms: ['policy'], compareSources: true },
        ...(scenario === 'other gap' ? [{ label: 'Late fees', terms: ['fee'], compareSources: true }] : []),
      ] };
      if (reviewed) {
        checkedAgain = true;
        return { kind: 'findings', findings: [] };
      }
      const value = scenario === 'other gap' ? right : wrong;
      return { kind: 'findings', findings: [{ item: 1, text: internal + ' ' + external + ' ' + value,
        evidence: [{ ...refs[0], claim: internal }, { ...refs[1], claim: external }, ...refs.map(ref => ({ ...ref, claim: value }))] }] };
    }, 'fixed', undefined, async () => [{ url, foundUrl: url, title: 'Public policy',
      evidenceKind: 'page_body', text: external, retrievedAt: new Date().toISOString() }]);
    const turn = (await s.adminTurns()).at(-1);
    assert.doesNotMatch(turn.answer, /four days|could not verify “Deadline difference”/, scenario);
    assert.equal(turn.answer.includes(right), scenario !== 'values only', scenario);
    if (scenario === 'values only') {
      assert.equal(checkedAgain, true);
      assert.match(turn.answer, /could not verify “how many days earlier the deadline is”/);
    }
    if (scenario === 'other gap') assert.match(turn.answer, /could not verify “which late fee is higher”/);
    assert.equal(turn.sources.length, 2, scenario);
  }
});

test('E10: 社内資料同士の比較は公開出典なしで点検して補える', async () => {
  const s = await setup();
  const title = 'Consulting guide';
  const consulting = 'Consulting invoices are due on the 25th.';
  assert.equal((await s.call(s.documents, actor, { title, text: consulting, publish: true })).status, 201);
  const span = 'How many days earlier is the shipping invoice due';
  const answer = 'Shipping invoices are due five days earlier than consulting invoices.';
  await answerJob(await s.post('Compare the deadlines in our two internal guides. ' + span + '?'), s.rpc, async (_, input) => {
    const id = 'S' + (input.sources.findIndex(src => src.title === title) + 1);
    const billing = 'S' + (input.sources.findIndex(src => src.text.includes('翌月20日')) + 1);
    const evidence = [{ source: billing, quote: '翌月20日' }, { source: id, quote: consulting }];
    if (input.reviewComparison) return { kind: 'coverage', missing: [{ span }],
      findings: [{ item: 1, text: answer, evidence }] };
    assert.equal(input.checkItems, undefined);
    return { kind: 'research', items: [{ label: 'Shipping deadline' }, { label: 'Consulting deadline' }], findings: [
      { item: 1, text: 'Shipping invoices are due on the 20th.', evidence: [evidence[0]] },
      { item: 2, text: consulting, evidence: [evidence[1]] },
    ] };
  }, 'fixed');
  const turn = (await s.adminTurns()).at(-1);
  assert.ok(turn.answer.includes(answer));
  assert.equal(turn.sources.length, 2);
  assert.ok(turn.sources.every((source: { kind: string }) => source.kind !== 'web'));
});

test('E10: 社内比較の初回案と訂正案で両方の根拠を求める', async () => {
  const s = await setup();
  const consulting = 'Consulting invoices are due on the 30th.';
  assert.equal((await s.call(s.documents, actor, { title: 'Consulting', text: consulting, publish: true })).status, 201);
  const question = 'Compare the payment deadlines in our shipping and consulting guides.';
  const wrong = 'Shipping invoices are due five days earlier than consulting invoices.';
  const right = 'Shipping invoices are due ten days earlier than consulting invoices.';
  for (const mode of ['draft', 'repair', 'both']) {
    await answerJob(await s.post(question), s.rpc, async (_, input) => {
      const shipping = { source: 'S' + (input.sources.findIndex(src => src.text.includes('翌月20日')) + 1), quote: '翌月20日' };
      const other = { source: 'S' + (input.sources.findIndex(src => src.text.includes(consulting)) + 1), quote: consulting };
      const incomplete = { item: 1, text: wrong, evidence: mode === 'draft' ? [shipping] : [shipping, shipping] };
      if (input.reviewComparison) return mode === 'draft' ? { kind: 'coverage', missing: [] } :
        { kind: 'coverage', missing: [{ span: question, item: 1 }],
          findings: [mode === 'both' ? { item: 1, text: right, evidence: [shipping, other] } : incomplete] };
      if (input.checkItems) return { kind: 'findings', findings: [incomplete] };
      return { kind: 'research', items: [{ label: question, compareDocuments: true }],
        findings: [mode === 'draft' ? incomplete : { item: 1, text: 'Shipping invoices are due on the 20th.', evidence: [shipping] }] };
    }, 'fixed');
    const turn = (await s.adminTurns()).at(-1);
    assert.ok(!turn.answer.includes(wrong), mode);
    assert.equal(turn.answer.includes(right), mode === 'both', mode);
    if (mode === 'both') assert.equal(turn.sources.length, 2);
  }
});

for (const direct of [true, false]) {
  test('E10: ' + (direct ? '通常回答' : '調査回答') + 'で二つのガイドの比較には別々の資料を必要とする', async () => {
    const s = await setup();
    const shipping = 'Shipping invoices are due on the 20th.';
    const frequency = 'Shipping invoices are calculated monthly.';
    const consulting = 'Consulting invoices are due on the 30th.';
    const question = 'Compare the deadlines in our shipping and consulting guides.';
    const answer = 'Shipping invoices are due ten days earlier than consulting invoices.';
    for (const [title, text] of [
      ['Shipping', '# Shipping deadline\n' + shipping + '\n# Billing frequency\n' + frequency],
      ['Consulting', consulting],
    ]) assert.equal((await s.call(s.documents, actor, { title, text, publish: true })).status, 201);
    for (const second of [consulting, frequency, '', ...(direct ? ['no evidence'] : [])]) {
      await answerJob(await s.post(question), s.rpc, async (_, input) => {
        const evidence = [shipping, second].filter(q => q && q !== 'no evidence').map(quote => ({
          source: 'S' + (input.sources.findIndex(src => src.text.includes(quote)) + 1), quote,
        }));
        if (direct) return resolveAnswer({ kind: 'answer', text: answer, cited: evidence.map(ref => ref.source),
          ...(second !== 'no evidence' && { evidence }) }, input);
        const findings = [{ item: 1, text: answer, evidence }];
        if (input.reviewComparison) return { kind: 'coverage', missing: [] };
        if (input.checkItems) return { kind: 'findings', findings };
        return { kind: 'research', items: [{ label: 'Deadline difference', compareDocuments: true }], findings };
      }, 'fixed');
      const turn = (await s.adminTurns()).at(-1);
      assert.equal(turn.answer.includes(answer), second === consulting, second);
      assert.equal(turn.sources.length, second === consulting ? 2 : 0, second);
    }
  });
}

function comparisonModel(direct: boolean, items: { label: string; claims: [string, string[]][]; compare?: boolean }[]): Generate {
  return async (_, input) => {
    if (input.reviewComparison) return { kind: 'coverage', missing: [] };
    const findings = items.map(({ claims }, index) => ({
      item: index + 1, text: claims.map(([claim]) => claim).join(' '),
      evidence: claims.flatMap(([claim, quotes]) => quotes.map(quote => {
        const source = input.sources.findIndex(src => src.text.includes(quote));
        assert.ok(source >= 0, quote);
        return { source: 'S' + (source + 1), quote, claim };
      })),
    }));
    if (direct) {
      const evidence = findings.flatMap(row => row.evidence);
      return resolveAnswer({ kind: 'answer', text: findings.map(row => row.text).join(' '),
        cited: [...new Set(evidence.map(ref => ref.source))], evidence }, input);
    }
    if (input.checkItems) return { kind: 'findings', findings };
    return { kind: 'research', items: items.map(({ label, compare = true }) => ({ label, compareDocuments: compare })), findings };
  };
}

test('E10: 単独質問を添えても比較の結論には指定された二つのガイドが必要', async () => {
  const s = await setup();
  const standard = 'The Standard account has a 1 GB storage limit.';
  const old = 'The Express account has a 2 GB storage limit.';
  const current = 'The Express account has a 4 GB storage limit.';
  const oldPair = 'The Standard and Express account storage limits are 1 and 2 GB, respectively.';
  for (const [title, text] of [['Standard guide', [standard, old, oldPair].join(' ')], ['Express guide', current]])
    assert.equal((await s.call(s.documents, actor, { title, text, publish: true })).status, 201);
  const compare = 'Compare the storage allowances for Standard and Express in their separate guides.';
  const fact = 'What is the Express account storage limit?';
  for (const valid of [false, true]) {
    const difference = 'The Express account has a ' + (valid ? 3 : 1) + ' GB higher storage limit than the Standard account.';
    await answerJob(await s.post(compare + ' ' + fact), s.rpc, comparisonModel(true, [
      { label: compare, claims: [[difference, [standard, valid ? current : old]]] },
      { label: fact, compare: false, claims: [[current, [current]]] },
    ]), 'fixed');
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.answer.includes(difference), valid, turn.answer);
    assert.ok(turn.answer.includes(current));
    if (!valid) assert.deepEqual(turn.sources.map((src: { title: string }) => src.title), ['Express guide']);
  }
  await answerJob(await s.post(fact + ' ' + compare), s.rpc, comparisonModel(true, [
    { label: fact, compare: false, claims: [[current, [current]]] },
    { label: compare, claims: [[oldPair, [oldPair]]] },
  ]), 'fixed');
  const turn = (await s.adminTurns()).at(-1);
  assert.ok(turn.answer.includes(current) && !turn.answer.includes(oldPair), turn.answer);
  assert.deepEqual(turn.sources.map((src: { title: string }) => src.title), ['Express guide']);
});

for (const direct of [true, false]) {
  const mode = direct ? '通常回答' : '調査回答';
  test('E10: ' + mode + 'で数字付きのプラン名と日本語の対象にそれぞれの値を対応付ける', async () => {
    const s = await setup();
    for (const [question, a, b, correct, swapped] of [
      ['Compare the storage allocations in our Tier 1 and Tier 2 guides.',
        'Tier 1 includes 100 GB of storage.', 'Tier 2 includes 200 GB of storage.',
        'Tier 1 and Tier 2 include 100 and 200 GB of storage, respectively.',
        'Tier 1 and Tier 2 include 200 and 100 GB of storage, respectively.'],
      ['Compare device limits in our Level 1 and Level 2 guides.',
        'Level 1 supports 2 devices.', 'Level 2 supports 1 device.',
        'Level 1 supports 2 devices while Level 2 supports 1 device.',
        'Level 1 supports 1 device while Level 2 supports 2 devices.'],
      ['Compare the device allowances in the Tier 1 and Tier 10 guides.',
        'Tier 1 supports 4 devices.', 'Tier 10 supports 8 devices.',
        'Tier 1 and Tier 10 support 4 and 8 devices, respectively.',
        'Tier 1 and Tier 10 support 4 and 0 devices, respectively.'],
      ['Compare the prices and device allowances in the Basic and Pro guides.',
        'The Basic plan is $10 for 3 devices.', 'The Pro plan is $20 for 8 devices.',
        'The Basic plan is $10 for 3 devices and the Pro plan is $20 for 8 devices.',
        'The Basic plan is $999 for 3 devices and the Pro plan is $888 for 8 devices.'],
      ['標準ガイドと速達ガイドの上限を比較してください。',
        '標準プランの上限は10件です。', '速達プランの上限は20件です。',
        '標準プランと速達プランの上限は、それぞれ10件と20件です。',
        '標準プランと速達プランの上限は、それぞれ20件と10件です。'],
    ]) {
      for (const text of [a, b]) assert.equal((await s.call(s.documents, actor, { title: text, text, publish: true })).status, 201);
      for (const claim of [swapped, correct]) {
        await answerJob(await s.post(question), s.rpc, comparisonModel(direct, [
          { label: question, claims: [[claim, [b, a]]] },
        ]), 'fixed');
        const turn = (await s.adminTurns()).at(-1);
        assert.equal(turn.answer.includes(claim), claim === correct, claim);
        assert.equal(turn.sources.length, claim === correct ? 2 : 0);
      }
    }
  });

  test('E10: ' + mode + 'で台数・価格・課金期間とプラン名の数字を区別する', async () => {
    const s = await setup();
    for (const [question, a, b, cases] of [
      ['Compare monthly prices in the Basic and Pro guides.',
        'The Basic plan costs $19 a month.', 'The Pro plan costs $59 a month.', [
          ['The Basic and Pro plans cost $19 and $59 per year, respectively.', false],
          ['The Basic and Pro plans cost $19 and $59 per month, respectively.', true],
          ['The Basic and Pro plans cost $19 per month and $59 per month, respectively.', true],
          ['The Pro plan costs $400 more per month than Basic.', false],
          ['The Pro plan costs $40 more per year than Basic.', false],
          ['The Basic plan costs $40 more per month than Pro.', false],
          ['The Pro plan costs $40 more per month than Basic.', true],
          ['The Basic plan costs $40 less per month than Pro.', true],
        ]],
      ['Compare the prices and device allowances in the Basic and Pro guides.',
        'The Basic plan is $10 for 3 devices.', 'The Pro plan is $20 for 8 devices.', [
          ['The Basic plan is available for 3 devices at $10 and the Pro plan is available for 8 devices at $20.', true],
          ['The Basic plan is available for 10 devices at $3 and the Pro plan is available for 20 devices at $8.', false],
          ['The Basic plan is $999 for 3 devices and the more expensive Pro plan is $888 for 8 devices.', false],
          ['The Basic plan is $10 for 3 devices and the more expensive Pro plan is $20 for 8 devices.', true],
        ]],
      ['Compare the device allowances in the Basic 1.5 and Pro 2.5 guides.',
        'Basic 1.5 supports 4 devices.', 'Pro 2.5 supports 8 devices.', [
          ['Basic 1.5 and Pro 2.5 support 5 and 5 devices, respectively.', false],
          ['Basic 1.5 and Pro 2.5 support 4 and 8 devices, respectively.', true],
        ]],
      ['Compare the prices in the 2025 Basic and 2026 Pro guides.',
        'The 2025 Basic plan costs $19 per month.', 'The 2026 Pro plan costs $59 per month.', [
          ['2025 Basic plan costs $19 per month and 2026 Pro plan costs $59 per month.', true],
          ['2026 Basic plan costs $19 per month and 2025 Pro plan costs $59 per month.', false],
        ]],
    ] satisfies [string, string, string, [string, boolean][]][]) {
      for (const text of [a, b]) assert.equal((await s.call(s.documents, actor, { title: text, text, publish: true })).status, 201);
      for (const [claim, valid] of cases) {
        await answerJob(await s.post(question), s.rpc, comparisonModel(direct, [
          { label: question, claims: [[claim, [b, a]]] },
        ]), 'fixed');
        const turn = (await s.adminTurns()).at(-1);
        assert.equal(turn.answer.includes(claim), valid, claim);
        assert.equal(turn.sources.length, valid ? 2 : 0, claim);
      }
    }
  });

  test('E10: ' + mode + 'で表記・言語・単位が異なる比較と月をまたぐ日数をそのまま示す', async () => {
    const s = await setup();
    const monthly = 'Compare the prices in the Basic and Pro guides.';
    const deadlines = 'Compare the deadlines in the Basic and Pro guides.';
    const a = 'The monthly fee for the Basic plan is $19.00.', b = 'The monthly fee for the Pro plan is $59.00.';
    const april = 'The Basic deadline is April 30.', may = 'The Pro deadline is May 5.';
    const ja = '通常プランの容量は1000 MBです。', jb = '拡張プランの容量は2000 MBです。';
    for (const [title, text] of [['Basic guide', [a, april, ja].join(' ')], ['Pro guide', [b, may, jb].join(' ')]])
      assert.equal((await s.call(s.documents, actor, { title, text, publish: true })).status, 201);
    for (const [label, claim, quotes] of [
      [monthly, 'The Basic and Pro plans cost $19 and $59 per month, respectively.', [a, b]],
      [monthly, 'The Pro plan costs $40 more per month than Basic.', [a, b]],
      [monthly, 'The Basic and Pro plans cost $228 and $708 per year, respectively.', [a, b]],
      [monthly, 'The Pro plan costs $480 more per year than Basic.', [a, b]],
      [deadlines, 'The Pro deadline is 5 days later than the Basic deadline.', [april, may]],
      [deadlines, 'The Basic and Pro deadlines are April 30 and May 5, respectively.', [april, may]],
      ['Compare the storage limits in the Basic and Pro guides.',
        'The Standard and Extended plans include 1 and 2 GB, respectively.', [ja, jb]],
    ] satisfies [string, string, string[]][]) {
      await answerJob(await s.post(label), s.rpc, comparisonModel(direct, [{ label, claims: [[claim, quotes]] }]), 'fixed');
      const turn = (await s.adminTurns()).at(-1);
      assert.equal(turn.answer, claim);
      assert.equal(turn.sources.length, 2);
    }
  });

  test('E10: ' + mode + 'で三資料の比較を二つの差額に分けて各文の出典を確認する', async () => {
    const s = await setup();
    const label = 'Compare the monthly prices in the Basic, Plus, and Pro guides.';
    const a = 'Basic costs $10 a month.', b = 'Plus costs $30 a month.', c = 'Pro costs $70 a month.';
    const first = 'Plus costs $20 more per month than Basic.', second = 'Pro costs $40 more per month than Plus.';
    for (const [title, text] of [['Basic guide', a], ['Plus guide', b], ['Pro guide', c]])
      assert.equal((await s.call(s.documents, actor, { title, text, publish: true })).status, 201);
    await answerJob(await s.post(label), s.rpc, comparisonModel(direct, [
      { label, claims: [[first, [a, b]], [second, [b, c]]] },
    ]), 'fixed');
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.answer, first + ' ' + second);
    assert.equal(turn.sources.length, 3);
  });

  test('E10: ' + mode + 'で三冊を指定した質問に別のガイドの旧価格を流用しない', async () => {
    const s = await setup();
    const question = 'Compare the monthly prices in the Basic, Plus, and Pro guides.';
    const basic = 'The Basic plan costs $19 per month.', pro = 'The Pro plan costs $59 per month.';
    const old = 'The Plus plan costs $29 per month.', current = 'The Plus plan costs $39 per month.';
    for (const [title, text] of [['Basic guide', basic + ' ' + old], ['Plus guide', current], ['Pro guide', pro]])
      assert.equal((await s.call(s.documents, actor, { title, text, publish: true })).status, 201);
    for (const [claim, plus, valid] of [
      ['The Basic, Plus, and Pro plans cost $19, $29, and $59 per month, respectively.', [old], false],
      ['The Basic, Plus, and Pro plans cost $19, $29, and $59 per month, respectively.', [old, current], false],
      ['The Basic, Plus, and Pro plans cost $19, $39, and $59 per month, respectively.', [current], true],
      ['The Basic plan costs $999, the Plus plan costs $39, and the Pro plan costs $59 per month.', [current], false],
      ['The Basic plan costs $19, the Plus plan costs $39, and the Pro plan costs $59 per month.', [current], true],
    ] satisfies [string, string[], boolean][]) {
      await answerJob(await s.post(question), s.rpc, comparisonModel(direct, [
        { label: question, claims: [[claim, [pro, ...plus, basic]]] },
      ]), 'fixed');
      const turn = (await s.adminTurns()).at(-1);
      assert.equal(turn.answer.includes(claim), valid, claim);
      assert.equal(turn.sources.length, valid ? 3 : 0, claim);
    }
  });

  test('E10: ' + mode + 'で三つ以上の比較対象でも先頭からすべての値と対応を確認する', async () => {
    const s = await setup();
    const question = 'Compare the monthly prices in the Basic, Plus, and Pro guides.';
    const quotes = ['The Basic plan costs $19 per month.', 'The Plus plan costs $29 per month.', 'The Pro plan costs $59 per month.'];
    for (const text of quotes) assert.equal((await s.call(s.documents, actor, { title: text, text, publish: true })).status, 201);
    for (const amounts of ['$999, $29, and $59', '$29, $19, and $59', '$19, $29, and $59']) {
      const claim = 'The Basic, Plus, and Pro plans cost ' + amounts + ' per month, respectively.';
      await answerJob(await s.post(question), s.rpc, comparisonModel(direct, [
        { label: question, claims: [[claim, quotes.toReversed()]] },
      ]), 'fixed');
      const turn = (await s.adminTurns()).at(-1);
      const accepted = amounts === '$19, $29, and $59';
      assert.equal(turn.answer.includes(claim), accepted, claim);
      assert.equal(turn.sources.length, accepted ? 3 : 0);
    }
  });

  test('E10: ' + mode + 'でmanualとguideを指定した比較には両方の資料を必要とする', async () => {
    const s = await setup();
    const standard = 'The Standard account has a 1 GB storage limit.';
    const old = 'The Express account has a 2 GB storage limit.';
    const current = 'The Express account has a 4 GB storage limit.';
    for (const [title, text] of [['Standard manual', standard + ' ' + old], ['Express guide', current]])
      assert.equal((await s.call(s.documents, actor, { title, text, publish: true })).status, 201);
    for (const question of [
      'Compare the storage limits stated in the Standard manual and the Express guide.',
      'Compare the Standard manual’s storage limit and the Express guide’s storage limit.',
      "Compare the Standard manual's storage limit and the Express guide's storage limit.",
    ]) for (const valid of [false, true]) {
      const claim = 'The Express account has a ' + (valid ? 3 : 1) + ' GB higher storage limit than the Standard account.';
      await answerJob(await s.post(question), s.rpc, comparisonModel(direct, [
        { label: question, claims: [[claim, [standard, valid ? current : old]]] },
      ]), 'fixed');
      const turn = (await s.adminTurns()).at(-1);
      assert.equal(turn.answer.includes(claim), valid);
      assert.equal(turn.sources.length, valid ? 2 : 0);
    }
  });

  test('E10: ' + mode + 'で保存できるファイル数と比較に使う資料数を区別する', async () => {
    const s = await setup();
    const first = 'A Standard account can store 10 files.', second = 'An Express account can store 20 files.';
    const answer = 'An Express account can store ten more files than a Standard account.';
    const question = 'Compare how many files Standard and Express accounts can store according to our storage guide.';
    assert.equal((await s.call(s.documents, actor, { title: 'Storage guide', text: first + ' ' + second, publish: true })).status, 201);
    for (const request of [question, 'Compare the limits for uploaded files in the Standard and Express plans according to the storage guide.',
      'Compare the file storage limits for Standard and Express accounts according to our storage guide.']) {
      await answerJob(await s.post(request), s.rpc, comparisonModel(direct, [
        { label: request, claims: [[answer, [first, second]]] },
      ]), 'fixed');
      const turn = (await s.adminTurns()).at(-1);
      assert.equal(turn.answer, answer);
      assert.equal(turn.sources.length, 1);
    }
  });

  test('E10: ' + mode + 'で同じプランの別の質問に資料間の比較条件を流用しない', async () => {
    const s = await setup();
    const a = 'The Standard plan permits returns within 14 days.';
    const b = 'The Express plan permits returns within 30 days.';
    const cost = 'The Standard plan is $10 per month, and its annual option is $100.';
    const price1 = 'The Standard plan costs $10 per month.', price2 = 'The Express plan costs $15 per month.';
    for (const [title, text] of [['Standard guide', a + ' ' + cost], ['Express guide', b], ['Pricing guide', price1 + ' ' + price2]])
      assert.equal((await s.call(s.documents, actor, { title, text, publish: true })).status, 201);
    const returns = 'Compare the Standard and Express refund rules across our Standard and Express guides.';
    const fees = 'Compare the Standard and Express fees in the pricing guide.';
    const refund = 'The Express plan allows returns for 16 days longer than the Standard plan.';
    const difference = 'The Express plan costs $5 more than the Standard plan.';
    for (const separate of [true, false]) {
      const question = returns + ' ' + (separate ? 'What does the Standard plan cost?' : fees);
      const expected = separate ? cost : difference;
      await answerJob(await s.post(question), s.rpc, comparisonModel(direct, [
        { label: returns, claims: [[refund, [a, b]]] },
        { label: separate ? 'Standard plan cost' : fees, compare: !separate, claims: [[expected, separate ? [cost] : [price2, price1]]] },
      ]), 'fixed');
      assert.equal((await s.adminTurns()).at(-1).answer, refund + (direct ? ' ' : '\n') + expected);
    }
  });

  test('E10: ' + mode + 'で桁区切りと一文にそろう二つの値を扱う', async () => {
    const s = await setup();
    const a = 'The Bronze plan allows 1250 MB of storage.', b = 'The Silver plan allows 2500 MB of storage.';
    const combined = 'The Bronze and Silver plans allow 3 and 8 devices, respectively.';
    const bronze = 'Bronze accounts support 3 devices.', silver = 'Silver accounts support 8 devices.';
    const paragraph = 'The rules apply to subscriptions. ' + combined + ' Contact the administrator for details.';
    for (const [title, text] of [['Bronze guide', a], ['Silver guide', b], ['Bronze and Silver device guide', [paragraph, bronze, silver].join(' ')]])
      assert.equal((await s.call(s.documents, actor, { title, text, publish: true })).status, 201);
    const storage = 'Compare the storage allowances in our Bronze and Silver guides.';
    const devices = 'Compare the device limits for Bronze and Silver according to the device guide.';
    for (const [question, answer, quotes, accepted] of [
      [storage, 'The Bronze and Silver storage allowances are 1,250 MB and 2,500 MB, respectively.', [b, a], true],
      [storage, 'The Bronze and Silver storage allowances are 2,500 MB and 1,250 MB, respectively.', [b, a], false],
      [devices, combined, [combined], true],
      [devices, combined, [paragraph], true],
      [devices, 'The Bronze and Silver plans allow 8 and 3 devices, respectively.', [paragraph], false],
      [devices, 'The Bronze and Silver plans allow 8 and 3 devices, respectively.', [combined], false],
      [devices, combined, [silver, bronze], true],
      [devices, 'The Bronze and Silver plans allow 8 and 3 devices, respectively.', [silver, bronze], false],
      ['Compare device limits in our Bronze and Silver guides.', combined, [combined], false],
    ] satisfies [string, string, string[], boolean][]) {
      await answerJob(await s.post(question), s.rpc, comparisonModel(direct, [
        { label: question, claims: [[answer, quotes]] },
      ]), 'fixed');
      assert.equal((await s.adminTurns()).at(-1).answer.includes(answer), accepted, answer);
    }
  });

  test('E10: ' + mode + 'で二資料間の比較と一資料内の比較を個別に検証する', async () => {
    const s = await setup();
    const shipping = 'Shipping invoices are due on the 20th.', consulting = 'Consulting invoices are due on the 30th.';
    const frequency = 'Shipping invoices are calculated monthly.';
    const charge = 'The shipping flat fee is 100 dollars.', vat = 'The shipping VAT charge is 10 dollars.';
    for (const [title, text] of [
      ['Shipping', '# Shipping deadline\n' + shipping + '\n# Billing frequency\n' + frequency + '\n# Costs\n' + charge + ' ' + vat],
      ['Consulting', consulting],
    ]) assert.equal((await s.call(s.documents, actor, { title, text, publish: true })).status, 201);
    const first = 'Compare the deadlines in our shipping and consulting guides.';
    const second = 'Compare the flat fee and the VAT charge within the shipping guide.';
    const fees = 'The shipping flat fee is 90 dollars higher than the shipping VAT charge.';
    for (const valid of [true, false]) {
      const deadlines = 'Shipping invoices are due ' + (valid ? 'ten' : 'five') + ' days earlier than consulting invoices.';
      await answerJob(await s.post(first + ' ' + second), s.rpc, comparisonModel(direct, [
        { label: 'Deadline difference', claims: [[deadlines, [shipping, valid ? consulting : frequency]]] },
        { label: second, claims: [[fees, [charge, vat]]] },
      ]), 'fixed');
      const turn = (await s.adminTurns()).at(-1);
      assert.equal(turn.answer.includes(deadlines), valid, turn.answer);
      assert.ok(turn.answer.includes(fees), turn.answer);
      if (!valid) assert.deepEqual(turn.sources.map((source: { location: string }) => source.location), ['Costs']);
    }
  });

  test('E10: ' + mode + 'で絶対的な重量制限とサービス間の比較を区別する', async () => {
    const s = await setup();
    const first = 'To qualify, the item must weigh less than 5 kg.', second = 'Express service accepts items up to 10 kg.';
    const answer = 'Express service accepts heavier items than standard service.';
    const question = 'Compare the weight limits in our standard and express guides.';
    for (const [title, text] of [['Standard', first], ['Express', second]])
      assert.equal((await s.call(s.documents, actor, { title, text, publish: true })).status, 201);
    await answerJob(await s.post(question), s.rpc, comparisonModel(direct, [
      { label: question, claims: [[first, [first]], [second, [second]], [answer, [first, second]]] },
    ]), 'fixed');
    assert.equal((await s.adminTurns()).at(-1).answer, [first, second, answer].join(' '));
    const relative = 'The standard limit is less than the express limit by 5 kg.';
    await answerJob(await s.post(question), s.rpc, comparisonModel(direct, [
      { label: question, claims: [[relative, [first]]] },
    ]), 'fixed');
    assert.ok(!(await s.adminTurns()).at(-1).answer.includes(relative));
  });

  test('E10: ' + mode + 'で一文に併記した二つの期限にも双方の根拠が必要', async () => {
    const s = await setup();
    const first = 'Shipping invoices are due on the 20th.', second = 'Consulting invoices are due on the 30th.';
    const question = 'Compare the deadlines in our shipping and consulting guides.';
    for (const [title, text] of [['Shipping', first], ['Consulting', second]])
      assert.equal((await s.call(s.documents, actor, { title, text, publish: true })).status, 201);
    if (direct) {
      const unsupported = 'The shipping and consulting deadlines are the 20th and the 25th, respectively.';
      await answerJob(await s.post(question), s.rpc, async (_, input) => ({
        kind: 'answer', text: unsupported, cited: [input.sources.find(src => src.title === 'Shipping')!.id],
      }), 'fixed');
      assert.ok(!(await s.adminTurns()).at(-1).answer.includes(unsupported));
    }
    for (const [answer, quotes, accepted] of [
      ['The shipping and consulting deadlines are the 20th and the 30th, respectively.', [first, second], true],
      ['The shipping and consulting deadlines are the 30th and the 20th, respectively.', [first, second], false],
      ['The consulting and shipping deadlines are the 30th and the 20th, respectively.', [first, second], true],
      ['The shipping deadline falls on the 20th, while the consulting deadline falls on the 25th.', [first], false],
      ['The shipping deadline falls on the 30th, while the consulting deadline falls on the 20th.', [second, first], false],
      ['The shipping and consulting deadlines are the 20th and the 25th, respectively.', [first], false],
      ['The shipping and consulting deadlines are the 20th and the 25th, respectively.', [first, second], false],
      ['The shipping and consulting deadlines are the 20th and the 25th.', [first], false],
      ['The shipping deadline is the 20th and the consulting deadline is the 25th.', [first], false],
    ] satisfies [string, string[], boolean][]) {
      await answerJob(await s.post(question), s.rpc, comparisonModel(direct, [
        { label: question, claims: [[answer, quotes]] },
      ]), 'fixed');
      const turn = (await s.adminTurns()).at(-1);
      assert.equal(turn.answer.includes(answer), accepted, turn.answer);
      assert.equal(turn.sources.length, accepted ? 2 : 0);
    }
  });
}

test('E10: 一つのExcel原本の別々のセルで比較でき、同じセルを含む範囲の重複は除く', async t => {
  const s = await setup();
  const name = '再処理受付台帳.xlsx';
  const file = await uploadFixture(s, name, name, undefined, 0, undefined,
    await readFile(new URL('./fixtures/aws-support-advanced/取込用/' + name, import.meta.url)));
  assert.equal((await file.publish()).status, 200);
  const question = '台帳の「東京本番・出荷通知」のキュー設定6行目で、可視性タイムアウトと関数タイムアウトを比較してください。';
  const answer = '東京本番の可視性タイムアウトと関数タイムアウトの差は195秒です。';
  const select = answerEngines({ OPENAI_API_KEY: 'test' }, s.storage);
  let ranges: string[] = [], mode = '', separateClaim = false, removed = '';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/files')) return Response.json({ id: 'file-book' });
    assert.ok(url.endsWith('/v1/responses'));
    const req = JSON.parse(String(init.body)), input = JSON.parse(req.input[2].content);
    const source = req.input[1].content[0].text.match(/\[(S\d+)\] Excel原本/)[1];
    const evidence = removed ? [{ source, claim: answer }, { source, claim: removed }] : [{ source }];
    const text = removed ? answer + ' ' + removed : answer;
    const findings = [{ item: 1, text, evidence }];
    const excelCells = ranges.map(range => ({ source, sheet: 'キュー設定', range,
      ...(removed ? { claim: range === 'A14' ? removed : answer }
        : separateClaim && { claim: range === 'F6' ? answer : '別の質問への回答です。' }) }));
    const result = mode !== 'research' ? { kind: 'answer', text, cited: [source], excelCells,
      ...(mode === 'answer' && { evidence }) }
      : input.reviewComparison ? { kind: 'coverage', missing: [] }
      : input.checkItems ? { kind: 'findings', findings, excelCells }
      : { kind: 'research', items: [{ label: question, compareDocuments: true }], findings, excelCells };
    return Response.json({ status: 'completed', output: [{ type: 'code_interpreter_call', status: 'completed' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
  });
  for (mode of ['research', 'answer', 'cells only']) {
    for ([ranges, separateClaim] of [
      [['F6', 'H6'], false], [['F6'], false], [['F6', 'F6'], false], [['F6', 'E6:G6'], false], [['F6', 'H6'], true],
    ] satisfies [string[], boolean][]) {
      await runAnswerJob(await s.post(question), s.rpc, select);
      const turn = (await s.adminTurns()).at(-1);
      const accepted = ranges.includes('H6') && !separateClaim;
      assert.equal(turn.answer.includes(answer), accepted, JSON.stringify({ mode, ranges, separateClaim }));
      assert.deepEqual(turn.sources.map((src: { location: string }) => src.location),
        accepted ? ['キュー設定 F6、キュー設定 H6'] : []);
    }
  }
  removed = 'Your request has been submitted to support.';
  ranges = ['F6', 'H6', 'A14', 'F6'];
  for (mode of ['answer', 'research']) {
    await runAnswerJob(await s.post(question), s.rpc, select);
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.answer, answer);
    assert.deepEqual(turn.sources.map((src: { location: string }) => src.location), ['キュー設定 F6、キュー設定 H6']);
  }
});

test('E09: Excelの一文回答と複数項目の再照合で採用したセルだけを履歴に残す', async t => {
  const s = await setup();
  const name = '再処理受付台帳.xlsx';
  const file = await uploadFixture(s, name, name, undefined, 0, undefined,
    await readFile(new URL('./fixtures/aws-support-advanced/取込用/' + name, import.meta.url)));
  assert.equal((await file.publish()).status, 200);
  const select = answerEngines({ OPENAI_API_KEY: 'test' }, s.storage);
  const text = 'The visibility timeout is 240 seconds.', removed = 'Your request has been submitted to support.';
  const rule = 'Use the queue configuration sheet to check the visibility timeout.';
  assert.equal((await s.call(s.documents, actor, { title: 'Runbook', text: rule, publish: true })).status, 201);
  let mode = '', retried = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/files')) return Response.json({ id: 'file-book' });
    const req = JSON.parse(String(init.body)), input = JSON.parse(req.input[2].content);
    const source = req.input[1].content[0].text.match(/\[(S\d+)\] Excel原本/)[1];
    const cells = [{ source, sheet: 'キュー設定', range: 'A14', claim: removed },
      { source, sheet: 'キュー設定', range: 'H6', claim: text }];
    const findings = [{ item: 1, text, evidence: [{ source }] }, { item: 2, text: removed, evidence: [{ source }] }];
    if (input.checkItems?.some((item: { item: number }) => item.item === 1)) retried = true;
    const guide = req.input[1].content[0].text.split(rule)[0].match(/\[(S\d+)\] [^\n]*\n$/)[1];
    const result = mode.startsWith('guide') ? { kind: 'answer', text: mode === 'guide-removed' ? rule + ' ' + removed : rule,
        cited: [source, guide], excelCells: [cells[0]],
        ...(mode === 'guide-explicit' && { evidence: [{ source: guide, quote: rule, claim: rule }, { source, claim: removed }] }) }
      : mode === 'mixed' ? { kind: 'answer', text, cited: [source, guide], excelCells: cells }
      : mode === 'removed' ? { kind: 'answer', text: text + ' ' + removed, cited: [source], excelCells: cells }
      : mode === 'single' ? { kind: 'answer', text, cited: [source], excelCells: cells }
      : retried && mode === 'repaired' ? { kind: 'findings', findings: [findings[0]], excelCells: [cells[1]] }
      : { kind: input.checkItems ? 'findings' : 'research', items: [{ label: 'Timeout' }, { label: 'Request status' }],
        findings, excelCells: cells.map(({ claim, ...cell }) => cell) };
    return Response.json({ status: 'completed', output: [{ type: 'code_interpreter_call', status: 'completed' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
  });
  for (mode of ['single', 'repaired', 'ambiguous', 'mixed', 'removed']) {
    retried = false;
    await runAnswerJob(await s.post('What is the visibility timeout in the Tokyo production queue?'), s.rpc, select);
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.answer.includes(removed), false);
    assert.equal(turn.answer.includes(text), mode !== 'ambiguous', mode);
    assert.deepEqual(turn.sources.filter((src: { title: string }) => src.title === name).map((src: { location: string }) => src.location),
      mode === 'ambiguous' ? [] : ['キュー設定 H6'], mode);
    assert.equal(retried, mode === 'repaired' || mode === 'ambiguous');
  }
  for (mode of ['guide', 'guide-removed', 'guide-explicit']) {
    await runAnswerJob(await s.post('How do I check the visibility timeout?'), s.rpc, select);
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.answer, rule);
    assert.deepEqual(turn.sources.map((src: { title: string }) => src.title), ['Runbook']);
  }
});

test('E09: 回答案と同じExcel範囲で値を変えた調査計画は原本を再確認する', async t => {
  const s = await setup();
  const name = '再処理受付台帳.xlsx';
  const file = await uploadFixture(s, name, name, undefined, 0, undefined,
    await readFile(new URL('./fixtures/aws-support-advanced/取込用/' + name, import.meta.url)));
  assert.equal((await file.publish()).status, 200);
  assert.equal((await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, { url: 'https://docs.example.test/queue' })).status, 201);
  const select = answerEngines({ OPENAI_API_KEY: 'test' }, s.storage);
  const text = 'The visibility timeout is 240 seconds.', changed = 'The visibility timeout is 340 seconds.';
  let mode = '', plans = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/files')) return Response.json({ id: 'file-book' });
    const req = JSON.parse(String(init.body)), input = JSON.parse(req.input[2].content);
    const source = req.input[1].content[0].text.match(/\[(S\d+)\] Excel原本/)[1];
    const cell = { source, sheet: 'キュー設定', range: 'H6' };
    const rechecked = input.requestItemPlan && ++plans > 1;
    if (rechecked) assert.match(JSON.stringify(req.input[0]), /この呼び出しで原本をPythonで開き/);
    const claim = rechecked || mode === 'same' || mode === 'mixed' ? text : changed;
    const unrelated = { ...cell, range: 'F6' };
    const result = input.requestItemPlan ? { kind: 'research', items: [{ label: 'Visibility timeout' }],
      findings: [{ item: 1, text: claim, evidence: [{ source }] }],
      excelCells: [mode === 'mixed' && !rechecked ? { ...unrelated, claim } : mode === 'labelled' ? { ...cell, claim } : cell] }
      : { kind: 'answer', text, cited: [source], excelCells: mode === 'mixed' ? [{ ...cell, claim: text }, unrelated] : [cell] };
    return Response.json({ status: 'completed', output: [
      ...(!input.requestItemPlan || rechecked ? [{ type: 'code_interpreter_call', status: 'completed' }] : []),
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(result) }] },
    ] });
  });
  mode = 'unlabelled';
  await runAnswerJob(await s.post('What is the visibility timeout?'), s.rpc, select, async () => []);
  const failed = (await s.adminTurns()).at(-1);
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.sources, []);
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, retryModel: 'gpt-6.2-sol' })).status, 200);
  for (mode of ['same', 'labelled', 'unlabelled', 'mixed']) {
    plans = 0;
    await runAnswerJob(await s.post('What is the visibility timeout?'), s.rpc, select, async () => []);
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(plans, mode === 'same' ? 1 : 2, mode);
    assert.equal(turn.answer, text, mode);
    assert.deepEqual(turn.sources.map((src: { location: string }) => src.location), ['キュー設定 H6']);
  }
});

test('E09: 参照セルの再照合で手順書から確認済みの文を取り消さない', async t => {
  const s = await setup();
  const name = '再処理受付台帳.xlsx';
  const file = await uploadFixture(s, name, name, undefined, 0, undefined,
    await readFile(new URL('./fixtures/aws-support-advanced/取込用/' + name, import.meta.url)));
  assert.equal((await file.publish()).status, 200);
  const rule = 'Queue configuration is managed in Tokyo.';
  assert.equal((await s.call(s.documents, actor, { title: 'Runbook', text: rule, publish: true })).status, 201);
  assert.equal((await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, { url: 'https://docs.example.test/queue' })).status, 201);
  const select = answerEngines({ OPENAI_API_KEY: 'test' }, s.storage);
  const text = 'The visibility timeout is 240 seconds.', removed = 'Your request has been submitted to support.';
  const retries: number[][] = [];
  let mode = 'shared';
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/files')) return Response.json({ id: 'file-book' });
    const req = JSON.parse(String(init.body)), input = JSON.parse(req.input[2].content);
    const corpus = req.input[1].content[0].text;
    const source = corpus.match(/\[(S\d+)\] Excel原本/)[1];
    const guide = corpus.split(rule)[0].match(/\[(S\d+)\] [^\n]*\n$/)[1];
    const findings = [
      { item: 1, text: rule + ' ' + removed, evidence: [{ source: guide, quote: rule, claim: rule }, { source, claim: removed }] },
      { item: 2, text, evidence: [{ source }] },
    ];
    if (input.checkItems) retries.push(input.checkItems.map(({ item }: { item: number }) => item));
    const cell = { source, sheet: 'キュー設定', range: 'H6' };
    const claim = mode === 'unchanged' ? text : 'The visibility timeout is 340 seconds.';
    const unverified = { item: 2, text: claim, evidence: [{ source }] };
    const result = mode !== 'shared' && !input.requestItemPlan && !input.checkItems
      ? { kind: 'answer', text, cited: [source], excelCells: [cell] }
      : mode !== 'shared' ? { kind: input.checkItems ? 'findings' : 'research',
        items: [{ label: 'Location' }, { label: 'Visibility timeout' }],
        findings: input.checkItems ? (mode === 'repeated' ? [unverified] : []) :
          [{ item: 1, text: rule, evidence: [{ source: guide, claim: rule, quote: rule }] }, unverified],
        excelCells: [{ ...cell, claim }] }
      : input.checkItems ? { kind: 'findings', findings: [] } :
      { kind: 'research', items: [{ label: 'Location' }, { label: 'Visibility timeout' }], findings,
        excelCells: ['A14', 'H6'].map(range => ({ source, sheet: 'キュー設定', range })) };
    return Response.json({ status: 'completed', output: [
      ...(mode === 'shared' || (!input.requestItemPlan && !input.checkItems)
        ? [{ type: 'code_interpreter_call', status: 'completed' }] : []),
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
  });
  for (mode of ['shared', 'changed', 'repeated', 'unchanged']) {
    retries.length = 0;
    await runAnswerJob(await s.post('Where is queue configuration managed and what is the visibility timeout?'), s.rpc, select, async () => []);
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.status, 'answered', mode);
    assert.ok(turn.answer.includes(rule), turn.answer);
    assert.ok(!turn.answer.includes(removed) && !turn.answer.includes('340 seconds'));
    assert.equal(turn.answer.includes(text), mode === 'unchanged', mode);
    assert.deepEqual(turn.sources.map((src: { title: string }) => src.title).sort(),
      mode === 'unchanged' ? ['Runbook', name] : ['Runbook']);
    if (mode === 'unchanged') assert.deepEqual(retries, []);
    else assert.ok(retries.length && retries.every(items => items.length === 1 && items[0] === 2), mode);
  }
});

test('E10: 同じ節の二つの根拠は比較でき、同じ値の重複引用は一つとして扱う', async () => {
  const s = await setup();
  const first = 'Standard invoices are due on the 20th.';
  const second = 'Express invoices are due on the 25th.';
  const question = 'Compare the two deadlines in our billing guide.';
  const answer = 'Standard invoices are due five days earlier than express invoices.';
  assert.equal((await s.call(s.documents, actor, { title: 'Billing', text: first + ' ' + second, publish: true })).status, 201);
  for (const [quote, request] of [
    ['the 20th', question], [second, question], [second, question + ' Where can I download my files?'],
  ]) {
    await answerJob(await s.post(request), s.rpc, async (_, input) => {
      const source = 'S' + (input.sources.findIndex(entry => entry.text.includes(first)) + 1);
      const findings = [{ item: 1, text: answer, evidence: [{ source, quote: first }, { source, quote }] }];
      if (input.reviewComparison) return { kind: 'coverage', missing: [] };
      if (input.checkItems) return { kind: 'findings', findings };
      return { kind: 'research', items: [{ label: request, compareDocuments: true }], findings };
    }, 'fixed');
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.answer.includes(answer), quote === second);
    assert.equal(turn.sources.length, quote === second ? 1 : 0);
  }
});

test('E10: 公開情報との比較が未確認でも、別件の相談案内を残す', async () => {
  const s = await setup();
  const q = 'Compare our payment deadline with the public policy. Can an agent check the late fee on my order?';
  const local = 'Our payment deadline is the 20th.';
  const reason = 'Checking the late fee for your order needs individual review.';
  const notice = 'I could not verify the comparison with public information.';
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'en' })).status, 200);
  assert.equal((await s.call('/admin/bots/' + s.botId + '/handoff-settings', actor,
    { expectedVersion: 1, email: 'staff@example.test', days: 7 })).status, 200);
  for (const hasFact of [true, false]) {
    const job = await s.post(q);
    await answerJob(job, s.rpc, async (_, input) => resolveAnswer({
      kind: 'answer', text: hasFact ? local : 'Our payment deadline is four days earlier than the published deadline.',
      cited: ['S1'], evidence: [{ source: 'S1', quote: '翌月20日' }],
      nextStep: { kind: 'handoff', text: reason },
    }, input), 'fixed');
    const chat = await (await s.call(s.chat, s.key)).json();
    assert.equal(chat.turns.at(-1).answer, (hasFact ? [local, notice, reason] : [notice, reason]).join('\n'));
    assert.equal(chat.handoffSuggested, true);
    assert.deepEqual(chat.handoffs, []);
  }
  assert.deepEqual(s.mailJobs, []);
});

test('E10: 公開情報を取得できない場合、次の案内に混じった未確認の値も表示しない', async () => {
  const question = 'Compare our invoice deadline with the public policy and tell me where I can get help.';
  const local = 'Our invoice deadline is the 20th.';
  const invented = 'The public policy gives the 25th as the deadline.';
  const notice = 'I could not verify the comparison with public information.';
  for (const [kind, next, expected] of [
    ['insufficient', 'I could not verify where you can get help.', ''],
    ['clarify', 'Which service do you need help with?', 'Which service do you need help with?'],
    ['clarify', 'Do you mean invoice 1 or invoice 2?', 'Do you mean invoice 1 or invoice 2?'],
    ['clarify', 'Is your invoice one of the invoices that were already overdue last Friday?', ''],
    ['clarify', 'Which invoice was due on the 25th?', ''],
    ['clarify', 'What date is printed on your invoice?', 'What date is printed on your invoice?'],
    ['clarify', 'Which account is this for?', 'Which account is this for?'],
    ['clarify', 'Is your invoice overdue?', 'Is your invoice overdue?'],
    ['clarify', '先週金曜日に支払期限を過ぎていた請求書ですか？', ''],
    ['handoff', 'Your order needs individual review.', 'Your order needs individual review.'],
  ]) {
    for (const hasFact of [true, false]) {
      const s = await setup();
      assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
        { expectedVersion: 1, answerLanguage: 'en' })).status, 200);
      await answerJob(await s.post(question), s.rpc, async (_, input) => resolveAnswer({
        kind: 'answer', text: hasFact ? local + ' ' + invented : invented, cited: ['S1'],
        evidence: [{ source: 'S1', quote: '翌月20日', claim: local }],
        nextStep: { kind, text: invented + ' ' + next },
      }, input), 'fixed');
      const turn = (await s.adminTurns()).at(-1);
      assert.equal(turn.answer, [hasFact && local, notice, expected].filter(Boolean).join('\n'), kind);
      assert.equal(turn.sources.length, hasFact ? 1 : 0);
    }
  }
});

test('E10: 公開情報の確認に失敗しても、相談理由に未確認の期限を含めない', async () => {
  const s = await setup();
  const url = 'https://help.example.test/payment-policy';
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'en' })).status, 200);
  assert.equal((await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, { url })).status, 201);
  const question = 'Compare our payment deadline with the public policy and help me with my overdue invoice.';
  const local = 'Our invoice deadline is the 20th.';
  const evidence = [{ source: 'S1', quote: '翌月20日' }];
  await answerJob(await s.post(question), s.rpc, async () => ({
    kind: 'handoff', text: 'Their deadline was last Friday, so your overdue invoice needs individual review.',
  }), 'fixed', async () => { throw new Error('unexpected_public_page_read'); });
  assert.equal((await s.adminTurns()).at(-1).answer, 'This needs individual review.');
  for (const mode of ['direct', 'unavailable', 'no results']) {
    const nextStep = { kind: 'handoff', text: mode === 'direct'
      ? 'Their deadline was last Friday, so your overdue invoice needs individual review.'
      : 'The public policy gives the 25th as the deadline. Your overdue invoice needs individual review.' };
    await answerJob(await s.post(question), s.rpc, async (_, input) => {
      if (mode === 'direct') return resolveAnswer({ kind: 'answer', text: local, cited: ['S1'], evidence, nextStep }, input);
      if (input.checkItems) return { kind: 'findings', findings: [] };
      if (input.reviewComparison) return { kind: 'coverage', missing: [] };
      return { kind: 'research', sites: ['R1'], items: [
        { label: 'Deadline comparison', compareSources: true, terms: ['policy'] },
        { label: 'Overdue invoice', ifUnresolved: nextStep },
      ], findings: [{ item: 1, text: local, evidence }] };
    }, 'fixed', mode === 'unavailable' ? async () => { throw new Error('offline'); } : undefined,
    mode === 'no results' ? async () => [] : undefined);
    const turn = (await s.adminTurns()).at(-1);
    assert.ok(turn.answer.startsWith(local), mode);
    assert.match(turn.answer, /could not verify/i, mode);
    assert.match(turn.answer, /needs individual review/, mode);
    assert.doesNotMatch(turn.answer, /Friday|25th/, mode);
    assert.equal(turn.sources.length, 1);
  }
});

test('E10: 公開規定との比較を社内比較と誤分類しても差分には公開出典を求める', async () => {
  const s = await setup();
  const url = 'https://help.example.test/deadlines';
  assert.equal((await s.call('/admin/bots/' + s.botId + '/reference-sites', actor, { url })).status, 201);
  const q = 'How many days earlier is our payment deadline than the published deadline?';
  const local = 'Our deadline is the 20th.';
  const policy = 'Standard invoices are due on the 25th.';
  const wrong = 'Our invoices are due three days earlier than the published deadline.';
  const right = 'Our invoices are due five days earlier than the published deadline.';
  const internal = { source: 'S1', quote: '翌月20日' };
  for (const canVerify of [false, true]) {
    let read = false;
    await answerJob(await s.post(q), s.rpc, async (_, input) => {
      if (input.reviewComparison) return { kind: 'coverage', missing: [{ span: q, item: 1 }],
        findings: [{ item: 1, text: canVerify ? right : wrong,
          evidence: canVerify ? [internal, { source: 'W1', quote: policy }] : [internal] }] };
      if (input.checkItems) return { kind: 'findings', findings: [{ item: 1, text: local, evidence: [internal] }] };
      return { kind: 'research', sites: ['R1'], items: [{ label: 'Deadline difference', compareDocuments: true }],
        findings: [{ item: 1, text: local, evidence: [internal] }] };
    }, 'fixed', async () => {
      read = true;
      return { url, title: 'Public deadline', text: policy, retrievedAt: new Date().toISOString() };
    });
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(read, true);
    assert.ok(!turn.answer.includes(wrong));
    assert.equal(turn.answer.includes(right), canVerify);
    if (!canVerify) assert.match(turn.answer, /could not verify|裏付けを確認できません/);
    assert.equal(turn.sources.length, canVerify ? 2 : 1);
  }
});

test('E10: 同じ質問箇所を指す訂正を別々の項目番号に反映する', async () => {
  const s = await setup();
  const q = 'How many days earlier are our standard and express payment deadlines than the published deadlines?';
  const localExpress = 'Express invoices are due on the 21st.';
  const standard = 'Standard invoices are due on the 25th.';
  const express = 'Express invoices are due on the 28th.';
  const url = 'https://help.example.test/deadlines';
  const title = 'Express payment';
  const corrected = ['Our standard invoices are due five days earlier.', 'Our express invoices are due seven days earlier.'];
  const wrong = [corrected[0].replace('five', 'four'), corrected[1].replace('seven', 'six')];
  assert.equal((await s.call(s.documents, actor, { title, text: localExpress, publish: true })).status, 201);
  await answerJob(await s.post(q), s.rpc, async (_, input) => {
    const internal = 'S' + (input.sources.findIndex(source => source.text.includes('翌月20日')) + 1);
    const expedited = 'S' + (input.sources.findIndex(source => source.title === title) + 1);
    const refs = [
      [{ source: internal, quote: '翌月20日' }, { source: 'W1', quote: standard }],
      [{ source: expedited, quote: localExpress }, { source: 'W1', quote: express }],
    ];
    const rows = (values: string[]) => values.map((text, index) => ({ item: index + 1, text, evidence: refs[index] }));
    if (input.reviewComparison) return { kind: 'coverage', missing: [{ span: q, item: 1 }, { span: q, item: 2 }],
      findings: rows(corrected) };
    if (input.checkItems) return { kind: 'findings', findings: rows(wrong) };
    return { kind: 'research', terms: ['published deadlines'], items: [
      { label: 'Standard deadline comparison', compareSources: true },
      { label: 'Express deadline comparison', compareSources: true },
    ] };
  }, 'fixed', undefined, async () => [{ url, foundUrl: url, title: 'Payment policy',
    text: standard + '\n' + express, evidenceKind: 'page_body', retrievedAt: new Date().toISOString() }]);
  const turn = (await s.adminTurns()).at(-1);
  assert.equal(turn.answer, corrected.join('\n'));
  assert.equal(turn.sources.length, 3);
});

test('E10: 訂正した項目の古い値と出典を初回案から持ち越さない', async () => {
  const archived = 'The archived payment deadline was the 20th.';
  const current = 'The current payment deadline is the 22nd.';
  const q = 'How many days earlier is our current payment deadline than the published deadline?';
  const published = 'Invoices are due on the 25th.';
  const url = 'https://help.example.test/deadlines';
  const right = 'Our current deadline is three days earlier than the published deadline.';
  const wrong = 'Our current deadline is five days earlier than the published deadline.';
  const oldFact = 'Our current payment deadline is the 20th.';
  const title = 'Payment deadlines';
  for (const mode of ['separate', 'same', 'paragraph', 'history', 'shared paragraph']) {
    const sameSection = mode !== 'separate';
    const s = await setup();
    const text = sameSection ? archived + '\n' + current :
      '# Archived version\n' + archived + '\n# Current version\n' + current;
    assert.equal((await s.call(s.documents, actor, { title, text, publish: true })).status, 201);
    await answerJob(await s.post(q), s.rpc, async (_, input) => {
      if (!input.reviewComparison && !input.checkItems) return { kind: 'research', terms: ['published deadline'],
        items: [{ label: q, compareSources: true }] };
      const inReview = Boolean(input.reviewComparison);
      const quote = inReview ? current : archived;
      const source = 'S' + (input.sources.findIndex(entry => entry.text.includes(quote)) + 1);
      if (mode === 'shared paragraph') {
        const refs = [{ source, quote: text }, { source: 'W1', quote: published }];
        if (inReview) return { kind: 'coverage', missing: [{ span: q, item: 1 }],
          findings: [{ item: 1, text: right, evidence: refs }] };
        return { kind: 'findings', findings: [{ item: 1, text: oldFact + ' ' + wrong,
          evidence: [{ ...refs[0], claim: oldFact }, ...refs.map(ref => ({ ...ref, claim: wrong }))] }] };
      }
      const fact = inReview ? current : oldFact;
      const history = inReview && mode === 'history';
      const conclusionQuote = inReview && mode === 'paragraph' ? text : quote;
      const conclusion = inReview ? right : wrong;
      return { kind: inReview ? 'coverage' : 'findings', ...(inReview && { missing: [{ span: q, item: 1 }] }),
        findings: [{ item: 1, text: (history ? archived + ' ' : '') + fact + ' ' + conclusion, evidence: [
          ...(history ? [{ source, quote: archived, claim: archived }] : []),
          { source, quote, claim: fact }, { source, quote: conclusionQuote, claim: conclusion },
          { source: 'W1', quote: published, claim: conclusion },
        ] }] };
    }, 'fixed', undefined, async () => [{ url, foundUrl: url, title: 'Payment policy',
      text: published, evidenceKind: 'page_body', retrievedAt: new Date().toISOString() }]);
    const turn = (await s.adminTurns()).at(-1);
    const facts = mode === 'history' ? [archived, current] : mode === 'shared paragraph' ? [] : [current];
    assert.equal(turn.answer, [...facts, right].join(' '), mode);
    assert.deepEqual(turn.sources.filter((source: { title: string }) => source.title === title)
      .map((source: { location: string }) => source.location), [sameSection ? '本文' : 'Current version']);
  }
});

test('E10: 旧版と現行版を別々に比較し直したとき、旧版から誤認した現行値を復活させない', async () => {
  const s = await setup();
  const archived = 'The archived payment deadline was the 20th.';
  const current = 'The current payment deadline is the 22nd.';
  for (const [title, text] of [['Archived guide', archived], ['Current guide', current]]) {
    assert.equal((await s.call(s.documents, actor, { title, text, publish: true })).status, 201);
  }
  const question = 'How much earlier are our current and archived payment deadlines than the public deadline?';
  const published = 'The public deadline is the 25th.';
  const wrong = 'Our current payment deadline is the 20th.';
  const initial = 'Our current deadline is five days earlier.';
  const now = 'Our current deadline is three days earlier.';
  const past = 'Our archived deadline was five days earlier.';
  const url = 'https://help.example.test/payment-policy';
  await answerJob(await s.post(question), s.rpc, async (_, input) => {
    const internal = (quote: string, claim: string) => ({
      source: 'S' + (input.sources.findIndex(src => src.text.includes(quote)) + 1), quote, claim,
    });
    const external = (claim: string) => ({ source: 'W1', quote: published, claim });
    if (input.reviewComparison) return { kind: 'coverage', missing: [{ span: question, item: 1 }],
      findings: [{ item: 1, text: now + ' ' + past, evidence: [
        internal(current, now), external(now), internal(archived, past), external(past),
      ] }] };
    if (input.checkItems) return { kind: 'findings', findings: [{ item: 1, text: wrong + ' ' + initial,
      evidence: [internal(archived, wrong), internal(archived, initial), external(initial)] }] };
    return { kind: 'research', items: [{ label: question, compareSources: true, terms: ['public deadline'] }] };
  }, 'fixed', undefined, async () => [{ url, foundUrl: url, title: 'Public policy',
    text: published, evidenceKind: 'page_body', retrievedAt: new Date().toISOString() }]);
  const turn = (await s.adminTurns()).at(-1);
  assert.equal(turn.answer, now + ' ' + past);
  assert.equal(turn.sources.length, 3);
  assert.deepEqual((await s.turns()).at(-1).sources[0].offsets, [now.length, turn.answer.length]);
});

test('E10: 差分だけを訂正するときも旧版を現行と誤認した初回案の文を除く', async () => {
  const s = await setup();
  const archived = 'The archived payment deadline was the 20th.';
  const current = 'The current payment deadline is the 22nd.';
  const publicText = 'The public deadline is the 25th.';
  const question = 'Compare our archived payment deadline with the public deadline and tell me the difference.';
  const wrong = 'Our current payment deadline is the 20th.';
  const initial = 'Our current deadline is four days earlier than the public deadline.';
  const repaired = 'The archived deadline was five days earlier than the public deadline.';
  const url = 'https://help.example.test/deadlines';
  for (const text of [archived, current]) {
    assert.equal((await s.call(s.documents, actor, { title: text, text, publish: true })).status, 201);
  }
  await answerJob(await s.post(question), s.rpc, async (_, input) => {
    const source = 'S' + (input.sources.findIndex(entry => entry.text.includes(archived)) + 1);
    const refs = [{ source, quote: archived }, { source: 'W1', quote: publicText }];
    if (input.reviewComparison) return { kind: 'coverage', missing: ['the difference'],
      findings: [{ item: 1, text: repaired, evidence: refs }] };
    if (input.checkItems) return { kind: 'findings', findings: [{ item: 1, text: [wrong, publicText, initial].join(' '),
      evidence: [{ ...refs[0], claim: wrong }, { ...refs[1], claim: publicText }, ...refs.map(ref => ({ ...ref, claim: initial }))] }] };
    return { kind: 'research', items: [{ label: question, compareSources: true, terms: ['public deadline'] }] };
  }, 'fixed', undefined, async () => [{ url, foundUrl: url, title: 'Public policy', text: publicText,
    evidenceKind: 'page_body', retrievedAt: new Date().toISOString() }]);
  const turn = (await s.adminTurns()).at(-1);
  assert.ok(turn.answer.includes(repaired));
  assert.doesNotMatch(turn.answer, /current|four days/);
  assert.equal(turn.sources.length, 2);
});

test('E10: 社内資料同士の比較と公開規定との比較を同時に依頼できる', async () => {
  const s = await setup();
  const consulting = 'Consulting invoices are due on the 30th.';
  const publicText = 'Standard invoices are due on the 25th.';
  const internal = 'Shipping invoices are due ten days earlier than consulting invoices.';
  const external = 'Shipping invoices are due five days earlier than the public deadline.';
  const first = 'Compare the payment deadlines in our shipping and consulting guides.';
  const second = 'Separately, compare our shipping payment deadline with the public policy.';
  assert.equal((await s.call(s.documents, actor, { title: 'Consulting', text: consulting, publish: true })).status, 201);
  const url = 'https://help.example.test/deadlines';
  await answerJob(await s.post(first + ' ' + second), s.rpc, async (_, input) => {
    const local = { source: 'S' + (input.sources.findIndex(src => src.text.includes('翌月20日')) + 1), quote: '翌月20日' };
    const other = { source: 'S' + (input.sources.findIndex(src => src.text.includes(consulting)) + 1), quote: consulting };
    const documents = { item: 1, text: internal, evidence: [local, other] };
    if (input.reviewComparison) return { kind: 'coverage', missing: [{ span: first, item: 1 }], findings: [documents] };
    if (input.checkItems) return { kind: 'findings', findings: [documents,
      { item: 2, text: external, evidence: [local, { source: 'W1', quote: publicText }] }] };
    return { kind: 'research', items: [
      { label: 'Shipping versus consulting deadlines', compareDocuments: true },
      { label: 'Shipping versus public deadline', compareSources: true, terms: ['public policy'] },
    ], findings: [documents] };
  }, 'fixed', undefined, async () => [{ url, foundUrl: url, title: 'Public policy', text: publicText,
    evidenceKind: 'page_body', retrievedAt: new Date().toISOString() }]);
  const turn = (await s.adminTurns()).at(-1);
  assert.equal(turn.answer, internal + '\n' + external);
  assert.equal(turn.sources.length, 3);
});

test('E10: 別件で公開情報を調べても社内比較には社内資料を使う', async () => {
  const s = await setup();
  const title = 'Express billing';
  const localExpress = 'Express invoices are due on the 21st.';
  const publicFact = 'Electronic invoices are permitted.';
  const internalSpan = 'Compare the deadlines in our two internal guides: what is the difference?';
  const difference = 'Express invoices are due one day later than standard invoices.';
  const url = 'https://help.example.test/e-invoices';
  assert.equal((await s.call(s.documents, actor, { title, text: localExpress, publish: true })).status, 201);
  for (const [span, explicitScope, label] of [
    [internalSpan, false, 'Internal deadline comparison'], [internalSpan, true, 'Internal deadline comparison'],
    ['Compare the payment deadlines in our standard and express guides.', true, 'Standard versus express deadlines'],
  ] as const) {
    const q = span + ' Separately, does the public policy permit electronic invoices?';
    await answerJob(await s.post(q), s.rpc, async (_, input) => {
      const standard = 'S' + (input.sources.findIndex(source => source.text.includes('翌月20日')) + 1);
      const express = 'S' + (input.sources.findIndex(source => source.title === title) + 1);
      const evidence = [{ source: standard, quote: '翌月20日' }, { source: express, quote: localExpress }];
      if (input.reviewComparison) return { kind: 'coverage', missing: [{ span, item: 1 }],
        findings: [{ item: 1, text: difference, evidence }] };
      if (input.checkItems) return { kind: 'findings',
        findings: [{ item: 2, text: publicFact, evidence: [{ source: 'W1', quote: publicFact }] }] };
      return { kind: 'research', items: [
        { label, ...(explicitScope && { compareDocuments: true }) },
        { label: 'Public e-invoice rules', terms: ['electronic invoices'] },
      ], findings: [{ item: 1, text: 'Standard invoices are due on the 20th.', evidence: [evidence[0]] }] };
    }, 'fixed', undefined, async () => [{ url, foundUrl: url, title: 'Public policy',
      text: publicFact, evidenceKind: 'page_body', retrievedAt: new Date().toISOString() }]);
    const turn = (await s.adminTurns()).at(-1);
    assert.ok(turn.answer.includes(difference));
    assert.ok(turn.answer.includes(publicFact));
    assert.equal(turn.sources.length, 3);
    const visitor = (await s.turns()).at(-1);
    assert.deepEqual(visitor.sources[0].offsets, [visitor.answer.indexOf(publicFact) + publicFact.length]);
  }
});

test('英語の通常デモは請求書の期限を案内し、同じ請求書についての根拠のない質問は見送る', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'en' })).status, 200);
  const title = 'Payment guide';
  const line = 'Invoices are due on the 20th of the following month.';
  assert.equal((await s.call(s.documents, actor, { title, text: '# Payment deadline\n' + line + '\nContact support for delivery questions.', publish: true })).status, 201);
  assert.equal((await s.call(s.documents, actor, { title: 'Refund policy and return deadline',
    text: 'Contact support for assistance with your delivery.', publish: true })).status, 201);
  assert.equal((await s.call(s.documents, actor, { title: 'Refund and invoice timing',
    text: 'Refund requests can still be made when invoices are due on the 20th. If your contract is due on the 20th, contact support before paying.',
    publish: true })).status, 201);
  for (const [question, applicable] of [
    ['When is my invoice due?', true],
    ['When is this invoice due?', true],
    ['What is the payment deadline?', true],
    ['Can I get a refund for this invoice?', false],
    ['Can I get an invoice?', false],
    ['Which invoices are due?', false],
    ['Where is my invoice due?', false],
    ['When is my contract due?', false],
    ['What is the refund deadline?', false],
  ] as const) {
    await answerJob(await s.post(question), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
    const turn = (await s.adminTurns()).at(-1);
    if (applicable) {
      assert.equal(turn.answer, line);
      assert.deepEqual(turn.sources.map((source: { title: string }) => source.title), [title]);
    } else {
      assert.match(turn.answer, /could not find enough information/);
      assert.deepEqual(turn.sources, []);
    }
  }
  const refundRule = 'Refund deadline: 30 days after delivery.';
  assert.equal((await s.call(s.documents, actor, { title: 'Returns guide', text: refundRule, publish: true })).status, 201);
  await answerJob(await s.post('What is the refund deadline?'), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
  const turn = (await s.adminTurns()).at(-1);
  assert.equal(turn.answer, refundRule);
  assert.deepEqual(turn.sources.map((source: { title: string }) => source.title), ['Returns guide']);
});

test('英語の通常デモは対象を限定した期限と一般の請求期限を区別する', async () => {
  const s = await setup();
  assert.equal((await s.call('/admin/bots/' + s.botId + '/chat-settings', actor,
    { expectedVersion: 1, answerLanguage: 'en' })).status, 200);
  const archived = 'Archived invoices are due on the 20th.';
  const current = 'Current invoices are due on the 30th.';
  assert.equal((await s.call(s.documents, actor, { title: 'Invoice guide', text: archived + '\n' + current,
    publish: true })).status, 201);
  for (const [question, expected] of [['When is this invoice due?', current], ['When is my archived invoice due?', archived]]) {
    await answerJob(await s.post(question), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.answer, expected);
    assert.deepEqual(turn.sources.map((source: { title: string }) => source.title), ['Invoice guide']);
  }
  assert.deepEqual(fixtureEnglishAnswer({
    question: 'When is this invoice due?',
    sources: [{ id: 'archived', title: 'Invoice guide', version: 1, text: archived }],
  }), { kind: 'insufficient' });
  const paymentDeadline = 'The invoice payment deadline is the 30th.';
  assert.deepEqual(fixtureEnglishAnswer({
    question: 'When is this invoice due?',
    sources: [{ id: 'payment', title: 'Invoice guide', version: 1, text: paymentDeadline }],
  }), { kind: 'answer', text: paymentDeadline, cited: ['payment'] });
});

test('英語の通常デモは見出しの対象と文末の適用条件に合う請求期限を選ぶ', async () => {
  const s = await setup();
  const archived = 'Invoices are due on the 20th.';
  const current = 'Invoices are due on the 30th.';
  const conditioned = 'Invoices are due on the 25th for prepaid accounts only.';
  const text = '# Archived invoices\n' + archived + '\n\n# Current invoices\n' + conditioned + '\n' + current;
  assert.equal((await s.call(s.documents, actor, { title: 'Invoice guide', text, publish: true })).status, 201);
  for (const [question, expected, location] of [
    ['When is this invoice due?', current, 'Current invoices'],
    ['When is my archived invoice due?', archived, 'Archived invoices'],
    ['When is my prepaid invoice due?', conditioned, 'Current invoices'],
  ]) {
    await answerJob(await s.post(question), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.answer, expected, question);
    assert.equal(turn.sources[0].location, location, question);
  }
});

test('英語の通常デモは購読者限定の請求期限と一般の期限を区別する', async () => {
  const s = await setup();
  const subscriber = 'Invoices are due on the 20th for subscribers only.';
  const prepaid = 'Invoices are due on the 25th for all prepaid accounts.';
  const general = 'Invoices are due on the 30th.';
  const text = ['# Invoices', subscriber, prepaid, general].join('\n');
  assert.equal((await s.call(s.documents, actor, { title: 'Invoice guide', text, publish: true })).status, 201);
  for (const [question, expected] of [
    ['When is this invoice due?', general],
    ['When is my subscriber invoice due?', subscriber],
    ['When is my prepaid invoice due?', prepaid],
  ]) {
    await answerJob(await s.post(question), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
    assert.equal((await s.adminTurns()).at(-1).answer, expected, question);
  }
});

test('英語の通常デモは一般のアカウント区分と全購読者向けの期限を区別する', async () => {
  const general = 'Invoices are due on the 30th.';
  for (const [heading, restricted] of [
    ['All subscribers', 'Invoices are due on the 20th.'],
    ['Accounts', 'Invoices are due on the 20th for all subscribers.'],
    ['Accounts', 'Invoices are due on the 20th for every subscriber.'],
  ]) {
    const s = await setup();
    const text = '# ' + heading + '\n## Invoices\n' + restricted + '\n\n# Accounts\n## Invoices\n' + general;
    assert.equal((await s.call(s.documents, actor, { title: 'Guide', text, publish: true })).status, 201);
    for (const [question, expected] of [
      ['When is this invoice due?', general], ['When is my subscriber invoice due?', restricted],
    ]) {
      await answerJob(await s.post(question), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
      const turn = (await s.adminTurns()).at(-1);
      assert.equal(turn.answer, expected, text);
      assert.equal(turn.sources[0].location, (expected === general ? 'Accounts' : heading) + ' › Invoices');
    }
  }
});

test('英語の通常デモは単独見出しと括弧内の適用条件を照合する', async () => {
  const general = 'Invoices are due on the 30th.';
  for (const [heading, restriction, audience] of [
    ['Business accounts', '', 'business account'],
    ['All subscribers', '', 'subscriber'],
    ['Invoices', ' (subscribers only)', 'subscriber'],
    ['Invoices', ' (new subscribers only)', 'new subscriber'],
  ]) {
    const s = await setup();
    const restricted = 'Invoices are due on the 20th' + restriction + '.';
    const text = '# ' + heading + '\n' + restricted + '\n\n# Accounts\n## Invoices\n' + general;
    assert.equal((await s.call(s.documents, actor, { title: 'Invoices', text, publish: true })).status, 201);
    for (const [question, expected] of [
      ['When is my invoice due?', general],
      ['When is my ' + audience + ' invoice due?', restricted],
    ]) {
      await answerJob(await s.post(question), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
      const turn = (await s.adminTurns()).at(-1);
      assert.equal(turn.answer, expected, text);
      assert.equal(turn.sources[0].location, expected === general ? 'Accounts › Invoices' : heading);
    }
  }
});

test('英語の通常デモは一般的な請求見出しと対象者を限定する見出しを区別する', async () => {
  const s = await setup();
  const restricted = 'Invoices are due on the 20th.', general = 'Invoices are due on the 30th.';
  const text = '# Business account billing\n' + restricted + '\n\n# Account billing\n' + general;
  assert.equal((await s.call(s.documents, actor, { title: 'Billing', text, publish: true })).status, 201);
  for (const [question, answer] of [
    ['When is my invoice due?', general], ['When is my business account invoice due?', restricted],
  ]) {
    await answerJob(await s.post(question), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
    assert.equal((await s.adminTurns()).at(-1).answer, answer);
  }
});

test('英語の通常デモは全請求書・全利用者向けの補足があっても期限を返す', async () => {
  for (const note of ['This deadline applies to every invoice we issue.', 'This deadline applies to all account holders.']) {
    const s = await setup();
    const text = 'Invoices are due on the 20th. ' + note;
    assert.equal((await s.call(s.documents, actor, { title: 'Invoices', text, publish: true })).status, 201);
    await answerJob(await s.post('When is my invoice due?'), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
    assert.match((await s.adminTurns()).at(-1).answer, /^Invoices are due on the 20th\./u, note);
  }
});

for (const note of ['This deadline applies to subscribers only.', 'It applies only to subscribers.']) {
  test('英語の通常デモは直後の文で限定された請求期限を一般の回答に使わない ' + note, async () => {
    const s = await setup();
    const restricted = 'Invoices are due on the 20th. ' + note;
    const general = 'Invoices are due on the 30th.';
    const text = '# Invoices\n' + restricted + '\n\n# Invoices\n' + general + ' This offer applies to new members only.';
    assert.equal((await s.call(s.documents, actor, { title: 'Invoices', text, publish: true })).status, 201);
    for (const [question, answer] of [
      ['When is my invoice due?', general], ['When is my subscriber invoice due?', restricted],
    ]) {
      await answerJob(await s.post(question), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
      assert.equal((await s.adminTurns()).at(-1).answer, answer);
    }
  });
}

test('英語の通常デモは明示されたアカウント区分と連続する適用条件をすべて照合する', async () => {
  for (const [note, audience] of [
    ['This deadline applies to Standard account holders only.', 'Standard account holder'],
    ['This deadline applies only to Standard or Express accounts.', 'Standard account'],
    ['This deadline applies only to Standard or Express accounts.', 'Express account'],
    ['This deadline applies only to subscribers or members.', 'member'],
    ['This deadline applies only to subscribers or members.', 'subscriber'],
    ['It applies only to regular accounts.', 'regular'],
    ['This deadline applies to all account holders. It applies only to paper invoices.', 'paper'],
  ]) {
    const s = await setup();
    const limited = 'Invoices are due on the 18th. ' + note, general = 'Invoices are due on the 28th.';
    const text = '# Invoices\n' + limited + '\n\n# Invoices\n' + general;
    assert.equal((await s.call(s.documents, actor, { title: 'Invoices', text, publish: true })).status, 201);
    for (const [question, expected] of [['When is my invoice due?', general], ['When is my ' + audience + ' invoice due?', limited]]) {
      await answerJob(await s.post(question), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
      assert.equal((await s.adminTurns()).at(-1).answer, expected, question + ' ' + note);
    }
  }
});

test('英語の通常デモは複数の契約区分に共通の支払条件をどの区分にも適用する', async () => {
  for (const [limited, condition] of [
    ['Invoices are due on the 20th. This deadline applies only to Standard or Express accounts with automatic payments.', 'with automatic payments'],
    ['Invoices are due on the 20th for Standard or Express accounts that use paper invoices.', 'with paper invoices'],
  ]) {
    const s = await setup();
    const general = 'Invoices are due on the 30th.';
    const text = '# Invoices\n' + limited + '\n\n# Invoice deadlines\n' + general;
    assert.equal((await s.call(s.documents, actor, { title: 'Billing', text, publish: true })).status, 201);
    for (const account of ['Standard', 'Express']) {
      for (const suffix of ['', ' ' + condition]) {
        const question = 'When is my ' + account + ' account invoice due' + suffix + '?';
        await answerJob(await s.post(question), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
        const turn = (await s.adminTurns()).at(-1);
        if (suffix) assert.equal(turn.answer, limited, question);
        else assert.deepEqual(turn.sources, [], question);
      }
    }
    await answerJob(await s.post('When is my invoice due?'), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
    assert.equal((await s.adminTurns()).at(-1).answer, general);
  }
});

test('英語の通常デモは契約区分と支払方法の選択肢を別々に照合する', async () => {
  const s = await setup();
  const restricted = 'Invoices are due on the 20th. This deadline applies only to Standard or Express accounts with automatic or scheduled payments.';
  assert.equal((await s.call(s.documents, actor, { title: 'Billing', text: restricted, publish: true })).status, 201);
  for (const account of ['Standard', 'Express', 'Other']) {
    for (const method of ['', 'automatic', 'scheduled', 'cash']) {
      const question = 'When is my ' + account + ' account invoice due' + (method ? ' with ' + method + ' payments' : '') + '?';
      await answerJob(await s.post(question), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
      const turn = (await s.adminTurns()).at(-1);
      assert.equal(turn.answer === restricted, account !== 'Other' && ['automatic', 'scheduled'].includes(method), question);
    }
  }
});

test('英語の通常デモは主語・見出し・注記にある契約区分を期限の条件に使う', async () => {
  for (const [heading, restricted] of [
    ['Invoices', 'Standard account invoices are due on the 20th.'],
    ['Standard invoices', 'Invoices are due on the 20th.'],
    ['Invoices', 'Invoices are due on the 20th. Standard accounts only.'],
  ]) {
    const s = await setup();
    const general = 'Invoices are due on the 30th.';
    const text = '# ' + heading + '\n' + restricted + '\n\n# Invoice deadlines\n' + general;
    assert.equal((await s.call(s.documents, actor, { title: 'Invoices', text, publish: true })).status, 201);
    for (const [question, expected] of [['When is my invoice due?', general], ['When is my Standard account invoice due?', restricted]]) {
      await answerJob(await s.post(question), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
      assert.equal((await s.adminTurns()).at(-1).answer, expected, text);
    }
  }
});

test('英語の通常デモは請求期限に親見出しのアカウント区分を適用する', async () => {
  const s = await setup();
  const restricted = 'Invoices are due on the 20th.';
  const general = 'Invoices are due on the 30th.';
  const text = '# Business accounts\n\n## Invoices\n' + restricted + '\n\n# All accounts\n\n## Invoices\n' + general;
  assert.equal((await s.call(s.documents, actor, { title: 'Billing guide', text, publish: true })).status, 201);
  for (const [question, answer, location] of [
    ['When is this invoice due?', general, 'All accounts › Invoices'],
    ['When is my business invoice due?', restricted, 'Business accounts › Invoices'],
    ['When is my business account invoice due?', restricted, 'Business accounts › Invoices'],
  ]) {
    await answerJob(await s.post(question), s.rpc, async (_, input) => fixtureEnglishAnswer(input), 'local-fixture');
    const turn = (await s.adminTurns()).at(-1);
    assert.equal(turn.answer, answer);
    assert.equal(turn.sources[0].location, location);
  }
});

test('E11: 資料詳細と回答の出典で、自動の本文ラベルだけを英語に切り替える', async () => {
  const s = await setup();
  const title = 'Guide';
  const text = 'First paragraph.\n\n# 本文\nOriginal heading.\n\n## ヘッダー\nAnother paragraph.';
  const { documentId } = await (await s.call(s.documents, actor, { title, text, publish: true })).json();
  const doc = await (await s.call('/admin/bots/' + s.botId + '/documents/' + documentId, actor)).json();
  assert.equal(doc.text, text);
  assert.deepEqual(doc.sections.map((part: { location: string }) => sourceLocation('en', part)),
    ['Body', '本文', '本文 › ヘッダー']);
  await answerJob(await s.post('What does the guide say?'), s.rpc, async (_, input) => ({
    kind: 'answer', text: 'First paragraph. Original heading. Another paragraph.',
    cited: input.sources.filter(source => source.title === title).map(source => source.id),
  }), 'fixed');
  const turn = (await s.adminTurns()).at(-1);
  assert.deepEqual(turn.sources.map((part: { location: string }) => sourceLocation('ja', part)).sort(),
    ['本文', '本文', '本文 › ヘッダー']);
  assert.deepEqual(turn.sources.map((part: { location: string }) => sourceLocation('en', part)).sort(),
    ['Body', '本文', '本文 › ヘッダー']);
  assert.deepEqual((await s.turns()).at(-1).sources, []);
});

test('E11: 更新前に受け付けた質問の言語と出典を保ち、自動と判別できる本文だけに英語表記を補う', async t => {
  const previous = await localDatabase('202612100003_mixed_language_questions.sql');
  t.after(() => previous.db.close());
  await previous.db.query('insert into auth.users values ($1)', [actor]);
  const s = await setup(false, previous);
  const path = '/admin/bots/' + s.botId + '/chat-settings';
  assert.equal((await s.call(path, actor, { expectedVersion: 1, answerLanguage: 'auto' })).status, 200);
  for (const [title, text] of [['Plain', 'The status is ready.'], ['Heading', '# 本文\nThe status is ready.']]) {
    assert.equal((await s.call(s.documents, actor, { title, text, publish: true })).status, 201);
  }
  await answerJob(await s.post('What is the status?'), s.rpc, async (_, input) => ({
    kind: 'answer', text: 'The status is ready.',
    cited: input.sources.filter(source => ['Plain', 'Heading'].includes(source.title)).map(source => source.id),
  }), 'fixed');
  const before = (await s.adminTurns()).at(-1);
  assert.equal(before.sources.length, 2);
  const job = await s.post('Microsoft Teams 設定方法');
  const current = () => previous.db.query('select answer_language from cs_private.turns where id=$1', [job]);
  const pinned = await current();
  for (const migration of ['202612100004_question_context.sql', '202612100005_source_locations.sql']) {
    await previous.db.exec(await readFile(new URL('../supabase/migrations/' + migration, import.meta.url), 'utf8'));
  }
  assert.deepEqual((await current()).rows, pinned.rows);
  const after = (await s.adminTurns())[0];
  assert.deepEqual(after.sources, before.sources.map((source: { title: string }) =>
    source.title === 'Plain' ? { ...source, locationEn: 'Body' } : source));
});

test('E11: 移行前の本文に本や記号があっても、自動の本文と原文の見出しを区別する', async t => {
  const previous = await localDatabase('202612100004_question_context.sql');
  t.after(() => previous.db.close());
  await previous.db.query('insert into auth.users values ($1)', [actor]);
  const s = await setup(false, previous);
  const samples = [
    { title: 'Plain', text: '本サービスは荷物追跡に対応しています。', english: 'Body' },
    { title: 'Plain ampersand', text: 'Billing & support are available.', english: 'Body' },
    { title: 'ATX heading', text: '# **本文**\n荷物を追跡できます。', english: '本文' },
    { title: 'Setext heading', text: '&#26412;文\n===\n荷物を追跡できます。', english: '本文' },
    { title: 'BOM heading', text: '\ufeff# 本文\r\n\r\n荷物を追跡できます。', english: '本文' },
    { title: 'BOM decorative image', text: '\ufeff# ![](logo.png)\n\nDelivery instructions.', english: 'Body' },
    { title: 'BOM empty link', text: '\ufeff# [](guide.md "Guide") ###\n\nDelivery instructions.', english: 'Body' },
    { title: 'BOM image with heading text', text: '\ufeff# ![本文](logo.png)\n\nDelivery instructions.', english: '本文' },
    { title: 'Decorative image without BOM', text: '# ![](logo.png)\n\n本サービスのご案内です。', english: 'Body' },
    { title: 'BOM image with parentheses in URL', text: '\ufeff# ![](logo(v2).png)\n\nDelivery instructions.', english: 'Body' },
    { title: 'Authored title between decorations', text: '# ![](logo.png)本文![](icon(v2).png)\n\n本サービスのご案内です。', english: '本文' },
    { title: 'Horizontal rule', text: '本サービスは荷物追跡に対応しています。\r\n\r\n---\r\n\r\n次の段落です。', english: 'Body' },
  ];
  const ids = new Map<string, string>();
  for (const { title, text } of samples) {
    const { documentId } = await (await s.call(s.documents, actor, { title, text, publish: true })).json();
    ids.set(title, documentId);
  }
  await answerJob(await s.post('Where do I track my parcel?'), s.rpc, async (_, input) => ({
    kind: 'answer', text: 'You can track your parcel.', cited: input.sources.filter(source => ids.has(source.title)).map(source => source.id),
  }), 'fixed');
  const before = (await s.adminTurns()).at(-1);
  assert.equal(before.sources.length, samples.length);
  for (const migration of ['202612100005_source_locations.sql', '202612100013_existing_body_locations.sql']) {
    await previous.db.exec(await readFile(new URL('../supabase/migrations/' + migration, import.meta.url), 'utf8'));
  }
  const beforeRepair = (await s.adminTurns()).at(-1);
  assert.equal(beforeRepair.sources.find((source: { title: string }) => source.title === 'BOM heading').locationEn, 'Body');
  assert.equal(beforeRepair.sources.find((source: { title: string }) => source.title === 'BOM decorative image').locationEn, 'Body');
  assert.equal(beforeRepair.sources.find((source: { title: string }) => source.title === 'Horizontal rule').locationEn, undefined);
  await previous.db.exec(await readFile(new URL('../supabase/migrations/202612100016_legacy_location_boundaries.sql', import.meta.url), 'utf8'));
  const afterRepair = (await s.adminTurns()).at(-1);
  assert.equal(afterRepair.sources.find((source: { title: string }) => source.title === 'BOM decorative image').locationEn, undefined);
  await previous.db.exec(await readFile(new URL('../supabase/migrations/202612100019_decorative_heading_locations.sql', import.meta.url), 'utf8'));
  const afterDecorative = (await s.adminTurns()).at(-1);
  for (const title of ['Decorative image without BOM', 'BOM image with parentheses in URL'])
    assert.equal(afterDecorative.sources.find((source: { title: string }) => source.title === title).locationEn, undefined);
  await previous.db.exec(await readFile(new URL('../supabase/migrations/202612100021_legacy_decorative_body.sql', import.meta.url), 'utf8'));
  const after = (await s.adminTurns()).at(-1);
  assert.equal(after.answer, before.answer);
  for (const { title, text, english } of samples) {
    const detail = await (await s.call('/admin/bots/' + s.botId + '/documents/' + ids.get(title), actor)).json();
    assert.equal(detail.text, text);
    assert.equal(sourceLocation('en', detail.sections[0]), english);
    if (title === 'BOM heading') assert.equal(detail.sections[0].text, '荷物を追跡できます。');
    const source = before.sources.find((item: { title: string }) => item.title === title);
    assert.deepEqual(after.sources.find((item: { title: string }) => item.title === title),
      english === 'Body' ? { ...source, locationEn: 'Body' } : source);
  }
});

test('E11: 旧版の導入が後の見出しと同じ位置名でも自動の本文だけを英語化する', async t => {
  const legacy = '202612100004_question_context.sql';
  const previous = await localDatabase(legacy);
  t.after(() => previous.db.close());
  await previous.db.query('insert into auth.users values ($1)', [actor]);
  const s = await setup(false, previous);
  const body = '本サービスは荷物追跡に対応しています。';
  const samples = [
    { title: 'Decorative introduction', text: '\ufeff# ![](logo(v2).png)\r\n\r\n' + body + '\r\n\r\n## 追跡方法\r\n追跡ページを開きます。\r\n\r\n# 本文\r\n' + body,
      original: ['本文', '追跡方法', '本文'], expected: ['Body', '追跡方法', '本文'] },
    { title: 'Plain introduction', text: '本' + '案内です。'.repeat(820) + '\n\n本文\n===\n' + body,
      original: ['本文', '本文', '本文'], expected: ['Body', 'Body', '本文'] },
    { title: 'Code fence in introduction', text: body + '\n\n~~~sh\n# Print settings\nshow-settings\n~~~\n\n## 利用法\n設定を開きます。',
      original: ['本文', '利用法'], expected: ['Body', '利用法'] },
    { title: 'Different fence markers', text: body + '\n\n````sh\n~~~\n```\n# Hidden heading\n`````\n\n本文\n===\n設定を開きます。',
      original: ['本文', '本文'], expected: ['Body', '本文'] },
    { title: 'Reference image introduction', text: '# ![][ Logo ]\n\n' + body + '\n\n## 利用法\n設定を開きます。\n\n[logo]: ./logo.png',
      original: ['本文', '利用法'], expected: ['Body', '利用法'] },
    { title: 'Reference image before a single section', text: '# ![][logo]\n\n' + body + '\n\n[logo]: ./logo.png',
      original: ['本文'], expected: ['Body'] },
    { title: 'Multiple reference images', text: '# ![][logo] ![][Banner image]\n\n' + body + '\n\n## 利用法\n設定を開きます。\n\n[logo]: ./logo.png\n[banner image]: ./banner.png',
      original: ['本文', '利用法'], expected: ['Body', '利用法'] },
    { title: 'Multiline reference definition', text: '# ![][logo]\n\n' + body + '\n\n## 利用法\n設定を開きます。\n\n[logo]:\n  ./logo.png',
      original: ['本文', '利用法'], expected: ['Body', '利用法'] },
    { title: 'Setext decoration with indented definition', text: '![][logo] ![][banner]\n===\n\n' + body + '\n\n## 利用法\n設定を開きます。\n\n[logo]:\n\t./logo.png\n[banner]:\n    ./banner.png',
      original: ['本文', '利用法'], expected: ['Body', '利用法'] },
    { title: 'Indented code in introduction', text: body + '\n\n    # Example\n\n## 利用法\n設定を開きます。',
      original: ['本文', '利用法'], expected: ['Body', '利用法'] },
    { title: 'Hidden heading before real heading', text: body + '\n\n<!--\n# Hidden heading\n~~~\n-->\n\n# 本文\n設定を開きます。',
      original: ['本文', '本文'], expected: ['Body', '本文'] },
    { title: 'Heading inside a list item', text: body + '\n\n- Example\n  # Template\n  show settings\n\n## 利用法\n設定を開きます。',
      original: ['本文', '利用法'], expected: ['Body', '利用法'] },
    { title: 'Heading inside an HTML block', text: body + '\n\n<pre>\n# Template\nshow settings\n</pre>\n\n# 本文\n設定を開きます。',
      original: ['本文', '本文'], expected: ['Body', '本文'] },
    { title: 'Consecutive decorative headings', text: '# ![][logo]\n\n## ![][banner]\n\n' + body + '\n\n## 利用法\n設定を開きます。\n\n[logo]: ./logo.png\n[banner]: ./banner.png',
      original: ['本文', '利用法'], expected: ['Body', '利用法'] },
    { title: 'Empty decorative section', text: '# ![](logo.png)\n\n# ![](banner.png)\n\n' + body + '\n\n# 本文\n設定を開きます。',
      original: ['本文', '本文', '本文'], expected: ['Body', 'Body', '本文'] },
    { title: 'Decoration resets a former heading', text: '# 利用方法\n最初の説明です。\n\n# ![](banner.png)\n画像の後の説明です。\n\n# 本文\n原文の見出しです。',
      original: ['利用方法', '本文', '本文'], expected: ['利用方法', 'Body', '本文'] },
    { title: 'Linked image resets a former heading', text: '# 利用方法\n最初の説明です。\n\n# [![](banner.png)](/help)\n画像の後の説明です。\n\n# 本文\n原文の見出しです。',
      original: ['利用方法', '本文', '本文'], expected: ['利用方法', 'Body', '本文'] },
    { title: 'Linked image with alt text', text: '# 利用方法\n最初の説明です。\n\n# [![本文](banner.png)](/help)\n画像の後の説明です。',
      original: ['利用方法', '本文'], expected: ['利用方法', '本文'] },
    ...['# [**![](banner.png)**](/help)', '# *[![](banner.png)](/help)*', '[\n![](banner.png)\n](/help)\n====',
      '# [![](banner.png)](/help)', '# [**![](one.png) ![](two.png)**](/help)',
      '# [**_![](banner.png)_**](/help)', '# [![&nbsp;](banner.png)](/help)'].map((heading, index) => ({
      title: 'Formatted linked image ' + index,
      text: '# 利用方法\n' + (index === 3 ? '\u00a0' : '') + '最初の説明です。\n\n' + heading +
        '\n画像の後の説明です。\n\n# 本文\n原文の見出しです。',
      original: ['利用方法', '本文', '本文'], expected: ['利用方法', 'Body', '本文'],
    })),
    { title: 'Two linked images with an authored label', text: '# 利用方法\n最初の説明です。\n\n# [**![本文](one.png) ![](two.png)**](/help)\n画像の後の説明です。',
      original: ['利用方法', '本文'], expected: ['利用方法', '本文'] },
    ...['\u00a0', '\u3000', '\u202f'].map((space, index) => ({
      title: 'Trailing whitespace ' + index,
      text: '# 利用方法\n前の本文です。' + space + '\n\n# [**![](one.png) ![](two.png)**](/help)\n画像後の説明です。\n\n# 本文\n原文の見出しです。',
      original: ['利用方法', '本文', '本文'], expected: ['利用方法', 'Body', '本文'],
    })),
    { title: 'Whitespace in alt text', text: '# 利用方法\n前の本文です。\n\n# [**![　](one.png) ![](two.png)**](/help)\n画像後の説明です。',
      original: ['利用方法', '本文'], expected: ['利用方法', 'Body'] },
    { title: 'Formatted linked image with alt text', text: '# 利用方法\n最初の説明です。\n\n# [**![本文](banner.png)**](/help)\n画像の後の説明です。',
      original: ['利用方法', '本文'], expected: ['利用方法', '本文'] },
    { title: 'Rule directly after a list', text: '# 利用方法\n- アプリを開く\n---\n設定方法の説明です。\n\n# ![](banner.png)\n画像後の説明です。\n\n# 本文\n原文の見出しです。',
      original: ['利用方法', '本文', '本文'], expected: ['利用方法', 'Body', '本文'] },
    { title: 'Multiline Setext heading', text: '利用方法の\n共通手順\n===\n最初の説明です。\n\n# ![](banner.png)\n画像後の説明です。\n\n# 本文\n原文の見出しです。',
      original: ['利用方法の\n共通手順', '本文', '本文'], expected: ['利用方法の\n共通手順', 'Body', '本文'] },
    { title: 'Decoration keeps an authored ancestor', text: '# 本文\n最初の説明です。\n\n## ![](banner.png)\n親見出しの説明です。\n\n![](logo.png)\n===\n自動の本文です。',
      original: ['本文', '本文', '本文'], expected: ['本文', '本文', 'Body'] },
    { title: 'Introduction on both sides of decoration', text: '[logo]: ./logo.png\n\n# ![][logo]\n\n' + body + '\n\n## 利用法\n設定を開きます。',
      original: ['本文', '本文', '利用法'], expected: ['Body', 'Body', '利用法'] },
    { title: 'Inline image after blank line', text: '\n\n# ![](logo.png)\n\n' + body + '\n\n## 利用法\n設定を開きます。',
      original: ['本文', '利用法'], expected: ['Body', '利用法'] },
    { title: 'One missing reference', text: '# ![][logo] ![][missing]\n\n' + body + '\n\n[logo]: ./logo.png',
      original: ['![][missing]'], expected: ['![][missing]'] },
    { title: 'Authored Setext body label', text: '本文\n===\n本文\n\n<!--\n# Hidden\n-->',
      original: ['本文'], expected: ['本文'] },
    { title: 'Reference image with alt text', text: '# ![本文][logo]\n\n' + body + '\n\n## 利用法\n設定を開きます。\n\n[logo]: ./logo.png',
      original: ['本文', '本文 › 利用法'], expected: ['本文', '本文 › 利用法'] },
    { title: 'Authored body label', text: '# 本文\n' + body + '\n\n# 追跡方法\n追跡ページを開きます。',
      original: ['本文', '追跡方法'], expected: ['本文', '追跡方法'] },
  ];
  const ids = new Map<string, string>();
  for (const sample of samples) {
    const res = await s.call(s.documents, actor, { title: sample.title, text: sample.text, publish: true });
    assert.equal(res.status, 201);
    ids.set(sample.title, (await res.json()).documentId);
  }
  await answerJob(await s.post('荷物の追跡方法は？'), s.rpc, async (_, input) => ({
    kind: 'answer', text: '追跡ページを開きます。', cited: input.sources.filter(source => ids.has(source.title)).map(source => source.id),
  }), 'fixed');
  const before = (await s.adminTurns()).at(-1);
  const migrations = new URL('../supabase/migrations/', import.meta.url);
  const expected = new Map<string, string>();
  for (const sample of samples) {
    const { rows } = await previous.db.query<{ id: string; position: number }>(
      'select id,position from cs_private.sections where document_id=$1 order by position', [ids.get(sample.title)]);
    assert.equal(rows.length, sample.expected.length);
    for (const row of rows) expected.set(row.id, sample.expected[row.position - 1]);
  }
  for (const filename of (await readdir(migrations)).filter(name => name.endsWith('.sql') && name > legacy).sort()) {
    await previous.db.exec(await readFile(new URL(filename, migrations), 'utf8'));
  }
  const after = (await s.adminTurns()).at(-1);
  assert.equal(after.answer, before.answer);
  assert.deepEqual(after.sources, before.sources.map((source: { sectionId: string }) =>
    expected.get(source.sectionId) === 'Body' ? { ...source, locationEn: 'Body' } : source));
  for (const sample of samples) {
    const detail = await (await s.call('/admin/bots/' + s.botId + '/documents/' + ids.get(sample.title), actor)).json();
    assert.equal(detail.text, sample.text);
    assert.deepEqual(detail.sections.map((section: { location: string }) => section.location), sample.original);
    assert.deepEqual(detail.sections.map((section: { location: string }) => sourceLocation('en', section)), sample.expected);
  }
});
