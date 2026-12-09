export type MailState = 'pending' | 'checking' | 'sent' | 'failed';

const labels: Record<MailState, string> = {
  pending: '送信待ち',
  checking: '送信結果を確認中',
  sent: '配信サービスで受付済み',
  failed: '送信失敗',
};

export function mailStatus(state: MailState, simulated: boolean) {
  return labels[state] + (simulated ? '（テスト配信）' : '');
}
