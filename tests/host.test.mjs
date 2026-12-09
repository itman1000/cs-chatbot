import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHost } from '../examples/host.mjs';

test('中継はセッションとCSRFを検証し、所有者と認証情報をサーバー側で付与する', async (t) => {
  const config = {
    hostOrigin: '',
    widgetOrigin: 'https://widget.example',
    botId: 'test-bot',
    apiBase: 'https://api.example/api',
    installationKey: 'server-only-secret',
    subjectSecret: 'server-only-subject',
    password: 'local-test',
  };
  const forwarded = [];
  // Use a real HTTP connection to exercise cookie handling and the bridge allowlist.
  const host = createHost({
    ...config,
    hostOrigin: 'http://host.example',
    requestApi: async (req) => {
      forwarded.push(req);
      return Response.json({ conversationId: 'local-test' });
    },
  });
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  t.after(() => new Promise((resolve) => host.close(resolve)));
  const port = host.address().port;
  const origin = 'http://host.example';
  // Node fetch reserves Host. Send the fixed host header with node:http.
  const { request } = await import('node:http');
  function send(path, method, headers = {}, body = '') {
    return new Promise((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path, method, headers: { host: 'host.example', origin, ...headers } },
        (res) => {
          let text = '';
          res.on('data', (chunk) => {
            text += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }
  const path = '/support-api/chat/conversations';
  const history = path + '/12345678-1234-1234-1234-123456789012';
  assert.equal((await send(path, 'POST')).status, 401);
  assert.equal((await send(history, 'GET')).status, 401);
  const failedLogin = await send('/login', 'POST', {}, 'password=mistyped-demo-password');
  assert.equal(failedLogin.status, 401);
  assert.match(failedLogin.headers['content-type'], /^text\/html/);
  assert.match(failedLogin.text, /<form method="post" action="\/login">/);
  assert.match(failedLogin.text, /role="alert"[^>]*>デモ用パスワードが一致しません/);
  assert.doesNotMatch(failedLogin.text, /mistyped-demo-password/);
  assert.equal(failedLogin.headers['set-cookie'], undefined);
  const login = await send('/login', 'POST', {}, 'password=local-test');
  assert.equal(login.status, 303);
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  const page = await send('/', 'GET', { cookie });
  assert.ok(!page.text.includes(config.installationKey));
  const csrf = page.text.match(/data-csrf="([^"]+)"/)[1];
  const headers = { cookie, 'x-chat-bot': config.botId, 'x-csrf-token': csrf };
  assert.equal((await send(path, 'POST', { ...headers, 'x-csrf-token': '' })).status, 403);
  assert.equal((await send(path, 'POST', { ...headers, origin: 'https://other.example' })).status, 403);
  assert.equal((await send('/support-api/admin/bots', 'POST', headers)).status, 404);
  assert.equal(
    (await send(path, 'POST', { ...headers, 'x-chat-subject': 'browser-provided' }, '{}')).status,
    200,
  );
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].headers.get('authorization'), 'Bearer ' + config.installationKey);
  assert.match(forwarded[0].headers.get('x-chat-subject'), /^[a-f0-9]{64}$/);
  assert.equal(forwarded[0].headers.get('x-chat-origin'), origin);
  const activity = path + '/12345678-1234-1234-1234-123456789012/activity';
  assert.equal((await send(activity, 'POST', headers)).status, 200);
  assert.equal(forwarded[1].url, config.apiBase + activity.slice('/support-api'.length));
  assert.equal(await forwarded[1].text(), '');
  assert.equal((await send('/logout', 'POST', { cookie }, 'csrf=' + csrf)).status, 303);
  assert.equal((await send(path, 'POST', headers)).status, 401);
  assert.equal((await send(history, 'GET', headers)).status, 401);
});
