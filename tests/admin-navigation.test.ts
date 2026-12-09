import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adminHref, adminLoginPath, readAdminRoute } from '../app/admin/navigation.ts';

const bot = '10101010-0000-0000-0000-000000000001';
const id = '20202020-0000-0000-0000-000000000002';

test('資料・問い合わせ・通知メールの個別URLは再ログイン後も同じ対象を開く', () => {
  for (const [view, key] of [
    ['documents', 'document'], ['conversations', 'conversation'], ['handoffs', 'handoff'],
  ] as const) {
    const search = '?bot=' + bot + '&' + key + '=' + id;
    assert.equal(adminHref(bot, view, id), '/admin/' + search);
    assert.equal(adminLoginPath(search + '&tracking=omit'), '/admin/' + search);
    assert.deepEqual(readAdminRoute(new URLSearchParams(search)), { bot, view, id, home: false, valid: true });
    const list = adminHref(bot, view);
    assert.equal(adminLoginPath(list.split('?')[1]), list);
    assert.equal(readAdminRoute(new URLSearchParams(list.split('?')[1])).id, '');
  }
  assert.equal(adminLoginPath(''), '/admin/');
  const importHref = adminHref(bot, 'imports', id);
  assert.equal(adminLoginPath(importHref.split('?')[1]), importHref);
});

test('ボット・項目が欠けたリンクや複数の対象を示すリンクでは既定のボットに移動しない', () => {
  for (const query of [
    'document=' + id, 'bot=&conversation=' + id, 'bot=invalid', 'bot=' + bot + '&handoff=',
    'bot=' + bot + '&document=../other', 'bot=' + bot + '&document=' + id + '&conversation=' + id,
    'bot=' + bot + '&bot=' + id, 'bot=' + bot + '&handoff=' + id + '&handoff=' + bot,
    'bot=' + bot + '&view=unrecognized', 'bot=' + bot + '&view=documents&view=handoffs',
    'bot=' + bot + '&conversation=' + id + '&view=documents',
  ]) {
    const route = readAdminRoute(new URLSearchParams(query));
    assert.equal(route.home, false, query);
    assert.equal(route.valid, false, query);
    const afterLogin = readAdminRoute(new URLSearchParams(adminLoginPath(query).split('?')[1]));
    assert.equal(afterLogin.valid, false);
    assert.equal(afterLogin.home, false);
  }
});
