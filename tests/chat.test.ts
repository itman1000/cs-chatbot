import { createServer } from 'node:http';
import { once } from 'node:events';
import { deliverMail, resend, type SendMail } from '../workers/mail/deliver.ts';
import { mailpit } from '../examples/mailpit.ts';
import { fixtureLookup } from '../examples/fixture-lookup.ts';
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
import { readFile } from 'node:fs/promises';
import { createApi } from '../supabase/functions/api/handler.ts';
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
import { resolveAnswer } from '../workers/answer/corpus.ts';
import { workbookInstructions } from '../workers/answer/workbooks.ts';
import { solWebSearch } from '../workers/answer/sol-search.ts';
import { generalSearch, researchClient, type SearchWeb } from '../workers/answer/research-client.ts';
import type { AddressCheck, PageReader } from '../supabase/functions/_shared/web-research.ts';
import { demoReferenceUrl, officeUrl, helpIndexUrl, pairingHelpUrl, indicatorUrl, readDemoReferencePage } from '../examples/demo-reference-page.ts';
import { pageText } from '../supabase/functions/_shared/public-page.ts';
import { attemptedStepsDraft } from '../supabase/functions/_shared/attempted-steps.ts';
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
      return { kind:'research', sites:['R1'], terms:['窓口'] };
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
  const details = 'AK-01は改訂2の290件、AK-02は210件、AK-07は20件。AK-01の旧版、最新が取消のAK-03、大阪待機と東京検証は対象外です。';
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
      { item: 2, text: details, evidence: [{ source }, { source: section, quote: '改訂番号が最大の行を採用する。' }] },
    ] }, scenario === '計画のみ');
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
    jobId: job, question: item.question, answer: '支払期限は翌月20日です。', status: 'answered',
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
  const initial = { version: 1, idleMinutes: 30, retentionMinutes: 1, answerModel: 'default', answerTimeoutSeconds: 120, retryModel: 'none', solRetryEnabled: false };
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
    const local = {source:book}, web = {source:'W1',quote:rule}, cells = [{source:book,sheet:'キュー設定',range:'A6:I6'}];
    calls.push(req.model);
    let result: object;
    if (input.reviewComparison) {
      assert.equal(req.model,terra);
      assert.equal(input.question,question);
      assert.deepEqual(input.reviewComparison.map((f: {cited:string[]}) => f.cited),[[book,'W1'],[book],[book]]);
      result = {kind:'coverage',missing:gaps,excelCells:cells,findings:corrections.map((text,i) => ({
        item:i+1,text,evidence:scenario === '点検で補完' ? [local,web] : [local],
      }))};
    } else if (!input.checkItems) {
      result = {kind:'research',terms:['AWS'],items:[{label:'必須条件',terms:['AWS']},
        {label:'バッチ窓と可視性の設定値',terms:[]},{label:'台帳の最大受信回数',terms:[]}],excelCells:cells,
        findings:[{item:2,text:'バッチ窓15秒、可視性240秒です。',evidence:[local]},
          {item:3,text:'現在の最大受信回数は3です。',evidence:[local]}]};
    } else if (req.model === terra) {
      result = {kind:'findings',findings:[{item:1,text:'45秒は240秒以下で必須条件を満たします。',evidence:[local,{source:'W1',quote:minimum}]}],excelCells:cells};
    } else {
      assert.deepEqual(input.checkItems,gaps.map((label,i) => ({item:4+i,label,compareSources:true})));
      assert.equal(input.answerDraft,undefined);
      assert.equal(input.reviewComparison,undefined);
      result = {kind:'findings',excelCells:cells,findings:corrections.map((text,i) => ({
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
    assert.deepEqual(calls.splice(0),scenario === '点検で補完' ? [terra,terra,terra] : [terra,terra,terra,sol]);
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
  const fact = '関数45秒は可視性240秒以内です。推奨285秒には45秒不足します。';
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
    const truncates = scenario === '再試行も上限' || (req.model === astra && (scenario === '根拠照合' ? !!input.checkItems : !input.checkItems));
    if (truncates) {
      const reason = scenario === '初回' || scenario === '再試行も上限' ? 'max_output_tokens' : scenario === 'フィルター' ? 'content_filter' : undefined;
      return Response.json({status:'incomplete',incomplete_details:reason ? {reason} : null,
        usage:{input_tokens:9918,output_tokens:scenario === '理由不明' ? 100 : 4000},
        output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'途切れた回答'}]}]});
    }
    const source = req.input[1].content[0].text.match(/\[(S\d+)\] Excel原本/)[1];
    const result = input.checkItems ? {kind:'findings',findings:[{item:1,text:fact,evidence:[{source},{source:'W1',quote}]}],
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
    if (!input.checkItems) {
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
  assert.deepEqual(models.splice(0), [terra, terra, sol]);
  assert.equal(searches, 2);
  const turn = (await s.adminTurns()).at(-1);
  assert.equal(turn.answer, answer);
  assert.equal(turn.sources[0].location, 'キュー設定 A6:I6');
  assert.equal(turn.sources[1].url, page.url);
  assert.deepEqual((await local.db.query('select model,purpose,outcome from cs_private.answer_model_calls where job_id=$1 order by ordinal', [job])).rows, [
    { model: terra, purpose: 'answer', outcome: 'succeeded' },
    { model: terra, purpose: 'evidence_check', outcome: 'failed' },
    { model: sol, purpose: 'evidence_check', outcome: 'succeeded' },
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
    if (!req.url!.endsWith('/cs_web_search_context')) res.write('1');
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
  const stages = ['openai', 'anthropic', 'google', 'cs_web_search_context', 'cs_complete', 'cs_retry', 'cs_fail_answer'];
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
  const raw = await readFile(new URL('./fixtures/' + filename, import.meta.url));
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
  const bytes = input ?? await readFile(new URL('./fixtures/' + filename, import.meta.url));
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
    image: async () => [{ location: '画面右下', text: '変更を保存' }],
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
    return {kind:'answer', text:note.text, cited:[note.id]};
  }, 'fixture');
  assert.match((await s.turns()).at(-1).answer, /300円/);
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
  const filename = '送料表_v1.pdf', bytes = await readFile(new URL('./fixtures/' + filename, import.meta.url));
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
    [first.id, await readFile(new URL('./fixtures/' + complex, import.meta.url))],
    [simple.id, await readFile(new URL('./fixtures/' + regular, import.meta.url))],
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
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), await readFile(new URL('./fixtures/' + filename, import.meta.url)));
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

