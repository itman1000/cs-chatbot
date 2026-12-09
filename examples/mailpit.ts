import type { SendMail } from '../workers/mail/deliver.ts';

// Only used by the local demo and integration test. No external relay is configured.
export function mailpit(origin: string): SendMail {
  const url = new URL(origin);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || url.origin !== origin)
    throw new Error('MAILPIT_URL にはローカルのオリジンを指定してください。');
  return async (job, payload, signal, firstSend) => {
    const messageId = job + '@cs-chatbot.test';
    if (!firstSend) {
      const search = new URL('/api/v1/search', url);
      search.searchParams.set('query', 'message-id:' + messageId);
      const response = await fetch(search, { signal, redirect: 'error' });
      if (response.ok) {
        const data = await response.json() as { messages: { ID: string; MessageID: string }[] };
        const found = data.messages.find(m => m.MessageID === messageId);
        if (found) return { state: 'sent', id: found.ID };
      }
      return { state: 'checking', reason: 'response_unknown' };
    }
    const mail = JSON.parse(payload) as { from: string; to: string[]; reply_to: string; subject: string; text: string };
    try {
      const response = await fetch(new URL('/api/v1/send', url), {
        method: 'POST', signal, redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          From: { Email: mail.from }, To: mail.to.map(Email => ({ Email })), ReplyTo: [{ Email: mail.reply_to }],
          Subject: mail.subject, Text: mail.text, Headers: { 'Message-ID': '<' + messageId + '>' },
        }),
      });
      if (response.ok) {
        const data = await response.json();
        if (typeof data.ID === 'string' && data.ID) return { state: 'sent', id: data.ID };
      }
    } catch (error) {
      if ((error as { cause?: { code?: string } })?.cause?.code === 'ECONNREFUSED')
        return { state: 'failed', reason: 'mailpit_offline' };
    }
    return { state: 'checking', reason: 'response_unknown' };
  };
}
