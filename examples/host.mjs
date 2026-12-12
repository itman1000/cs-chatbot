// Local example for a host application that already knows the signed-in user.
import { createServer } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

function equal(a, b) {
  const aa = Buffer.from(a),
    bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
const escapeHtml = (s) =>
  s.replace(
    /[&"'<>]/g,
    (c) => ({ '&': '&amp;', '"': '&quot;', "'": '&#39;', '<': '&lt;', '>': '&gt;' })[c],
  );
const nonce = () => randomBytes(32).toString('hex');

const hostCopy = {
  ja: { title: '設置先デモ', loginTitle: '利用者ログイン', password: 'パスワード', login: 'ログイン',
    page: '利用者ページ', logout: 'ログアウト',
    invalid: 'デモ用パスワードが一致しません。ターミナルに表示されたパスワードを確認してください。' },
  en: { title: 'Host demo', loginTitle: 'User sign-in', password: 'Password', login: 'Sign in',
    page: 'User page', logout: 'Sign out', invalid: 'The password did not match. Check the demo password printed in the terminal.' },
};

function loginForm(copy, invalid = false) {
  const feedback = invalid
    ? `<p id="login-error" role="alert" style="color:#85262c">${copy.invalid}</p>`
    : '';
  const inputAttributes = invalid ? ' aria-invalid="true" aria-describedby="login-error" autofocus' : '';
  return `<h1>${copy.loginTitle}</h1>
    <form method="post" action="/login">
      ${feedback}
      <label>${copy.password} <input type="password" name="password" autocomplete="current-password" required${inputAttributes}></label>
      <button>${copy.login}</button>
    </form>`;
}

async function read(req) {
  let size = 0;
  const parts = [];
  for await (const block of req) {
    size += block.length;
    if (size > 32768) throw new Error('body_too_large');
    parts.push(block);
  }
  return Buffer.concat(parts).toString('utf8');
}
export function createHost({
  hostOrigin,
  widgetOrigin,
  botId,
  apiBase,
  installationKey,
  subjectSecret,
  password,
  language = 'ja',
  requestApi = fetch,
}) {
  const copy = hostCopy[language === 'en' ? 'en' : 'ja'];
  const sessions = new Map();
  function expire() {
    for (const [id, s] of sessions) if (s.until <= Date.now()) sessions.delete(id);
  }
  return createServer(async (req, res) => {
    const path = req.url;
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    function json(status, data) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    }
    function sendPage(status, body) {
      res.writeHead(status, { 'content-type': 'text/html;charset=utf-8' });
      res.end(
        `<!doctype html><html lang="${language === 'en' ? 'en' : 'ja'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${copy.title}</title><body>` +
          body +
          '</body></html>',
      );
    }
    function redirect(cookie) {
      res.writeHead(303, { location: '/', 'set-cookie': cookie });
      res.end();
    }
    try {
      if (req.headers.host !== new URL(hostOrigin).host) return json(400, { error: 'invalid_host' });
      if (req.method === 'POST' && req.headers.origin !== hostOrigin)
        return json(403, { error: 'invalid_origin' });
      expire();
      const cookie = req.headers.cookie?.match(/(?:^|;\s*)cs_demo=([0-9a-f]{64})(?:;|$)/)?.[1];
      const session = sessions.get(cookie);
      if (req.method === 'POST' && path === '/login') {
        const form = new URLSearchParams(await read(req));
        if (!equal(form.get('password') ?? '', password)) return sendPage(401, loginForm(copy, true));
        if (cookie) sessions.delete(cookie);
        const id = nonce();
        sessions.set(id, { userId: 'example-member-01', csrf: nonce(), until: Date.now() + 3600000 });
        return redirect('cs_demo=' + id + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600');
      }
      if (req.method === 'POST' && path === '/logout' && session) {
        if (new URLSearchParams(await read(req)).get('csrf') !== session.csrf)
          return json(403, { error: 'invalid_csrf' });
        sessions.delete(cookie);
        return redirect('cs_demo=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      }
      if (req.method === 'GET' && path === '/') {
        const html = session
          ? `<h1>${copy.page}</h1><form method="post" action="/logout"><input type="hidden" name="csrf" value="` +
            session.csrf +
            `"><button>${copy.logout}</button></form><script src="` +
            escapeHtml(widgetOrigin) +
            '/embed.js" data-bot="' +
            escapeHtml(botId) +
            '" data-csrf="' +
            session.csrf +
            '" data-language="' + (language === 'en' ? 'en' : 'ja') + '"></script>'
          : loginForm(copy);
        return sendPage(200, html);
      }
      const match =
        /^\/support-api(\/chat\/conversations(?:\/[0-9a-f-]{36}(?:\/(?:messages|close|handoffs|activity))?)?)$/i.exec(
          path,
        );
      if (!match) return json(404, { error: 'not_found' });
      if (!session) return json(401, { error: 'login_required' });
      if (req.headers['x-chat-bot'] !== botId) return json(403, { error: 'invalid_bot' });
      if (!['GET', 'POST'].includes(req.method)) return json(405, { error: 'invalid_method' });
      if (req.headers['x-csrf-token'] !== session.csrf) return json(403, { error: 'invalid_csrf' });
      const subject = createHmac('sha256', subjectSecret)
        .update(botId + '\0' + session.userId)
        .digest('hex');
      const upstream = await requestApi(
        new Request(apiBase + match[1], {
          method: req.method,
          headers: {
            authorization: 'Bearer ' + installationKey,
            'x-chat-subject': subject,
            'x-chat-origin': hostOrigin,
            'content-type': 'application/json',
          },
          body: req.method === 'POST' ? await read(req) : undefined,
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
        }),
      );
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(await upstream.text());
    } catch (error) {
      json(error.message === 'body_too_large' ? 413 : 503, { error: 'request_failed' });
    }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const needed = (name) => {
    if (!process.env[name]) throw new Error('Missing ' + name);
    return process.env[name];
  };
  const port = Number(process.env.HOST_PORT ?? 4100);
  createHost({
    hostOrigin: 'http://127.0.0.1:' + port,
    widgetOrigin: new URL(needed('WIDGET_ORIGIN')).origin,
    botId: needed('BOT_ID'),
    apiBase: needed('CHAT_API_BASE'),
    installationKey: needed('INSTALLATION_KEY'),
    subjectSecret: needed('SUBJECT_SECRET'),
    password: needed('DEMO_PASSWORD'),
    language: process.env.DEMO_LANGUAGE,
  }).listen(port, '127.0.0.1');
}
