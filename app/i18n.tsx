'use client';
import { createContext, useCallback, useContext, useEffect, useId, useState, type ReactNode } from 'react';
import { isLanguage, type Language } from '../supabase/functions/_shared/language';
import { translate, type Message, type MessageValues } from './messages';

const LanguageContext = createContext<Language>('ja');

export function LanguageProvider({ language, title, children }: {
  language: Language; title?: string; children: ReactNode;
}) {
  useEffect(() => {
    document.documentElement.lang = language;
    if (title) document.title = title;
  }, [language, title]);
  return <LanguageContext.Provider value={language}>{children}</LanguageContext.Provider>;
}

export function useMessages() {
  const language = useContext(LanguageContext);
  return { language, t: (message: Message, values?: MessageValues) => translate(language, message, values) };
}

export function readStoredLanguage(key: string) {
  try {
    const saved = localStorage.getItem(key);
    return isLanguage(saved) ? saved : undefined;
  } catch {
    return undefined;
  }
}

export function storeLanguage(key: string, value: Language | undefined) {
  try {
    if (value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // The picker still works if the browser blocks local storage.
  }
}

export function useStoredLanguage(key: string) {
  const [language, setLanguage] = useState<Language>('ja');
  useEffect(() => {
    setLanguage(readStoredLanguage(key) ?? 'ja');
  }, [key]);
  const selectLanguage = useCallback((value: Language) => {
    setLanguage(value);
    storeLanguage(key, value);
  }, [key]);
  return [language, selectLanguage] as const;
}

export function LanguageSelect({ language, onChange }: { language: Language; onChange: (language: Language) => void }) {
  const id = useId();
  return (
    <div className="language-select">
      <label htmlFor={id}>{translate(language, '表示言語')}</label>
      <select id={id} value={language} onChange={e => { if (isLanguage(e.target.value)) onChange(e.target.value); }}>
        <option value="ja" lang="ja">日本語</option>
        <option value="en" lang="en">English</option>
      </select>
    </div>
  );
}
