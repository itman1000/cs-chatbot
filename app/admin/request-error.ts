export class AdminRequestFailure extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const messages: Record<string, string> = {
  invalid_mail_review: '配信サービスで確認した結果を選び、確認に使った記録を300文字以内で入力してください。',
  mail_review_unavailable: 'この送信の照合結果は、現在記録できません。最新の配信履歴を確認してください。',
  mail_retry_unavailable: '配信状況が変わりました。最新の配信履歴を確認してください。',
  invalid_answer_timeout: '回答にかける時間の上限は、10〜300秒の範囲で整数を入力してください。',
  invalid_answer_model: '一覧から回答モデルを選んでください。',
  invalid_language: '一覧から対応する言語を選んでください。',
  invalid_retry_model: '一覧から再試行モデルを選ぶか、「再試行しない」を選んでください。',
  invalid_chat_settings: '会話が終了するまでの無操作時間は1分以上、終了してから削除するまでは0分以上です。どちらも分単位の整数で入力してください。',
  handoff_settings_conflict: '受付設定が先に更新されたため、変更を保存できませんでした。「引き継ぎ依頼」を開き直して、最新の設定を確認してください。',
  invalid_handoff_settings: '通知先のメールアドレスと、依頼を保存する日数を確認してください。',
  invalid_email: 'メールアドレスの形式を確認してください。',
  chat_settings_conflict: '会話設定が先に更新されたため、変更を保存できませんでした。「会話設定」を開き直して、最新の設定を確認してください。',
  invalid_conversation_filter: '検索語は120文字以内で入力し、回答状況を選んでください。',
  reference_bot_unavailable: '選択中のボットの優先参照先を管理できません。管理画面を開き直して、「管理するボット」を確認してください。',
  too_many_sections: '本文を分割した後の節の数が、上限の512を超えています。複数の資料に分けて登録してください。',
  heading_too_long: '見出しを階層順につないだときの文字数が上限を超えています。各見出しを短くしてください。',
  invalid_document_text: '本文を確認してください。空欄や表示できない文字を含む本文は登録できません。',
  document_text_too_large: '本文はUTF-8で256 KiBまでです。内容を複数の資料に分けてください。',
  invalid_reference_url: 'http:// または https:// で始まるURLを入力してください。ユーザー名やパスワードを含まず、変換後に2,048文字以内のURLを登録できます。',
  invalid_origin: '管理画面のURLを確認し、設定したオリジンのURLを開いてください。',
  invalid_installation_origin:
    '設置先のオリジンを入力してください（例は https://app.example.com）。ページのパスやクエリは含めません。ローカル開発ではHTTPも使えます。',
  installation_conflict: '設置先の設定が変わりました。一覧を開き直して、最新の状態を確認してください。',
  source_document_missing: '元資料は削除済みです。',
  original_not_found: '原本が見つかりませんでした。ファイルがアップロードされているか確認してください。',
  import_deleted: '取り込みが取り下げられたか、資料が削除されました。登録し直すには、原本をもう一度選んでください。',
  import_already_published: 'このファイルはすでに公開されています。',
  size_mismatch: 'アップロードしたファイルのサイズが、登録時のサイズと一致しません。',
  invalid_file: 'ファイルの形式、サイズ、資料名を確認してください。',
  import_not_ready: '取り込みが終わってから公開してください。',
  version_conflict: '資料が先に更新されました。編集中の内容を控えてから、資料を開き直してください。',
};

export function settingsLoadError(error: unknown, label: string) {
  if (error instanceof AdminRequestFailure && error.status < 500) return error.message;
  return label + 'を読み込めませんでした。ページを再読み込みしてください。';
}

export function adminRequestError(status: number, code: string, path: string, localDemo: boolean) {
  if (Object.hasOwn(messages, code)) return messages[code];
  if (status === 413 && path.endsWith('/documents/direct')) return messages.document_text_too_large;
  if (path.includes('/test-chat/')) {
    if (status === 429) return '質問が集中しています。少し待ってもう一度お試しください。';
    if (status === 404 && localDemo && path.endsWith('/conversations'))
      return '回答テストを開始できませんでした。デモを更新した場合は、新しく起動したデモの管理画面にログインしてください。';
  }
  if (status === 404) {
    if (/^\/admin\/bots\/[^/]+\/reference-sites(?:\/[^/]+\/remove)?$/.test(path)) {
      return localDemo
        ? '優先参照先を開けませんでした。デモを更新した場合は、新しく起動したデモの管理画面にログインしてください。'
        : '優先参照先を開けませんでした。選んだボットとサーバーの設定を確認してください。';
    }
    if (/^\/admin\/bots\/[^/]+\/documents\/[^/?]+\?view=summary$/.test(path))
      return 'この資料は削除されたか、閲覧する権限がありません。';
    if (path.includes('/handoffs/')) return 'この依頼は保存期限が過ぎたか、閲覧する権限がありません。';
    if (localDemo && path.endsWith('/chat-settings'))
      return '会話設定を開けません。デモを更新した場合は、新しく起動したデモの管理画面を開いてください。';
    if (/^\/admin\/bots\/[^/]+\/conversations\/[0-9a-f-]{36}$/i.test(path))
      return 'この問い合わせは終了したか、閲覧する権限がありません。';
    if (localDemo && /^\/admin\/bots\/[^/]+\/conversations(?:\/search)?(?:\?|$)/.test(path))
      return '問い合わせ一覧を開けません。デモを更新した場合は、新しく起動したデモの管理画面を開いてください。';
    if (localDemo && /^\/admin\/bots\/[^/]+\/installations$/.test(path))
      return '設置先設定を開けませんでした。デモを更新した場合は、再起動してから管理画面にログインし直してください。現在の資料や会話を残したい場合は、別のポートで新しいデモを起動してください。';
    if (localDemo && /^\/admin\/bots\/[^/]+\/imports$/.test(path)) {
      return 'ファイル取り込みを開けませんでした。デモを更新した場合は、同じコマンドで起動し直して、管理画面にログインしてください。デモを終了すると、追加した資料と会話が消えます。';
    }
    return '指定したボットまたは資料が見つかりません。一覧を再読み込みしてください。';
  }
  if (status === 403) return 'この操作を行う権限がありません。対象のボットに管理者として所属しているか確認してください。';
  if (status === 409) return messages.version_conflict;
  return '通信に失敗しました。もう一度お試しください。';
}
