// Load on authenticated pages. Call destroy() before logout or an account change.
(() => {
  const script = document.currentScript;
  const bot = script?.dataset.bot;
  const csrf = script?.dataset.csrf;
  if (!script || !bot || !csrf) return;
  window.CsChat?.destroy();
  const widget = new URL('chat/', script.src);
  widget.searchParams.set('parent', location.origin);
  widget.searchParams.set('bot', bot);
  const root = document.createElement('div');
  const launcher = document.createElement('button');
  const frame = document.createElement('iframe');
  const abort = new AbortController();
  const copy = {
    ja: {
      title: 'サポートチャット', open: 'サポートに質問', close: '閉じる', reload: 'ページを再読み込み',
      login: 'ログインを確認できませんでした。ページを再読み込みして、もう一度ログインしてください。',
      unavailable: 'このページでは現在、チャットを利用できません。ページを再読み込みしてください。それでも開けない場合は、サービスの運営者にお問い合わせください。',
    },
    en: {
      title: 'Support chat', open: 'Ask support', close: 'Close', reload: 'Reload page',
      login: 'Your session could not be verified. Reload the page and sign in again.',
      unavailable: 'Chat is unavailable on this page. Reload the page. If chat is still unavailable, contact the service operator.',
    },
  };
  const preferredLanguage = () => [document.documentElement.lang, ...(navigator.languages ?? [navigator.language])]
    .map(tag => tag?.split('-')[0].toLowerCase()).find(tag => tag === 'en' || tag === 'ja') ?? 'ja';
  const resolveLanguage = setting => setting === 'auto' ? preferredLanguage() : setting === 'en' ? 'en' : 'ja';
  const fallback = script.dataset.language;
  let language = fallback === 'ja' || fallback === 'en' ? fallback : preferredLanguage();
  let ready = false;
  let focusOnOpen = false;
  root.style.cssText =
    'position:fixed;bottom:16px;right:16px;z-index:2147483000;display:grid;justify-items:end;gap:8px';
  frame.referrerPolicy = 'no-referrer';
  frame.style.cssText =
    'width:min(390px,calc(100vw - 32px));height:min(540px,calc(100dvh - 90px));border:1px solid #c9d8d5;border-radius:14px;background:white;box-shadow:0 8px 36px #132f3026';
  launcher.style.cssText =
    'font:600 15px system-ui;padding:12px 20px;border:0;border-radius:24px;color:white;background:#125950;cursor:pointer';
  launcher.type = 'button';
  function setExpanded(expanded) {
    frame.hidden = !expanded;
    frame.style.setProperty('display', expanded ? 'block' : 'none', 'important');
    launcher.textContent = expanded ? copy[language].close : copy[language].open;
    launcher.setAttribute('aria-expanded', String(expanded));
  }
  frame.hidden = true;
  function sendLanguage() {
    if (ready) frame.contentWindow?.postMessage({ type: 'cs:language', language }, widget.origin);
  }
  function mount() {
    if (abort.signal.aborted) return;
    root.lang = language;
    frame.title = copy[language].title;
    widget.searchParams.set('language', language);
    setExpanded(false);
    root.append(frame, launcher);
    document.body.append(root);
    window.addEventListener('message', receive);
  }
  function reportVisibility() {
    if (!ready) return;
    frame.contentWindow?.postMessage({
      type: frame.hidden ? 'cs:hide' : 'cs:show',
      focusHeading: focusOnOpen && document.activeElement === frame,
    }, widget.origin);
    focusOnOpen = false;
  }
  function collapse() {
    setExpanded(false);
    focusOnOpen = false;
    reportVisibility();
    launcher.focus({ preventScroll: true });
  }
  launcher.onclick = (event) => {
    if (!frame.hidden) return collapse();
    if (!frame.getAttribute('src')) frame.src = widget.href;
    setExpanded(true);
    focusOnOpen = event.detail === 0;
    if (focusOnOpen) frame.focus({ preventScroll: true });
    reportVisibility();
  };
  const allowed = /^\/chat\/conversations(?:\/[0-9a-f-]{36}(?:\/(?:messages|close|handoffs|activity))?)?$/i;
  function request(path, method, body, signal = abort.signal) {
    return fetch('/support-api' + path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, 'x-chat-bot': bot },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
      signal,
    });
  }
  async function receive(event) {
    const msg = event.data;
    if (event.origin !== widget.origin || event.source !== frame.contentWindow) return;
    if (msg?.type === 'cs:ready') {
      ready = true;
      sendLanguage();
      return reportVisibility();
    }
    if (msg?.type === 'cs:collapse' && !frame.hidden) return collapse();
    if (msg?.type !== 'cs:request') return;
    if (typeof msg.path !== 'string' || !allowed.test(msg.path) || !['GET', 'POST'].includes(msg.method))
      return;
    let status = 503,
      data = {};
    try {
      const res = await request(msg.path, msg.method, msg.body);
      status = res.status;
      data = await res.json();
    } catch {
      /* show a retryable error in the frame */
    }
    if (abort.signal.aborted) return;
    if (status === 401 || status === 403) {
      showAccessNotice(status);
      return;
    }
    frame.contentWindow?.postMessage({ type: 'cs:response', id: msg.id, status, data }, widget.origin);
  }
  function disconnect() {
    abort.abort();
    window.removeEventListener('message', receive);
  }
  function showAccessNotice(status) {
    disconnect();
    const hadFocus = root.contains(document.activeElement);
    const notice = document.createElement('div');
    notice.style.cssText =
      'box-sizing:border-box;width:min(320px,calc(100vw - 32px));padding:16px;border:1px solid #829b92;border-radius:12px;background:white;color:#183835;font:15px/1.6 system-ui;box-shadow:0 4px 20px #132f3026';
    const message = document.createElement('p');
    message.setAttribute('role', 'alert');
    message.style.margin = '0 0 12px';
    message.textContent = status === 401 ? copy[language].login : copy[language].unavailable;
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px';
    const buttonStyle = 'min-height:40px;padding:6px 12px;border:1px solid #125950;border-radius:6px;font:600 14px system-ui;cursor:pointer;';
    const reload = document.createElement('button');
    reload.type = 'button';
    reload.textContent = copy[language].reload;
    reload.style.cssText = buttonStyle + 'background:#125950;color:white';
    reload.onclick = () => location.reload();
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.textContent = copy[language].close;
    dismiss.style.cssText = buttonStyle + 'background:white;color:#125950';
    dismiss.onclick = destroy;
    actions.append(reload, dismiss);
    notice.append(message, actions);
    root.replaceChildren(notice);
    if (hadFocus) reload.focus({ preventScroll: true });
  }
  function destroy() {
    disconnect();
    window.removeEventListener('pagehide', destroy);
    root.remove();
    delete window.CsChat;
  }
  window.addEventListener('pagehide', destroy);
  window.CsChat = { destroy };
  // Resolve the language before the first paint. A stalled relay must not
  // block chat or cancel the separate controller used for chat operations.
  async function start() {
    const lookup = new AbortController();
    const cancel = () => lookup.abort();
    abort.signal.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(cancel, 3000);
    try {
      const response = await request('/chat/conversations', 'GET', undefined, lookup.signal);
      if (response.ok) {
        const { displayLanguage } = await response.json();
        if (['ja', 'en', 'auto'].includes(displayLanguage)) language = resolveLanguage(displayLanguage);
      }
    } catch {
      // Keep the explicit fallback or the host/browser preference.
    } finally {
      clearTimeout(timeout);
      abort.signal.removeEventListener('abort', cancel);
      mount();
    }
  }
  void start();
})();
