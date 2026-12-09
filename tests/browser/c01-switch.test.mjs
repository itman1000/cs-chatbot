import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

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
  let session, shownPending = false;
  await page.route(widget + '/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    const file = pathname === '/chat/' ? '/chat/index.html' : pathname;
    if (file === '/embed.js' || file === '/chat/index.html' || file.startsWith('/_next/static/')) {
      await route.fulfill({ path: fileURLToPath(new URL('../../out' + file, import.meta.url)) });
    } else await route.fulfill({ status: 404 });
  });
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
        body: '<!doctype html><meta charset="utf-8"><style>iframe { display: block !important; }</style>' + body });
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
    if (turn && session.user === 'あおい' && shownPending) {
      delayed.resolve();
      await release.promise;
      await route.fulfill({ json: { turns: [{ ...turn, status: 'answered', answer: lateAnswer }], remainingMs: 60000 } });
      finished.resolve();
      return;
    }
    if (turn && session.user === 'あおい') shownPending = true;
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
    await frame.getByText(question, { exact: true }).waitFor();
  }
  await page.goto(portal);
  const first = await openChat('あおい');
  await first.locator('h1').press('Escape');
  await page.locator('button[aria-expanded="false"]:focus').waitFor();
  assert.equal(await page.locator('iframe').boundingBox(), null);
  await page.keyboard.press('Space');
  await first.locator('h1:focus').waitFor();
  await ask(first, oldQuestion);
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
