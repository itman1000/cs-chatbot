import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

async function serveExport(page, widget) {
  await page.route(widget + '/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    const file = ['/admin/', '/chat/'].includes(pathname) ? pathname + 'index.html' : pathname;
    if (file === '/embed.js' || file === '/chat/index.html' || file === '/admin/index.html' || file.startsWith('/_next/static/')) {
      await route.fulfill({ path: fileURLToPath(new URL('../../out' + file, import.meta.url)) });
    } else await route.fulfill({ status: 404 });
  });
}

test('C15: 管理セッションをタブ間で共有し、ログアウトと失効を全タブに反映する', { timeout: 30000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext();
  context.setDefaultTimeout(5000);
  const origin = 'http://127.0.0.1:4101', bot = randomUUID(), documentId = randomUUID();
  const url = origin + '/admin/?bot=' + bot + '&document=' + documentId;
  const documentTitle = '配送料のご案内';
  let token;
  await serveExport(context, origin);
  await context.route(origin + '/api/admin/session', route => {
    token = randomUUID();
    return route.fulfill({ json: { token, expiresAt: Date.now() + 3600000 } });
  });
  await context.route(origin + '/api/admin/logout', route => {
    assert.equal(route.request().headers().authorization, 'Bearer ' + token);
    token = undefined;
    return route.fulfill({ status: 204 });
  });
  await context.route(origin + '/api/admin/bots**', route => {
    if (!token || route.request().headers().authorization !== 'Bearer ' + token) {
      return route.fulfill({ status: 401, json: { error: 'unauthorized' } });
    }
    if (route.request().url().endsWith('/admin/bots')) {
      return route.fulfill({ json: { bots: [{ id: bot, name: '青波便' }] } });
    }
    const doc = { id: documentId, title: documentTitle, kind: 'file', version: 1, published: true };
    if (route.request().url().endsWith('/documents')) return route.fulfill({ json: [doc] });
    assert.ok(route.request().url().endsWith('/documents/' + documentId + '?view=summary'));
    return route.fulfill({ json: doc });
  });

  const original = await context.newPage(), copy = await context.newPage();
  const loginField = page => page.getByLabel('管理者用パスワード');
  const detail = page => page.getByRole('heading', { name: documentTitle, exact: true });
  async function signIn(page) {
    await loginField(page).fill('demo');
    await page.getByRole('button', { name: 'ログイン', exact: true }).click();
    await detail(page).waitFor();
  }
  await original.goto(url);
  await signIn(original);
  await copy.goto(original.url());
  await detail(copy).waitFor();
  await original.reload();
  await detail(original).waitFor();

  await copy.getByRole('button', { name: 'ログアウト' }).click();
  await Promise.all([loginField(original).waitFor(), loginField(copy).waitFor()]);
  await original.reload();
  await loginField(original).waitFor();
  await signIn(original);
  await detail(copy).waitFor();

  // A server restart revokes the session before the browser's saved deadline.
  token = undefined;
  await original.reload();
  await Promise.all([loginField(original).waitFor(), loginField(copy).waitFor()]);
  await copy.reload();
  await loginField(copy).waitFor();

  await context.clock.install();
  await signIn(copy);
  await detail(original).waitFor();
  await context.clock.fastForward(3600001);
  await Promise.all([loginField(original).waitFor(), loginField(copy).waitFor()]);
  assert.equal(original.url(), url);
  assert.equal(copy.url(), url);
});

test('管理ヘッダーの言語選択とログアウトは日英とも横幅に合わせて配置する', async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const origin = 'http://127.0.0.1:4101';
  await serveExport(page, origin);
  await page.route(origin + '/api/admin/session', route => route.fulfill({ json: { token: 'demo-token', expiresAt: Date.now() + 3600000 } }));
  await page.route(origin + '/api/admin/bots', route => route.fulfill({ json: { bots: [], canCreate: false } }));
  await page.goto(origin + '/admin/');
  await page.getByLabel('管理者用パスワード').fill('demo');
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  const header = page.locator('.admin-header');
  await header.getByRole('button').waitFor();
  for (const [language, label] of [['ja', '表示言語'], ['en', 'Language']]) {
    await header.getByRole('combobox').selectOption(language);
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 800 });
      const picker = header.getByRole('combobox', { name: label, exact: true });
      const [caption, field, logout] = await Promise.all([
        header.getByText(label, { exact: true }).boundingBox(), picker.boundingBox(), header.getByRole('button').boundingBox(),
      ]);
      assert.ok(caption.x >= 0 && logout.x + logout.width <= width);
      assert.ok(caption.x + caption.width <= field.x || caption.y + caption.height <= field.y);
      assert.ok(field.x + field.width <= logout.x || field.y + field.height <= logout.y);
      if (width === 1440) {
        const lineHeight = await header.locator('label').evaluate(el => parseFloat(getComputedStyle(el).lineHeight));
        assert.ok(caption.height <= lineHeight + 1);
        assert.ok(Math.abs(field.y - logout.y) <= 1 && Math.abs(field.height - logout.height) <= 1);
      }
    }
  }
});

test('E01: ログイン画面で選んだ言語を管理画面に引き継ぐ', { timeout: 30000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const origin = 'http://127.0.0.1:4101';
  await serveExport(page, origin);
  await page.route(origin + '/api/admin/session', route => route.fulfill({ json: { token: 'demo-token', expiresAt: Date.now() + 3600000 } }));
  await page.route(origin + '/api/admin/bots', route => route.fulfill({ json: { bots: [], canCreate: false } }));
  await page.route(origin + '/api/admin/logout', route => route.fulfill({ status: 204 }));
  await page.goto(origin + '/admin/');
  await page.evaluate(() => localStorage.setItem('cs.admin.language.demo-admin', 'ja'));

  const languagePicker = page.getByRole('combobox', { name: /^(表示言語|Language)$/ });
  const signIn = page.getByRole('button', { name: 'Sign in', exact: true });
  const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
  await languagePicker.selectOption('en');
  await signIn.waitFor();
  await page.reload();
  await page.getByLabel('Admin password', { exact: true }).fill('demo');
  await signIn.click();
  await signOut.waitFor();
  await page.getByText('You have no assigned bots. Contact the service operator.', { exact: true }).waitFor();
  assert.equal(await languagePicker.inputValue(), 'en');
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');

  await signOut.click();
  await signIn.waitFor();
  assert.equal(await languagePicker.inputValue(), 'en');
  await page.getByLabel('Admin password', { exact: true }).fill('demo');
  await signIn.click();
  await signOut.waitFor();
  assert.equal(await languagePicker.inputValue(), 'en');
  await signOut.click();
  await signIn.waitFor();

  await languagePicker.selectOption('ja');
  await page.getByLabel('管理者用パスワード').fill('demo');
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.getByRole('button', { name: 'ログアウト', exact: true }).waitFor();
  assert.equal(await languagePicker.inputValue(), 'ja');
});

test('ファイル取り込みと再アップロードの選択欄は管理画面の表示言語に従う', { timeout: 30000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'ja-JP' });
  page.setDefaultTimeout(5000);
  const origin = 'http://127.0.0.1:4101';
  const bot = randomUUID();
  const original = { name: '添付資料.txt', mimeType: 'text/plain', buffer: Buffer.from('test document') };
  const draft = {
    id: randomUUID(), documentId: randomUUID(), title: 'Upload fixture',
    filename: original.name, size: original.buffer.length, status: 'uploading', version: 1, error: null,
  };
  const botApi = origin + '/api/admin/bots/' + bot;
  await serveExport(page, origin);
  await page.route(origin + '/api/admin/session', route => route.fulfill({ json: { token: 'demo-token', expiresAt: Date.now() + 3600000 } }));
  await page.route(origin + '/api/admin/bots', route => route.fulfill({ json: { bots: [{ id: bot, name: 'Test bot' }] } }));
  await page.route(botApi + '/documents', route => route.fulfill({ json: [] }));
  await page.route(botApi + '/imports', route => route.fulfill({ json: [draft] }));
  await page.route(botApi + '/imports/' + draft.id + '?view=summary', route => route.fulfill({ json: draft }));
  await page.goto(origin + '/admin/?bot=' + bot + '&view=imports');
  await page.getByLabel('管理者用パスワード').fill('demo');
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();

  const picker = page.locator('.file-picker').first();
  const languageSelect = page.getByRole('combobox', { name: /^(表示言語|Language)$/ });
  await picker.getByText('ファイルを選択', { exact: true }).waitFor();
  await picker.getByText('ファイルが選択されていません', { exact: true }).waitFor();
  await languageSelect.selectOption('en');
  await picker.getByText('No file chosen', { exact: true }).waitFor();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    picker.getByText('Choose file', { exact: true }).click(),
  ]);
  await chooser.setFiles(original);
  await picker.getByText(original.name, { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Start import' }).isEnabled(), true);

  await page.getByRole('button', { name: 'Upload fixture · Version 1 · Waiting for upload' }).click();
  const retryPicker = page.locator('.import-review .file-picker');
  await retryPicker.getByText('Choose file', { exact: true }).waitFor();
  await retryPicker.getByText('No file chosen', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Upload again', exact: true }).isDisabled(), true);
  const retryInput = page.getByLabel('Choose the original file again', { exact: true });
  await retryInput.focus();
  const [retryChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    retryInput.press('Enter'),
  ]);
  await retryChooser.setFiles(original);
  await retryPicker.getByText(original.name, { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Upload again', exact: true }).isEnabled(), true);

  await languageSelect.selectOption('ja');
  await retryPicker.getByText('ファイルを選択', { exact: true }).waitFor();
  await retryPicker.getByText(original.name, { exact: true }).waitFor();
});

// Playwright serves the exported chat and embed.js on a different origin from
// the test portal. Only the portal sessions and chat API responses are fixtures.
test('C01: 回答待ちでログアウトしても次の利用者に前の本文と遅延回答が出ない', { timeout: 30000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const portal = 'http://host.localhost', widget = 'http://widget.localhost';
  const oldQuestion = 'あおいの質問', lateAnswer = 'あおいの遅延回答', newQuestion = 'ひかりの質問';
  const delayed = Promise.withResolvers(), release = Promise.withResolvers(), finished = Promise.withResolvers();
  t.after(() => release.resolve());
  const turns = new Map();
  let session, holdLateAnswer = false;
  await serveExport(page, widget);
  await page.route(portal + '/**', async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    const headers = await req.allHeaders();
    const signedIn = session && headers.cookie === 'session=' + session.id;
    const redirect = cookie => route.fulfill({ status: 303, headers: { location: '/', 'set-cookie': cookie + '; HttpOnly; SameSite=Strict; Path=/' } });
    if (path === '/login' && req.method() === 'POST') {
      const user = new URLSearchParams(req.postData()).get('user');
      assert.ok(['あおい', 'ひかり'].includes(user));
      session = { user, id: randomUUID(), csrf: randomUUID(), chat: randomUUID() };
      return redirect('session=' + session.id);
    }
    if (signedIn && path === '/logout' && req.method() === 'POST') {
      session = undefined;
      return redirect('session=; Max-Age=0');
    }
    if (path === '/') {
      const body = signedIn
        ? '<form action="/logout" method="post"><button>ログアウト</button></form><script src="' + widget
          + '/embed.js" data-bot="c01" data-csrf="' + session.csrf + '"></script>'
        : '<form action="/login" method="post"><button name="user" value="あおい">あおいでログイン</button><button name="user" value="ひかり">ひかりでログイン</button></form>';
      return route.fulfill({ contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html lang="ja"><meta charset="utf-8"><style>iframe { display: block !important; }</style>' + body });
    }
    if (!signedIn || headers['x-csrf-token'] !== session.csrf) return route.fulfill({ status: 401, json: {} });
    const base = '/support-api/chat/conversations', chat = base + '/' + session.chat;
    if (path === base && req.method() === 'POST') return route.fulfill({ status: 201, json: { conversationId: session.chat } });
    if (path === chat + '/activity') return route.fulfill({ json: { remainingMs: 60000 } });
    if (path === chat + '/messages') {
      const jobId = randomUUID(), question = req.postDataJSON().text;
      const turn = { jobId, question, sources: [], status: 'pending', answer: null };
      if (session.user === 'ひかり') Object.assign(turn, { status: 'answered', answer: 'ひかりへの回答' });
      turns.set(session.chat, turn);
      return route.fulfill({ status: 202, json: { jobId } });
    }
    if (path !== chat || req.method() !== 'GET') return route.fulfill({ status: 404, json: {} });
    const turn = turns.get(session.chat);
    if (turn && session.user === 'あおい' && holdLateAnswer) {
      delayed.resolve();
      await release.promise;
      await route.fulfill({ json: { turns: [{ ...turn, status: 'answered', answer: lateAnswer }], remainingMs: 60000 } });
      finished.resolve();
      return;
    }
    return route.fulfill({ json: { turns: turn ? [turn] : [], remainingMs: 60000 } });
  });

  async function openChat(user) {
    await page.getByRole('button', { name: user + 'でログイン' }).click();
    await page.getByRole('button', { name: 'サポートに質問' }).waitFor();
    assert.equal(await page.locator('iframe').boundingBox(), null);
    await page.getByRole('button', { name: 'サポートに質問' }).press('Enter');
    const frame = page.frameLocator('iframe');
    await frame.locator('h1:focus').waitFor();
    return frame;
  }
  async function ask(frame, question) {
    await frame.getByLabel('質問', { exact: true }).fill(question);
    await frame.getByRole('button', { name: '送信', exact: true }).click();
    await frame.getByRole('region', { name: '会話', exact: true }).getByText(question, { exact: true }).waitFor();
  }
  await page.goto(portal);
  const first = await openChat('あおい');
  await first.locator('h1').press('Escape');
  await page.locator('button[aria-expanded="false"]:focus').waitFor();
  assert.equal(await page.locator('iframe').boundingBox(), null);
  await page.keyboard.press('Space');
  await first.locator('h1:focus').waitFor();
  await ask(first, oldQuestion);
  // The browser can discard a snapshot when a newer read is in flight.
  // Hold a response only after the pending question has rendered.
  holdLateAnswer = true;
  await delayed.promise;
  await page.getByRole('button', { name: 'ログアウト' }).click();
  await page.getByRole('button', { name: 'ひかりでログイン' }).waitFor();
  assert.equal(await page.locator('iframe').count(), 0);
  const second = await openChat('ひかり');
  await second.getByLabel('質問', { exact: true }).waitFor();
  const log = second.getByRole('region', { name: '会話' });
  await log.evaluate(node => {
    node.dataset.previousUserSeen = String(node.textContent.includes('あおい'));
    new MutationObserver(records => {
      if (records.some(r => [...r.addedNodes, r.target].some(n => n.textContent?.includes('あおい'))))
        node.dataset.previousUserSeen = 'true';
    }).observe(node, { subtree: true, childList: true, characterData: true });
  });
  release.resolve();
  await finished.promise;
  await ask(second, newQuestion);
  await second.getByText('ひかりへの回答', { exact: true }).waitFor();
  assert.equal(await log.getAttribute('data-previous-user-seen'), 'false');
  assert.doesNotMatch(await second.locator('body').innerText(), /あおい/);
  await page.getByRole('button', { name: '閉じる' }).click();
  session = undefined;
  await page.getByRole('button', { name: 'サポートに質問' }).click();
  await page.getByRole('alert').filter({ hasText: 'もう一度ログイン' }).waitFor();
  assert.equal(await page.locator('iframe').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'サポートに質問' }).count(), 0);
  await page.getByRole('button', { name: 'ページを再読み込み' }).click();
  await page.getByRole('button', { name: 'ひかりでログイン' }).waitFor();
});

test('E05: 言語を確定してから表示し、取得失敗時はタグ・設置先・ブラウザーの順に選ぶ', { timeout: 30000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  page.setDefaultTimeout(6000);
  const portal = 'http://host.localhost', widget = 'http://widget.localhost';
  await serveExport(page, widget);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.firstChatText = '';
    new MutationObserver(() => {
      const label = document.querySelector('button[aria-expanded], .chat h1')?.innerText;
      if (label && !window.firstChatText) window.firstChatText = label;
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  let hostLanguage, fallback, reply;
  const delayed = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  await page.route(portal + '/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html lang="' + hostLanguage + '"><body><script src="' + widget +
        '/embed.js" data-bot="e01" data-csrf="fixture"' + (fallback ? ' data-language="' + fallback + '"' : '') + '></script>' });
    if (path !== '/support-api/chat/conversations') return route.fulfill({ status: 404 });
    if (reply === 'delayed') {
      delayed.resolve();
      await release.promise;
      return route.fulfill({ json: { displayLanguage: 'en' } });
    }
    if (reply === 'timeout') {
      await page.waitForFunction(() => document.querySelector('button[aria-expanded]') !== null);
      return route.abort().catch(() => {});
    }
    return reply ? route.fulfill({ json: { displayLanguage: reply } }) : route.fulfill({ status: 503 });
  });
  for (const scenario of [
    ['ja', 'ja', 'delayed', 'en'], ['en-GB', '', 'ja', 'ja'], ['en-GB', '', 'auto', 'en'],
    ['ja', '', 'auto', 'ja'], ['ja', 'en', '', 'en'], ['en', '', '', 'en'],
    ['ja', '', '', 'ja'], ['fr', '', '', 'en'], ['en', '', 'timeout', 'en'],
  ]) {
    [hostLanguage, fallback, reply] = scenario;
    const english = scenario[3] === 'en';
    await page.goto(portal, { waitUntil: 'domcontentloaded' });
    if (reply === 'delayed') {
      await delayed.promise;
      assert.equal(await page.locator('button, iframe').count(), 0);
      release.resolve();
    }
    const open = english ? 'Ask support' : 'サポートに質問';
    await page.getByRole('button', { name: open, exact: true }).click();
    assert.equal(await page.evaluate(() => window.firstChatText), open);
    const frame = page.frameLocator('iframe');
    const title = english ? 'Support chat' : 'サポートチャット';
    await frame.getByRole('heading', { name: title, exact: true }).waitFor();
    assert.equal(await frame.locator('html').getAttribute('lang'), scenario[3]);
    assert.equal(await frame.locator('body').evaluate(() => window.firstChatText), title);
    await frame.getByLabel(english ? 'Question' : '質問', { exact: true }).fill('Sample');
    await page.getByRole('button', { name: english ? 'Close' : '閉じる', exact: true }).click();
  }
  assert.deepEqual(errors, []);
});

test('E06: 失敗案内は受付時の言語、出典リンクのラベルはチャットの表示言語を使う', { timeout: 20000 }, async t => {
  const browser = await chromium.launch({ channel: 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'ja-JP' });
  page.setDefaultTimeout(6000);
  const portal = 'http://host.localhost', widget = 'http://widget.localhost';
  const base = '/support-api/chat/conversations', chat = base + '/' + randomUUID();
  const jobId = randomUUID(), question = 'Can I track a parcel?';
  const guide = 'Check the delivery guide.';
  const earlier = { jobId: randomUUID(), question: 'Where can I find delivery information?', status: 'answered',
    answer: guide, answerLanguage: 'en', sources: [{ title: '配送ガイド', url: 'https://help.example.test/delivery', offsets: [guide.length] }] };
  let submitted = false;
  await serveExport(page, widget);
  await page.route(portal + '/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html lang="ja"><script src="' + widget
        + '/embed.js" data-bot="e06" data-csrf="fixture"></script>' });
    if (path === base) return request.method() === 'POST'
      ? route.fulfill({ status: 201, json: { conversationId: chat.split('/').at(-1) } })
      : route.fulfill({ json: { displayLanguage: 'ja' } });
    if (path === chat + '/activity') return route.fulfill({ json: { remainingMs: 60000 } });
    if (path === chat + '/messages') {
      assert.equal(request.postDataJSON().text, question);
      submitted = true;
      return route.fulfill({ status: 202, json: { jobId } });
    }
    if (path === chat) return route.fulfill({ json: {
      remainingMs: 60000,
      turns: submitted ? [earlier, { jobId, question, status: 'failed', answer: null, answerLanguage: 'en', sources: [] }] : [earlier],
    } });
    return route.fulfill({ status: 404 });
  });
  await page.goto(portal);
  await page.getByRole('button', { name: 'サポートに質問', exact: true }).click();
  const frame = page.frameLocator('iframe');
  await frame.getByLabel('質問', { exact: true }).fill(question);
  await frame.getByRole('button', { name: '送信', exact: true }).click();
  const failure = frame.getByText('An answer could not be generated. Wait a moment and ask again.', { exact: true });
  await failure.waitFor();
  assert.equal(await frame.locator('html').getAttribute('lang'), 'ja');
  assert.equal(await failure.getAttribute('lang'), 'en');
  const link = frame.getByRole('link', { name: '出典 配送ガイド', exact: true });
  assert.equal(await link.getAttribute('lang'), 'ja');
  assert.equal(await link.locator('..').getAttribute('lang'), 'en');
});
