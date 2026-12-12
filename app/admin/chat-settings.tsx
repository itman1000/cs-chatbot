import { useMessages } from '../i18n';
import { useEffect, useState, type FormEvent } from 'react';
import type { AdminRequest } from './workspace';
import { AdminRequestFailure, settingsLoadError } from './request-error';
import { answerModels, defaultAnswerModel, storedAnswerModels, isAnswerModelSetting, isRetryModelSetting, type AnswerModelSetting } from '../../supabase/functions/_shared/answer-models';
import { isLanguage, isLanguageSetting, type Language, type LanguageSetting } from '../../supabase/functions/_shared/language';

interface Languages {
  displayLanguage: LanguageSetting;
  answerLanguage: LanguageSetting;
  mailLanguage: Language;
}
const defaultLanguages: Languages = { displayLanguage: 'ja', answerLanguage: 'ja', mailLanguage: 'ja' };

interface Settings extends Partial<Languages> {
  answerModel: 'default' | keyof typeof storedAnswerModels;
  retryModel: 'none' | keyof typeof storedAnswerModels;
  answerTimeoutSeconds: number;
  demoModels?: { live: boolean; unavailable: AnswerModelSetting[] };
  version: number;
  idleMinutes: number;
  retentionMinutes: number;
}

export function ChatSettings({ bot, request }: { bot: string; request: AdminRequest }) {
  const { t } = useMessages();
  const path = '/admin/bots/' + bot + '/chat-settings';
  const [settings, setSettings] = useState<Settings | null>(null);
  const [model, setModel] = useState<Settings['answerModel']>('default');
  const [retryModel, setRetryModel] = useState<Settings['retryModel']>('none');
  const [timeout, setTimeoutSeconds] = useState('');
  const [idle, setIdle] = useState('');
  const [retention, setRetention] = useState('');
  const [languages, setLanguages] = useState(defaultLanguages);
  const [status, setStatus] = useState<'ready' | 'saving' | 'stale'>('ready');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  function display(current: Settings) {
    setSettings(current);
    setModel(current.answerModel);
    setRetryModel(current.retryModel);
    setTimeoutSeconds(String(current.answerTimeoutSeconds));
    setIdle(String(current.idleMinutes));
    setRetention(String(current.retentionMinutes));
    setLanguages({
      displayLanguage: current.displayLanguage ?? defaultLanguages.displayLanguage,
      answerLanguage: current.answerLanguage ?? defaultLanguages.answerLanguage,
      mailLanguage: current.mailLanguage ?? defaultLanguages.mailLanguage,
    });
  }
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setNotice('');
    setSettings(null);
    request<Settings>(path, undefined, controller.signal).then(current => {
      if (controller.signal.aborted) return;
      display(current);
    }).catch(e => {
      if (!controller.signal.aborted) setError(settingsLoadError(e, '会話設定'));
    });
    return () => controller.abort();
  }, [path, request]);

  const changedIdle = settings !== null && Number(idle) !== settings.idleMinutes;
  const changedRetention = settings !== null && Number(retention) !== settings.retentionMinutes;
  const changedModel = settings !== null && model !== settings.answerModel;
  const changedRetryModel = settings !== null && retryModel !== settings.retryModel;
  const changedTimeout = settings !== null && Number(timeout) !== settings.answerTimeoutSeconds;
  const changedLanguages = settings !== null && (
    languages.displayLanguage !== (settings.displayLanguage ?? defaultLanguages.displayLanguage) ||
    languages.answerLanguage !== (settings.answerLanguage ?? defaultLanguages.answerLanguage) ||
    languages.mailLanguage !== (settings.mailLanguage ?? defaultLanguages.mailLanguage)
  );
  const hasChanges = changedTimeout || changedModel || changedRetryModel || changedIdle || changedRetention || changedLanguages;
  function changeLanguage(change: Partial<Languages>) {
    setLanguages(current => ({ ...current, ...change }));
    setNotice('');
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!settings || status !== 'ready' || !hasChanges) return;
    setStatus('saving');
    setError('');
    setNotice('');
    try {
      const updated = await request<Settings>(path, {
        expectedVersion: settings.version,
        ...(changedTimeout ? { answerTimeoutSeconds: Number(timeout) } : {}),
        ...(changedModel ? { answerModel: model } : {}),
        ...(changedRetryModel ? { retryModel } : {}),
        ...(changedIdle ? { idleMinutes: Number(idle) } : {}),
        ...(changedRetention ? { retentionMinutes: Number(retention) } : {}),
        ...(changedLanguages ? languages : {}),
      });
      display(updated);
      setStatus('ready');
      setNotice('会話設定を保存しました。');
    } catch (e) {
      setStatus(e instanceof AdminRequestFailure && e.status === 409 ? 'stale' : 'ready');
      setError(e instanceof Error ? e.message : '会話設定を保存できませんでした。');
    }
  }
  const modelOptions = Object.entries(answerModels).map(([id, entry]) => {
    const unavailable = settings?.demoModels?.unavailable.some(choice => choice === id);
    return <option value={id} key={id} disabled={unavailable}>
      {entry.label}{unavailable ? t('（APIキー未設定）') : ''}
    </option>;
  });
  const retiredModel = isAnswerModelSetting(model) ? undefined : storedAnswerModels[model];
  const retiredRetryModel = isRetryModelSetting(retryModel) ? undefined : storedAnswerModels[retryModel];
  const languageOptions = <><option value="ja">{t('日本語')}</option><option value="en">{t('英語')}</option></>;
  return (
    <section className="card chat-settings">
      <h2>{t('会話設定')}</h2>
      <form onSubmit={save}>
        {!settings && !error && <p>{t('設定を読み込み中です。')}</p>}
        {settings && <>
          <label>{t('チャットの表示言語')}
            <select value={languages.displayLanguage} disabled={status !== 'ready'}
              aria-describedby={languages.displayLanguage === 'auto' ? 'display-language-help' : undefined} onChange={e => {
              if (isLanguageSetting(e.target.value)) changeLanguage({ displayLanguage: e.target.value });
            }}>
              {languageOptions}
              <option value="auto">{t('自動')}</option>
            </select>
          </label>
          {languages.displayLanguage === 'auto' && <p id="display-language-help">{t('設置先ページの言語を使います。判別できない場合はブラウザーの言語を使います。')}</p>}
          <label>{t('AIの回答言語')}
            <select value={languages.answerLanguage} disabled={status !== 'ready'} onChange={e => {
              if (isLanguageSetting(e.target.value)) changeLanguage({ answerLanguage: e.target.value });
            }}>
              {languageOptions}
              <option value="auto">{t('質問の言語に合わせる')}</option>
            </select>
          </label>
          <label>{t('通知メールの言語')}
            <select value={languages.mailLanguage} disabled={status !== 'ready'} onChange={e => {
              if (isLanguage(e.target.value)) changeLanguage({ mailLanguage: e.target.value });
            }}>{languageOptions}</select>
          </label>
          <p>{t('表示言語は次に設置先のページを開いたときに、回答言語は次に受け付けた質問に適用します。メールの言語は次の相談受付から適用します。')}</p>
          <label>
            {t('回答モデル')}{retiredModel && t('（現在は{model}）', { model: retiredModel.label })}
            <select value={retiredModel ? '' : model} disabled={status !== 'ready'} onChange={e => {
              if (isAnswerModelSetting(e.target.value)) setModel(e.target.value);
              setNotice('');
            }}>
              {retiredModel && <option value="" disabled>{t('変更先のモデルを選択')}</option>}
              <option value="default" disabled={settings.demoModels?.unavailable.includes('default')}>
                {settings.demoModels?.unavailable.includes('default') ? t('サーバーの既定値（要設定）') : t('サーバーの既定値')}
              </option>
              {modelOptions}
            </select>
          </label>
          {model === 'default' && <p>{t('サーバーの初期モデルは {model} です。', { model: answerModels[defaultAnswerModel].label })}</p>}
          <p>{t('保存した設定は、その後に受け付けた質問と回答テストに適用されます。Sol・Astra・TerraはOpenAI、OpusはAnthropic、GeminiはGoogleのAPIキーを使います。')}</p>
          {settings.demoModels?.live === false && <p>{t('このデモでは模擬回答が表示されます。選んだモデルで回答を試すには、pnpm run demo:live でデモを起動してください。')}</p>}
          <label>
            {t('検証失敗時の再試行モデル')}{retiredRetryModel && t('（現在は{model}）', { model: retiredRetryModel.label })}
            <select value={retiredRetryModel ? '' : retryModel} disabled={status !== 'ready'} onChange={e => {
              if (isRetryModelSetting(e.target.value)) setRetryModel(e.target.value);
              setNotice('');
            }}>
              {retiredRetryModel && <option value="" disabled>{t('変更先のモデルを選択')}</option>}
              <option value="none">{t('再試行しない')}</option>
              {modelOptions}
            </select>
          </label>
          <p>{t('回答モデルと別のモデルを選ぶと、必要に応じて、そのモデルで質問ごとに1回まで再試行します。対象は、出力の上限で回答が途切れた場合、Excelの引用箇所や調査計画を検証できなかった場合、調査後も根拠が見つからない項目が残った場合です。')}</p>
          <p className="form-warning"><strong>{t('再試行時の注意')}</strong>{' '}{t('再試行に使うモデルの事業者にも、質問・会話履歴・公開資料を送ります。追加のAPI利用料がかかります。')}</p>
          <label>
            {t('1つの質問にかける時間の上限（秒）')}
            <input type="number" required min="10" max="300" step="1" value={timeout} disabled={status !== 'ready'}
              onChange={e => { setTimeoutSeconds(e.target.value); setNotice(''); }} />
          </label>
          <p>{t('10〜300秒で指定できます。質問の受付から数え、待ち時間やExcelの分析、Web検索も含みます。上限に達すると、その質問への回答処理を終了します。')}</p>
          <p>{t('次の2つの設定は、保存後に始まる会話に適用されます。')}</p>
          <label>
            {t('無操作で会話が終了するまで（分）')}
            <input type="number" required min={changedIdle ? 1 : undefined} step={changedIdle ? 1 : 'any'}
              max={changedIdle ? 2147483647 : undefined} value={idle} disabled={status !== 'ready'}
              onChange={e => { setIdle(e.target.value); setNotice(''); }} />
          </label>
          <label>
            {t('通常の会話を終了してから削除するまで（分）')}
            <input type="number" required min="0" step="1" max="2147483647" value={retention} disabled={status !== 'ready'}
              onChange={e => { setRetention(e.target.value); setNotice(''); }} />
          </label>
          <p>{t('引き継ぎのない会話は、終了すると閲覧できなくなります。指定した時間が過ぎた後の定期処理で、質問・回答・出典を削除します。0分を指定すると、終了後最初の定期処理で削除します。')}</p>
        </>}
        <button className="settings-submit" type="submit" disabled={status !== 'ready' || !hasChanges}>
          {status === 'saving' ? t('保存中…') : t('会話設定を保存')}
        </button>
        {error && <p role="alert">{t(error)}</p>}
        {notice && <p role="status">{t(notice)}</p>}
      </form>
    </section>
  );
}
