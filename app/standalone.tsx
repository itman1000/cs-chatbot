'use client';
import { LanguageProvider, LanguageSelect, useStoredLanguage } from './i18n';
import { translate } from './messages';

export function Standalone({ notFound = false }: { notFound?: boolean }) {
  const [language, selectLanguage] = useStoredLanguage('cs.language');
  const t = (message: string) => translate(language, message);
  const title = t(notFound ? 'ページが見つかりません' : 'サポートチャット');
  return (
    <LanguageProvider language={language} title={notFound ? title + ' | ' + t('サポートチャット') : title}>
      <main className={notFound ? 'standalone not-found' : 'standalone'}>
        {notFound && <small>404</small>}
        <h1>{title}</h1>
        <LanguageSelect language={language} onChange={selectLanguage} />
        {notFound ? <>
          <p>{t('URLに誤りがないか確認してください。')}</p>
          <a className="button-link" href="/">{t('サポートチャットの利用案内へ')}</a>
        </> : <p>{t('ご利用中のサービスにログインし、「サポートに質問」を押してください。')}</p>}
      </main>
    </LanguageProvider>
  );
}
