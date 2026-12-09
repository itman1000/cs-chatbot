import { useEffect, useState, type FormEvent } from 'react';
import type { AdminRequest } from './workspace';
import { AdminRequestFailure, settingsLoadError } from './request-error';
import { answerModels, defaultAnswerModel, storedAnswerModels, isAnswerModelSetting, isRetryModelSetting, type AnswerModelSetting } from '../../supabase/functions/_shared/answer-models';

interface Settings {
  answerModel: 'default' | keyof typeof storedAnswerModels;
  retryModel: 'none' | keyof typeof storedAnswerModels;
  answerTimeoutSeconds: number;
  demoModels?: { live: boolean; unavailable: AnswerModelSetting[] };
  version: number;
  idleMinutes: number;
  retentionMinutes: number;
}

export function ChatSettings({ bot, request }: { bot: string; request: AdminRequest }) {
  const path = '/admin/bots/' + bot + '/chat-settings';
  const [settings, setSettings] = useState<Settings | null>(null);
  const [model, setModel] = useState<Settings['answerModel']>('default');
  const [retryModel, setRetryModel] = useState<Settings['retryModel']>('none');
  const [timeout, setTimeoutSeconds] = useState('');
  const [idle, setIdle] = useState('');
  const [retention, setRetention] = useState('');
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
  const hasChanges = changedTimeout || changedModel || changedRetryModel || changedIdle || changedRetention;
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
      {entry.label}{unavailable ? '（APIキー未設定）' : ''}
    </option>;
  });
  const retiredModel = isAnswerModelSetting(model) ? undefined : storedAnswerModels[model];
  const retiredRetryModel = isRetryModelSetting(retryModel) ? undefined : storedAnswerModels[retryModel];
  return (
    <section className="card chat-settings">
      <h2>会話設定</h2>
      <form onSubmit={save}>
        {!settings && !error && <p>設定を読み込み中です。</p>}
        {settings && <>
          <label>
            回答モデル{retiredModel && `（現在は${retiredModel.label}）`}
            <select value={retiredModel ? '' : model} disabled={status !== 'ready'} onChange={e => {
              if (isAnswerModelSetting(e.target.value)) setModel(e.target.value);
              setNotice('');
            }}>
              {retiredModel && <option value="" disabled>変更先のモデルを選択</option>}
              <option value="default" disabled={settings.demoModels?.unavailable.includes('default')}>
                サーバーの既定値（初期値は {answerModels[defaultAnswerModel].label}）{settings.demoModels?.unavailable.includes('default') ? '・設定が必要' : ''}
              </option>
              {modelOptions}
            </select>
          </label>
          <p>保存した設定は、その後に受け付けた質問と回答テストに適用されます。Sol・Astra・TerraはOpenAI、OpusはAnthropic、GeminiはGoogleのAPIキーを使います。</p>
          {settings.demoModels?.live === false && <p>このデモでは模擬回答が表示されます。選んだモデルで回答を試すには、pnpm run demo:live でデモを起動してください。</p>}
          <label>
            検証失敗時の再試行モデル{retiredRetryModel && `（現在は${retiredRetryModel.label}）`}
            <select value={retiredRetryModel ? '' : retryModel} disabled={status !== 'ready'} onChange={e => {
              if (isRetryModelSetting(e.target.value)) setRetryModel(e.target.value);
              setNotice('');
            }}>
              {retiredRetryModel && <option value="" disabled>変更先のモデルを選択</option>}
              <option value="none">再試行しない</option>
              {modelOptions}
            </select>
          </label>
          <p>回答モデルと別のモデルを選ぶと、必要に応じて、そのモデルで質問ごとに1回まで再試行します。対象は、出力の上限で回答が途切れた場合、Excelの引用箇所や調査計画を検証できなかった場合、調査後も根拠が見つからない項目が残った場合です。</p>
          <p className="form-warning"><strong>再試行時の注意</strong>　再試行に使うモデルの事業者にも、質問・会話履歴・公開資料を送ります。追加のAPI利用料がかかります。</p>
          <label>
            1つの質問にかける時間の上限（秒）
            <input type="number" required min="10" max="300" step="1" value={timeout} disabled={status !== 'ready'}
              onChange={e => { setTimeoutSeconds(e.target.value); setNotice(''); }} />
          </label>
          <p>10〜300秒で指定できます。質問の受付から数え、待ち時間やExcelの分析、Web検索も含みます。上限に達すると、その質問への回答処理を終了します。</p>
          <p>次の2つの設定は、保存後に始まる会話に適用されます。</p>
          <label>
            無操作で会話が終了するまで（分）
            <input type="number" required min={changedIdle ? 1 : undefined} step={changedIdle ? 1 : 'any'}
              max={changedIdle ? 2147483647 : undefined} value={idle} disabled={status !== 'ready'}
              onChange={e => { setIdle(e.target.value); setNotice(''); }} />
          </label>
          <label>
            通常の会話を終了してから削除するまで（分）
            <input type="number" required min="0" step="1" max="2147483647" value={retention} disabled={status !== 'ready'}
              onChange={e => { setRetention(e.target.value); setNotice(''); }} />
          </label>
          <p>引き継ぎのない会話は、終了すると閲覧できなくなります。指定した時間が過ぎた後の定期処理で、質問・回答・出典を削除します。0分を指定すると、終了後最初の定期処理で削除します。</p>
        </>}
        <button className="settings-submit" type="submit" disabled={status !== 'ready' || !hasChanges}>
          {status === 'saving' ? '保存中…' : '会話設定を保存'}
        </button>
        {error && <p role="alert">{error}</p>}
        {notice && <p role="status">{notice}</p>}
      </form>
    </section>
  );
}
