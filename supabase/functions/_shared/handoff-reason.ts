// The active chat renders the invitation beside the form using its current availability.
// Some model replies already contain an invitation or a promise to send.
export function handoffReason(text: string) {
  const invitation = /[^。！？!?\n]*担当者[へに](?:引き継ぎ(?:ます|ました)|(?:ご?相談|ご確認|お問い合わせ)(?:して)?ください)(?:[。！!]|$)/gu;
  const reason = text.replace(invitation, sentence => {
    const cause = /^(.*(?:ため|必要があります))、担当者/u.exec(sentence);
    return cause ? cause[1] + (cause[1].endsWith('ため') ? 'です。' : '。') : '';
  }).trim();
  return reason || 'この内容は個別の確認が必要です。';
}
