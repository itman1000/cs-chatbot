import { test } from 'node:test';
import assert from 'node:assert/strict';
import { watchConversation } from '../app/chat/watch-conversation.ts';
import type { ChatData } from '../app/chat/conversation';

const path = '/chat/conversations/demo';
const quiet = { snapshot() {}, conceal() {}, ended() {}, notice() {} };
const settle = () => new Promise<void>(resolve => queueMicrotask(resolve));

test('編集中の操作だけをまとめ、古い照会結果でも更新済みの期限を短縮しない', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  t.mock.method(performance, 'now', Date.now);
  const calls: string[] = [];
  let firstRead!: (value: { data: ChatData }) => void;
  const watch = watchConversation(path, (url, method, body) => {
    calls.push(method + ' ' + url);
    assert.equal(body, undefined);
    if (calls.length === 1) return new Promise(resolve => { firstRead = resolve; });
    return Promise.resolve({ data: { remainingMs: 600000 } });
  }, quiet);
  t.after(watch.stop);
  watch.display(true, false);
  watch.edit();
  for (let i = 0; i < 12; i++) watch.edit();
  await settle();
  firstRead({ data: { remainingMs: 100 } });
  await settle();
  t.mock.timers.tick(4900);
  assert.deepEqual(calls, ['GET ' + path, 'POST ' + path + '/activity']);
  t.mock.timers.tick(100);
  await settle();
  assert.equal(calls.length, 3);
  t.mock.timers.tick(300000);
  assert.equal(calls.length, 3);
  watch.display(false, false);
  t.mock.timers.tick(600000);
  watch.edit();
  assert.equal(calls.length, 3);
  watch.display(true, true);
  assert.deepEqual(calls.slice(3), ['POST ' + path + '/activity', 'GET ' + path]);
});

test('表示中の未確定の回答・通知だけを照会し、確定失敗・折りたたみ・終了では止める', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  t.mock.method(performance, 'now', Date.now);
  let reads = 0, touches = 0, finished = 0, expired = false;
  let data: ChatData = {};
  const watch = watchConversation(path, async (_, method) => {
    if (method === 'GET') reads++; else touches++;
    return expired ? { data: {}, errorStatus: 410 } : { data: { ...data, remainingMs: 600000 } };
  }, { ...quiet, ended() { finished++; } });
  t.after(watch.stop);
  const receipt = (deliveryState: 'pending' | 'checking' | 'sent' | 'failed') =>
    ({ handoffId: 'a', status: 'accepted' as const, acceptedAt: '', deliveryState, simulated: false });
  data = { handoffs: [receipt('failed'), receipt('pending')] };
  watch.display(true, false);
  await settle();
  data.handoffs = [receipt('failed'), receipt('checking')];
  t.mock.timers.tick(5000);
  await settle();
  data.handoffs = [receipt('failed'), receipt('sent')];
  t.mock.timers.tick(5000);
  await settle();
  t.mock.timers.tick(60000);
  assert.equal(reads, 3);
  data.turns = [{ jobId: 'job', question: '', answer: null, status: 'working' }];
  await watch.refresh();
  t.mock.timers.tick(1200);
  await settle();
  assert.equal(reads, 5);
  watch.display(false, false);
  t.mock.timers.tick(600000);
  assert.equal(reads, 5);
  watch.display(true, false); // returning to a browser tab, without reopening the widget
  await settle();
  assert.equal(reads, 6);
  assert.equal(touches, 0);
  watch.display(false, false);
  expired = true;
  watch.display(true, true);
  await settle();
  assert.equal(finished, 1);
  assert.equal(touches, 1);
  t.mock.timers.tick(900000);
  assert.equal(reads, 7);
});

test('端末のスリープ後に遅れて動いた入力タイマーは追加の操作にならない', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  t.mock.method(performance, 'now', Date.now);
  let touches = 0;
  const watch = watchConversation(path, async (_, method) => {
    if (method === 'POST') touches++;
    return { data: { remainingMs: 600000 } };
  }, quiet);
  t.after(watch.stop);
  watch.display(true, false);
  watch.edit();
  watch.edit();
  await settle();
  t.mock.timers.setTime(120000);
  t.mock.timers.tick(1);
  assert.equal(touches, 1);
  watch.edit();
  assert.equal(touches, 2);
});
