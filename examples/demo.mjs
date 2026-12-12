import { fixtureEnglishAnswer, fixtureLookup } from './fixture-lookup.ts';
// All state and identities in this demo exist only in the local process.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from '../supabase/functions/_shared/db.ts';
import { createApi, readJson } from '../supabase/functions/api/handler.ts';
import { localDatabase } from '../tests/support/local-db.ts';
import { readPublicPage } from '../supabase/functions/_shared/public-page.ts';
import { generalSearch, researchClient } from '../workers/answer/research-client.ts';
import { officeUrl, helpIndexUrl, pairingHelpUrl, indicatorUrl, demoSearch, demoHelpHtml, demoReferenceUrl, readDemoReferencePage } from './demo-reference-page.ts';
import { answerJob } from '../workers/answer/answer.ts';
import { answerModels, serverAnswerDefault } from '../supabase/functions/_shared/answer-models.ts';
import { answerEngines } from '../workers/answer/models.ts';
import { deliverMail } from '../workers/mail/deliver.ts';
import { mailpit } from './mailpit.ts';
import { createHost } from './host.mjs';

import { localOriginals } from './local-originals.ts';
import { pdfOcr } from '../workers/ingest/pdf-ocr.ts';
import { imageOcr } from '../workers/ingest/image.ts';
import { ingest } from '../workers/ingest/ingest.ts';
import { removeRetiredOriginals } from '../workers/ingest/cleanup.ts';

const language = process.env.DEMO_LANGUAGE === 'en' ? 'en' : 'ja';
const live = process.argv.includes('--live') || process.argv.includes('--openai');
if (live && ![process.env.OPENAI_API_KEY, process.env.ANTHROPIC_API_KEY, process.env.GEMINI_API_KEY].some(key => key?.trim())) {
  throw new Error('プロジェクト直下の .env に OPENAI_API_KEY、ANTHROPIC_API_KEY、GEMINI_API_KEY のいずれかを設定してください。');
}
const readers = live ? { pdf: pdfOcr(process.env), image: imageOcr(process.env) } : {};
const root = resolve('out');
await readFile(resolve(root, 'chat/index.html')).catch(() => {
  throw new Error('先に pnpm run build を実行してください。');
});
const port = Number(process.env.HOST_PORT ?? 4100),
  uiPort = Number(process.env.WIDGET_PORT ?? 4101);
const hostOrigin = 'http://127.0.0.1:' + port,
  widgetOrigin = 'http://127.0.0.1:' + uiPort;
const apiBase = 'http://local.invalid/api';
const { db, rpc, adminRead } = await localDatabase();
const actor = randomUUID(),
  adminToken = randomUUID();
await db.query('insert into auth.users values ($1)', [actor]);
const adminPassword = process.env.DEMO_ADMIN_PASSWORD || randomBytes(12).toString('hex');
const adminSessions = new Map();
const jobs = new Set(), mailJobs = new Set();
const mailpitOrigin = process.env.MAILPIT_URL;
const mailConfig = { sender: 'support-bot@example.test', adminOrigin: widgetOrigin, scope: mailpitOrigin ? 'mailpit' : 'demo' };
const sendMail = mailpitOrigin ? mailpit(mailpitOrigin) : async id => ({ state: 'sent', id: 'demo-' + id });
const storage = localOriginals(widgetOrigin),
  imports = new Set();
const serverDefault = serverAnswerDefault(process.env, !!process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY);
const api = createApi({
  serverDefault,
  readReferencePage: (url, options) => readDemoReferencePage(url, live ? readPublicPage : undefined, options, widgetOrigin),
  researchKey: adminToken,
  rpc,
  storage,
  dispatchMail: async id => { mailJobs.add(id); },
  dispatchImport: async (id) => {
    imports.add(id);
  },
  adminRead,
  adminOrigin: widgetOrigin,
  creators: new Set([actor]),
  verifyAdmin: async (token) => {
    if (token !== adminToken && !(adminSessions.get(token) > Date.now()))
      throw new HttpError(401, 'unauthorized');
    return actor;
  },
  dispatch: async (id) => {
    jobs.add(id);
  },
});
async function admin(path, data) {
  const res = await api(
    new Request(apiBase + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + adminToken, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    }),
  );
  if (!res.ok) throw new Error('demo_setup_failed ' + res.status);
  return res.json();
}
const { botId } = await admin('/admin/bots', { name: language === 'en' ? 'Aonami Delivery' : '青波便' });
const { key } = await admin('/admin/bots/' + botId + '/installations', { origin: hostOrigin });
await admin('/admin/bots/' + botId + '/handoff-settings', {
  email: 'support@example.test', days: 30, expectedVersion: 1,
});
if (language === 'en') await admin('/admin/bots/' + botId + '/chat-settings', {
  expectedVersion: 1, displayLanguage: 'en', answerLanguage: 'en', mailLanguage: 'en',
});
const fixture = language === 'en'
  ? '# Payment deadline\nInvoices are due on the 20th of the following month.\n'
  : await readFile(new URL('../tests/fixtures/支払方法.md', import.meta.url), 'utf8');
await admin('/admin/bots/' + botId + '/documents/direct', {
  title: language === 'en' ? 'Aonami Delivery payment guide' : '青波便の支払方法',
  text: fixture,
  publish: true,
});
const password = process.env.DEMO_PASSWORD ?? randomBytes(8).toString('hex');
const host = createHost({
  hostOrigin,
  widgetOrigin,
  botId,
  apiBase,
  installationKey: key,
  subjectSecret: randomUUID(),
  password,
  language,
  requestApi: api,
});
const types = {
  '.html': 'text/html;charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
};
async function demoAdmin(request, path) {
  if (request.method !== 'GET' && request.headers.get('origin') !== widgetOrigin) {
    return Response.json({ error: 'invalid_origin' }, { status: 403 });
  }
  if (path === '/api/admin/session' && request.method === 'POST') {
    const { password } = await readJson(request);
    const candidate = Buffer.from(typeof password === 'string' ? password : '');
    const expected = Buffer.from(adminPassword);
    if (candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) {
      return Response.json({ error: 'invalid_login' }, { status: 401 });
    }
    for (const [key, until] of adminSessions) if (until <= Date.now()) adminSessions.delete(key);
    const token = randomUUID();
    const expiresAt = Date.now() + 3600000;
    adminSessions.set(token, expiresAt);
    return Response.json({ token, expiresAt });
  }
  if (path === '/api/admin/logout' && request.method === 'POST') {
    adminSessions.delete(request.headers.get('authorization')?.replace(/^Bearer /, ''));
    return new Response(null, { status: 204 });
  }
  const response = await api(request);
  if (response.ok && path.endsWith('/chat-settings')) {
    const unavailable = live ? ['default', ...Object.keys(answerModels)].filter(setting => {
      try {
        if (setting === 'default') realEngines(serverDefault.model, serverDefault.provider);
        else realEngines(setting);
        return false;
      }
      catch { return true; }
    }) : [];
    return Response.json({ ...await response.json(), demoModels: { live, unavailable } });
  }
  return response;
}

const notFoundPage = await readFile(resolve(root, '404.html'));
function sendNotFound(req, res) {
  const html = ['GET', 'HEAD'].includes(req.method) && req.headers.accept?.includes('text/html');
  res.writeHead(404, html ? { 'content-type': types['.html'] } : {});
  res.end(html && req.method === 'GET' ? notFoundPage : undefined);
}

const staticServer = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, widgetOrigin);
    const route = decodeURIComponent(url.pathname);
    if (req.headers.host !== new URL(widgetOrigin).host) {
      res.writeHead(400);
      return res.end();
    }
    if (route.startsWith('/demo-help/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD' });
        return res.end();
      }
      const html = await demoHelpHtml(route);
      if (html === undefined) return sendNotFound(req, res);
      res.writeHead(200, { 'content-type': types['.html'] });
      return res.end(req.method === 'GET' ? html : undefined);
    }
    if (route.startsWith('/api/admin/') || route.startsWith('/api/chat/') || route.startsWith('/demo-files/')) {
      const request = new Request(widgetOrigin + req.url, {
        method: req.method,
        headers: req.headers,
        ...(['GET', 'HEAD'].includes(req.method) ? {} : { body: req, duplex: 'half' }),
      });
      let response;
      try {
        if (route.startsWith('/demo-files/')) response = await storage.handle(request);
        else if (route.startsWith('/api/chat/')) response = await api(request);
        else response = await demoAdmin(request, route);
      } catch (error) {
        response = Response.json(
          { error: error instanceof HttpError ? error.message : 'request_failed' },
          { status: error instanceof HttpError ? error.status : 503 },
        );
      }
      res.writeHead(response.status, {
        ...Object.fromEntries(response.headers),
        'cache-control': 'no-store',
      });
      return res.end(Buffer.from(await response.arrayBuffer()));
    }
    if (route === '/admin') {
      res.writeHead(308, { location: '/admin/' + url.search });
      return res.end();
    }
    if (route.startsWith('/admin/')) {
      res.setHeader('x-frame-options', 'DENY');
      res.setHeader('referrer-policy', 'no-referrer');
    }
    const file = resolve(root, '.' + route + (route.endsWith('/') ? 'index.html' : ''));
    if (!file.startsWith(root + sep)) throw new Error('invalid_path');
    const content = await readFile(file);
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' });
    res.end(content);
  } catch {
    sendNotFound(req, res);
  }
});
const fixtureAnswer = async (_model, input) => {
  if (input.answerLanguage === 'en') return fixtureEnglishAnswer(input);
  const lookup = await fixtureLookup(input, storage);
  if (lookup) return lookup;
  // In fixture mode only quote a candidate that names the topic. A weak
  // retrieval match such as 「期限」 alone is insufficient for 「返品受付期限」.
  const topic = input.question
    .trim()
    .split(/[のはをが、。？?]/u, 1)[0]
    .trim();
  const src = input.sources.find(
    (source) =>
      topic && (source.title + '\n' + (source.location ?? '') + '\n' + source.text).includes(topic),
  );
  if (input.question.includes('窓口') && (/最新|現在/.test(input.question) || (!src && input.question.includes('受付時間')))) {
    const page = input.pages?.find(p => p.url === demoReferenceUrl(officeUrl, widgetOrigin));
    const hours = page?.text.split('\n').find(line => line.includes('受け付けます'));
    if (hours) return { kind: 'answer', text: hours, cited: [page.id] };
    const index = input.referenceSites?.findIndex(site => site.url === officeUrl) ?? -1;
    if (index >= 0) return { kind: 'research', sites: ['R' + (index + 1)], terms: ['窓口'] };
    return { kind: 'insufficient' };
  }
  if (!src) {
    const pairing = /波灯リーダー|E17/i.test(input.question);
    if (pairing || input.question.includes('凪色センサー')) {
      const page = input.pages?.find(p => p.url === demoReferenceUrl(pairing ? pairingHelpUrl : indicatorUrl, widgetOrigin));
      const step = page?.text.split('\n').find(line => line.includes(pairing ? '再ペアリング' : '校正開始'));
      if (step && (!pairing || /E17|再接続|ペアリング/i.test(input.question))) {
        const marker = page.foundUrl ? '[[W' + (input.pages.indexOf(page) + 1) + ']]' : '';
        return { kind: 'answer', text: step + marker, cited: [page.id] };
      }
      if (!input.pages || input.canSearch) {
        const index = input.referenceSites?.findIndex(site => [pairingHelpUrl, helpIndexUrl].includes(site.url)) ?? -1;
        return { kind: 'research', sites: index >= 0 ? ['R' + (index + 1)] : [],
          terms: pairing ? ['波灯リーダー', 'E17'] : ['凪色センサー', '点滅'] };
      }
    }
  }
  if (src?.workbook || (!src && input.sources.some(s => s.workbook)))
    return { kind: 'insufficient', text: 'Excel原本を分析するには、APIキーを設定して pnpm run demo:live でデモを起動してください。' };
  if (!src) return { kind: 'insufficient' };
  return {
    kind: 'answer',
    text:
      src.text
        .split('\n')
        .filter((line) => line && !line.startsWith('#'))
        .join('\n') || src.text,
    cited: [src.id],
  };
};
const realEngines = answerEngines(process.env, storage);
function selectEngine(setting, provider) {
  if (!live) return { model: 'local-fixture', generate: fixtureAnswer };
  const { model, generate } = realEngines(setting, provider);
  return {
    model,
    generate: (name, input, start, deadline, ownership) => generate(name, input, async (provider, modelId) => {
      const finish = await start(provider, modelId);
      return result => {
        finish(result);
        console.info('回答モデルのトークン使用量', modelId, result.usage);
      };
    }, deadline, ownership),
  };
}
const web = researchClient(apiBase, api, adminToken);
const lookup = demoSearch(live, process.env.OPENAI_API_KEY);
const search = lookup ? generalSearch(rpc, lookup, web.readResults) : undefined;
let running = false;
setInterval(async () => {
  if (running) return;
  running = true;
  try {
    const dueMail = await rpc('cs_mail_due', {});
    for (const id of dueMail) mailJobs.add(id);
    for (const id of mailJobs) {
      mailJobs.delete(id);
      try {
        await deliverMail(id, rpc, mailConfig, sendMail);
      } catch {
        setTimeout(() => mailJobs.add(id), 30000).unref();
      }
    }
    const due = await rpc('cs_imports_due', {});
    if (due.length) {
      await rpc('cs_imports_sent', { jobs: due });
      for (const id of due) imports.add(id);
    }
    for (const id of imports) {
      imports.delete(id);
      try {
        await ingest(id, rpc, storage, readers);
      } catch {
        setTimeout(() => imports.add(id), 30000).unref();
      }
    }
    const recovered = await rpc('cs_maintenance', {});
    if (recovered.length) {
      await rpc('cs_mark_dispatched', { jobs: recovered });
      for (const job of recovered) jobs.add(job);
    }
    for (const job of jobs) {
      jobs.delete(job);
      try {
        await answerJob(job, rpc, selectEngine, web.crawl, search);
      } catch (error) {
        const code =
          error instanceof Error && /^(?:openai|anthropic|google)_http_\d{3}$/.test(error.message)
            ? error.message
            : 'answer_processing_error';
        console.error('回答処理の再試行を予約しました。', job, code);
        setTimeout(() => jobs.add(job), 1000).unref();
      }
    }
    await removeRetiredOriginals(rpc, storage);
  } catch {
    console.error('ローカルの回答処理を再試行します。');
  } finally {
    running = false;
  }
}, 1000).unref();
staticServer.listen(uiPort, '127.0.0.1');
host.listen(port, '127.0.0.1', () =>
  console.log(language === 'en'
    ? `Host ${hostOrigin}\nDemo password ${password}\nAdmin dashboard ${widgetOrigin}/admin/\nAdmin password ${adminPassword}\nSample question “When is my invoice due?”`
    : '設置先 ' +
      hostOrigin +
      '\nデモ用パスワード ' +
      password +
      '\n資料管理 ' +
      widgetOrigin +
      '/admin/\n管理者用パスワード ' +
      adminPassword +
      '\n質問例「請求書の支払期限はいつですか？」' +
      (live ? '（実API使用。回答モデルは管理画面の「会話設定」で選択）' : '（架空資料による模擬回答）'),
  ),
);
