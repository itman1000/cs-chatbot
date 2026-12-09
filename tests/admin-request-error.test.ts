import assert from 'node:assert/strict';
import { test } from 'node:test';
import { adminRequestError } from '../app/admin/request-error.ts';

test('優先参照先の404は、旧デモの案内と選択中のボットを管理できない場合を区別する', () => {
  const base = '/admin/bots/123/reference-sites';
  for (const path of [base, base + '/456/remove']) {
    assert.match(adminRequestError(404, 'not_found', path, true), /新しく起動したデモ/);
    assert.match(adminRequestError(404, 'not_found', path, false), /優先参照先/);
    assert.doesNotMatch(adminRequestError(404, 'not_found', path, false), /デモ|資料/);
    for (const demo of [true, false]) {
      const message = adminRequestError(404, 'reference_bot_unavailable', path, demo);
      assert.match(message, /管理するボット/);
      assert.doesNotMatch(message, /デモ|資料/);
      assert.match(adminRequestError(400, 'invalid_reference_url', path, demo), /URLを入力/);
    }
  }
});

test('旧デモで取り込みAPIが見つからない場合の案内と、個別資料・権限のエラーを区別する', () => {
  const path = '/admin/bots/123/imports';
  const message = adminRequestError(404, 'not_found', path, true);
  assert.match(message, /起動し直し/);
  assert.doesNotMatch(message, /所属/);
  assert.doesNotMatch(adminRequestError(404, 'not_found', path, false), /デモ/);
  assert.doesNotMatch(adminRequestError(404, 'not_found', path + '/456', true), /デモ/);
  assert.match(adminRequestError(404, 'original_not_found', path + '/456/ingest', true), /原本/);
  assert.match(adminRequestError(403, 'forbidden', path, true), /所属/);
  assert.match(adminRequestError(403, 'invalid_origin', path, true), /オリジン/);
  assert.match(adminRequestError(404, 'not_found', '/admin/bots/123/installations', true), /再起動/);
});
