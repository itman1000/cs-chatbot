import type { ChatCall, ChatData } from './conversation';

interface Updates {
  snapshot: (data: ChatData) => void;
  conceal: () => void;
  ended: (message: string) => void;
  notice: (message: string) => void;
}

// One watcher per conversation. Reads and activity notifications share the
// confirmed server deadline, but only real input or reopening can extend it.
export function watchConversation(path: string, call: ChatCall, updates: Updates) {
  let visible = false, stopped = false, readVersion = 0;
  let deadline = 0, lastActivitySent = -Infinity;
  let latestEdit = 0;
  const editInterval = 5000;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let queuedEdit: ReturnType<typeof setTimeout> | undefined;

  function stop() {
    stopped = true;
    ++readVersion;
    clearTimeout(poll);
    clearTimeout(expiry);
    clearTimeout(queuedEdit);
  }

  function ended(status?: number) {
    if (status !== 404 && status !== 410 && status !== 401 && status !== 403) return false;
    stop();
    updates.ended(status === 401 || status === 403 ? 'チャットを使うには、もう一度ログインしてください。' : 'チャットが終了しました。');
    return true;
  }

  function scheduleExpiry() {
    clearTimeout(expiry);
    if (!visible || !deadline) return;
    const remaining = deadline - performance.now();
    // Browsers clamp longer timeouts to a signed 32-bit integer.
    if (remaining > 2_147_483_600) expiry = setTimeout(scheduleExpiry, 2_147_483_600);
    else expiry = setTimeout(() => {
      updates.conceal();
      void read();
    }, Math.max(0, remaining) + 50);
  }

  function confirmDeadline(started: number, data: ChatData) {
    if (typeof data.remainingMs !== 'number') return;
    // A read started before an edit can arrive after the edit's response.
    deadline = Math.max(deadline, started + data.remainingMs);
    scheduleExpiry();
  }

  async function read() {
    if (!visible || stopped) return;
    clearTimeout(poll);
    const version = ++readVersion;
    const started = performance.now();
    const reply = await call(path, 'GET');
    if (version !== readVersion || ended(reply.errorStatus)) return;
    if (reply.errorStatus !== undefined) {
      updates.notice('会話の状態を確認しています。');
      poll = setTimeout(read, 4000);
      return;
    }
    confirmDeadline(started, reply.data);
    updates.snapshot(reply.data);
    updates.notice('');
    if (reply.data.turns?.some(turn => turn.status === 'pending' || turn.status === 'working'))
      poll = setTimeout(read, 1200);
    else if (reply.data.handoffs?.some(mail => mail.deliveryState === 'pending' || mail.deliveryState === 'checking'))
      poll = setTimeout(read, 5000);
  }

  async function sendActivity() {
    clearTimeout(queuedEdit);
    queuedEdit = undefined;
    const started = performance.now();
    lastActivitySent = started;
    const reply = await call(path + '/activity', 'POST');
    if (stopped || ended(reply.errorStatus)) return;
    if (reply.errorStatus === undefined) {
      confirmDeadline(started, reply.data);
      if (started === lastActivitySent && visible) updates.notice('');
    } else if (started === lastActivitySent && visible) updates.notice('操作を記録できませんでした。通信環境を確認してください。');
  }

  function flushEdit() {
    clearTimeout(queuedEdit);
    queuedEdit = undefined;
    // A suspended tab can run a timer minutes late without any new input.
    if (Date.now() - latestEdit < editInterval * 2) void sendActivity();
  }

  return {
    refresh: read,
    stop,
    edit() {
      if (!visible || stopped) return;
      latestEdit = Date.now();
      if (queuedEdit !== undefined) return;
      const wait = lastActivitySent + editInterval - performance.now();
      if (wait <= 0) void sendActivity();
      else queuedEdit = setTimeout(flushEdit, wait);
    },
    display(next: boolean, reopened: boolean) {
      if (stopped || next === visible) return;
      if (!next && queuedEdit !== undefined) flushEdit(); // Flush only a real, unsent edit.
      visible = next;
      ++readVersion;
      clearTimeout(poll);
      clearTimeout(expiry);
      updates.conceal();
      if (visible) {
        deadline = 0; // Recalibrate after suspension using the fresh server response.
        if (reopened) void sendActivity();
        void read();
      }
    },
  };
}
