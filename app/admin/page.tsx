'use client';
import { LanguageProvider, LanguageSelect, readStoredLanguage, storeLanguage, useStoredLanguage } from '../i18n';
import { translate } from '../messages';
import type { Language } from '../../supabase/functions/_shared/language';

import { useEffect, useRef, useState, useCallback, type FormEvent } from 'react';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { BotWorkspace, type AdminRequest } from './workspace';
import { adminRequestError, AdminRequestFailure } from './request-error';
import { adminLoginPath } from './navigation';
import { demoSessionKey, readDemoSession, removeDemoSession, saveDemoSession } from './demo-session';
import './admin.css';

const project = process.env.NEXT_PUBLIC_SUPABASE_URL;
const publishableKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
const apiBase = project ? project.replace(/\/$/, '') + '/functions/v1/api' : '/api';
const adminLanguageKey = 'cs.admin.language';
const pendingLanguageKey = 'cs.admin.language.pending';
type AdminSession = { token: string; user: string; expiresAt?: number };
const expiredMessage = 'ログインの有効期限が切れました。もう一度ログインしてください。';

export default function AdminPage() {
  const [mode, setMode] = useState<'loading' | 'demo' | 'supabase' | 'unconfigured'>('loading');
  const [session, setSession] = useState<AdminSession | null>(null);
  const [language, selectCurrentLanguage] = useStoredLanguage(adminLanguageKey);
  const title = translate(language, 'サポートチャットの管理');
  const t = (message: string) => translate(language, message);
  const [credential, setCredential] = useState('');
  const [message, setMessage] = useState<{ role: 'alert' | 'status'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const client = useRef<SupabaseClient | null>(null);
  const currentSession = useRef<AdminSession | null>(null);
  const selectedLoginLanguage = useRef<Language | undefined>(undefined);

  const updateSession = useCallback((next: AdminSession | null) => {
    if (next && next.user !== currentSession.current?.user) {
      const accountLanguageKey = adminLanguageKey + '.' + next.user;
      // An email sign-in link can open a new page in the same browser.
      const loginLanguage = selectedLoginLanguage.current ?? readStoredLanguage(pendingLanguageKey);
      const preferredLanguage = loginLanguage ?? readStoredLanguage(accountLanguageKey);
      if (preferredLanguage) selectCurrentLanguage(preferredLanguage);
      if (loginLanguage) {
        storeLanguage(accountLanguageKey, loginLanguage);
        storeLanguage(pendingLanguageKey, undefined);
        selectedLoginLanguage.current = undefined;
      }
    }
    currentSession.current = next;
    setSession(next);
  }, [selectCurrentLanguage]);

  function selectLanguage(value: Language) {
    selectCurrentLanguage(value);
    if (session) {
      storeLanguage(adminLanguageKey + '.' + session.user, value);
    } else {
      selectedLoginLanguage.current = value;
      storeLanguage(pendingLanguageKey, value);
    }
  }

  useEffect(() => {
    if (!project || !publishableKey) {
      if (project || publishableKey || !['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)) {
        setMode('unconfigured');
        return;
      }
      function restoreDemoSession() {
        const saved = readDemoSession();
        if (saved?.expiresAt !== undefined && saved.expiresAt <= Date.now()) {
          removeDemoSession(saved.token);
          updateSession(null);
          setMessage({ role: 'alert', text: expiredMessage });
        } else {
          updateSession(saved && { ...saved, user: 'demo-admin' });
          setMessage(null);
        }
      }
      function storageChanged(event: StorageEvent) {
        if (event.key === demoSessionKey || event.key === null) restoreDemoSession();
      }
      window.addEventListener('storage', storageChanged);
      restoreDemoSession();
      setMode('demo');
      return () => window.removeEventListener('storage', storageChanged);
    }
    const supabase = createClient(project, publishableKey, {
      auth: { persistSession: true, flowType: 'implicit' },
    });
    client.current = supabase;
    const { data } = supabase.auth.onAuthStateChange((_event, next) => {
      updateSession(next ? { token: next.access_token, user: next.user.id } : null);
      setMode('supabase');
      if (next) {
        setCredential('');
        setMessage(null);
      }
    });
    return () => {
      data.subscription.unsubscribe();
      void supabase.auth.dispose();
      client.current = null;
    };
  }, [updateSession]);

  useEffect(() => {
    if (!session?.expiresAt) return;
    const timer = window.setTimeout(() => {
      if (currentSession.current?.token !== session.token) return;
      removeDemoSession(session.token);
      updateSession(null);
      setMessage({ role: 'alert', text: expiredMessage });
    }, session.expiresAt - Date.now());
    return () => window.clearTimeout(timer);
  }, [session, updateSession]);

  const request: AdminRequest = useCallback(async (path, body, signal) => {
    const active = currentSession.current;
    const headers: Record<string, string> = {};
    if (publishableKey) headers.apikey = publishableKey;
    if (body !== undefined) headers['content-type'] = 'application/json';
    function requestFailed(error: unknown): never {
      if (signal?.aborted) throw error;
      throw new AdminRequestFailure(503, adminRequestError(503, '', path, !project));
    }
    const send = (token: string) => fetch(apiBase + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...headers, authorization: 'Bearer ' + token },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
      signal,
    }).catch(requestFailed);
    let res = await send(active?.token ?? '');
    const auth = client.current?.auth;
    if (res.status === 401 && active && !signal?.aborted) {
      if (auth) {
        // A sleeping tab can send an old access token while its session is still valid.
        const { data, error } = await auth.getSession();
        if (error && currentSession.current) requestFailed(error);
        const latest = data.session;
        if (!latest && !error && currentSession.current?.token === active.token) {
          updateSession(null);
        } else if (latest?.user.id === active.user && currentSession.current?.user === active.user) {
          if (latest.access_token !== active.token) res = await send(latest.access_token);
          if (res.status === 401 && currentSession.current?.token === latest.access_token) {
            await auth.signOut({ scope: 'local' });
          }
        }
      } else if (active.token === currentSession.current?.token) {
        removeDemoSession(active.token);
        updateSession(null);
      }
      if (!currentSession.current) setMessage({ role: 'alert', text: expiredMessage });
    }
    if (!res.ok) {
      const { error } = await res.json().catch(() => ({}));
      throw new AdminRequestFailure(res.status, adminRequestError(res.status, error, path, !project));
    }
    return res.json().catch(requestFailed);
  }, [updateSession]);

  async function login(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      if (mode === 'demo') {
        const res = await fetch('/api/admin/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: credential }),
        });
        if (!res.ok) {
          setMessage({ role: 'alert', text: '管理者用パスワードを確認してください。' });
          return;
        }
        const { token, expiresAt } = await res.json();
        saveDemoSession({ token, expiresAt });
        updateSession({ token, expiresAt, user: 'demo-admin' });
        setCredential('');
      } else if (client.current) {
        const { error } = await client.current.auth.signInWithOtp({
          email: credential.trim(),
          options: { shouldCreateUser: false, emailRedirectTo: location.origin + adminLoginPath(location.search) },
        });
        if (error) {
          setMessage({ role: 'alert', text: 'ログインリンクを送信できませんでした。招待を受けたメールアドレスと、認証設定を確認してください。' });
          return;
        }
        setMessage({ role: 'status', text: 'メールを確認し、記載されたリンクから管理画面を開いてください。' });
      }
    } catch {
      setMessage({ role: 'alert', text: 'ログインできませんでした。通信環境を確認し、もう一度お試しください。' });
    } finally {
      setBusy(false);
    }
  }
  async function logout() {
    setBusy(true);
    try {
      if (mode === 'demo') {
        const token = currentSession.current?.token;
        if (!token) return;
        const res = await fetch('/api/admin/logout', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + token },
        });
        if (!res.ok) throw new Error();
        removeDemoSession(token);
        if (currentSession.current?.token === token) updateSession(null);
      } else {
        const result = await client.current?.auth.signOut({ scope: 'local' });
        if (result?.error) throw new Error();
      }
      setMessage(null);
    } catch {
      setMessage({ role: 'alert', text: 'ログアウトできませんでした。もう一度お試しください。' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <LanguageProvider language={language} title={title}>
      <main className="admin">
        <header className="admin-header">
          <h1>{title}</h1>
          <div className="admin-header-actions">
            <LanguageSelect language={language} onChange={selectLanguage} />
            {session && (
              <button className="secondary" disabled={busy} onClick={logout}>
                {t('ログアウト')}
              </button>
            )}
          </div>
        </header>
        {session && message && (
          <p className="admin-message" role={message.role}>
            {t(message.text)}
          </p>
        )}
        {session ? (
          <BotWorkspace key={session.user} request={request} />
        ) : (
          <section className="login card">
            <h2>{t('管理者ログイン')}</h2>
            {mode === 'loading' ? (
              <p>{t('ログイン状態を確認しています。')}</p>
            ) : mode === 'unconfigured' ? (
              <p>{t('管理画面の接続先が設定されていません。')}</p>
            ) : (
              <form onSubmit={login}>
                <label>
                  {mode === 'demo' ? t('管理者用パスワード') : t('招待済みのメールアドレス')}
                  <input
                    type={mode === 'demo' ? 'password' : 'email'}
                    autoComplete={mode === 'demo' ? 'current-password' : 'email'}
                    required
                    aria-describedby={message ? 'login-feedback' : undefined}
                    value={credential}
                    onChange={(e) => { setCredential(e.target.value); setMessage(null); }}
                  />
                </label>
                {message && <p id="login-feedback" role={message.role}>{t(message.text)}</p>}
                <button disabled={busy}>{mode === 'demo' ? t('ログイン') : t('ログインリンクを送信')}</button>
              </form>
            )}
          </section>
        )}
      </main>
    </LanguageProvider>
  );
}
