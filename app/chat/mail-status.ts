import type { Language } from '../../supabase/functions/_shared/language';
import { translate } from '../messages';

export type MailState = 'pending' | 'checking' | 'sent' | 'failed';

const labels: Record<MailState, string> = {
  pending: '送信待ち',
  checking: '送信結果を確認中',
  sent: '配信サービスで受付済み',
  failed: '送信失敗',
};

export function mailStatus(state: MailState, simulated: boolean, language: Language = 'ja') {
  return translate(language, labels[state]) + (simulated ? translate(language, '（テスト配信）') : '');
}
