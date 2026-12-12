import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractSections } from '../workers/ingest/ingest.ts';
import { originals } from '../supabase/functions/_shared/originals.ts';
const utf8 = (s: string) => new TextEncoder().encode(s);
test('Markdownの見出し階層とコードブロック、および長いテキストファイルの文字境界を保持', async () => {
  const md =
    '\uFEFF青波便\r\n=====\r\n\r\n## **受付**\n受付案内\n\n~~~txt\n# コードの中\n~~~\n\n### 休日\n翌営業日です。';
  const [first, second] = await extractSections(utf8(md), 'test.MD');
  assert.equal(first.location, '青波便 › 受付');
  assert.match(first.text, /# コードの中/);
  assert.deepEqual(second, { location: '青波便 › 受付 › 休日', text: '翌営業日です。' });
  const source = '😀'.repeat(4001);
  const chunks = await extractSections(utf8(source), 'test.txt');
  assert.equal(chunks.length, 2);
  assert.equal(chunks.map((c) => c.text).join(''), source);
  assert.ok(chunks.every((c) => c.location === '本文' && c.locationEn === 'Body' && Array.from(c.text).length <= 4000));
  await assert.rejects(() => extractSections(utf8('## 見出しだけ'), 'test.md'), /empty_text/);
  await assert.rejects(() => extractSections(new Uint8Array([0xff]), 'a.txt'), /invalid_utf8/);
  await assert.rejects(() => extractSections(utf8('x\u0000y'), 'a.txt'), /binary_file/);
});
test('B12: .txt・.mdは256 KiBのUTF-8原本を最後まで取り込み、1バイト超過は拒否する', async () => {
  const body = '案内'.repeat(43690) + '。A';
  assert.equal(utf8(body).length, 256 * 1024);
  for (const filename of ['案内.txt', '案内.md']) {
    const sections = await extractSections(utf8(body), filename);
    assert.equal(sections.map(section => section.text).join(''), body);
    await assert.rejects(extractSections(utf8(body + 'A'), filename), /file_too_large/);
  }
});
test('テキストファイルの見出しを出典にし、本文のない手順とコード例も残す', async () => {
  const input = '概要\r\n\r\n# 起動\r\n## 電源を入れる\r\n## 画面を確認\r\n~~~txt\r\n# 表示例\r\n~~~\r\n## 完了';
  assert.deepEqual(await extractSections(utf8(input), '手順.TXT'), [
    { location: '本文', locationEn: 'Body', text: '概要' },
    { location: '起動 › 電源を入れる', text: '## 電源を入れる' },
    { location: '起動 › 画面を確認', text: '~~~txt\n# 表示例\n~~~' },
    { location: '起動 › 完了', text: '## 完了' },
  ]);
});
test('Storageでは原本のURLだけを署名し、読み取りにはサーバー側の資格情報を使う', async (t) => {
  const base = 'https://db.example/storage/v1',
    key = 'bot/job/original',
    calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(url);
    assert.equal(init.redirect, 'manual');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-secret');
    if (init.method === 'DELETE') {
      assert.equal(url, base + '/object/cs-text-originals');
      assert.deepEqual(JSON.parse(String(init.body)), { prefixes: [key] });
      return Response.json([]);
    }
    if (url.includes('/upload/sign/'))
      return Response.json({ url: '/object/upload/sign/file?token=write' });
    if (url.includes('/object/sign/'))
      return Response.json({ signedURL: '/object/sign/file?token=read' });
    if (url.includes('/info/')) return Response.json({ metadata: { size: 4 } });
    return new Response('test');
  });
  const storage = originals({
    SUPABASE_URL: 'https://db.example',
    SUPABASE_SERVICE_ROLE_KEY: 'test-secret',
  });
  assert.equal(await storage.uploadUrl(key), base + '/object/upload/sign/file?token=write');
  assert.match(await storage.downloadUrl(key, '案内.md'), /token=read&download=/);
  assert.equal(await storage.size(key), 4);
  assert.equal(new TextDecoder().decode(await storage.read(key)), 'test');
  assert.equal(calls.at(-1), base + '/object/cs-text-originals/' + key);
  await storage.remove([key]);
  assert.equal(calls.at(-1), base + '/object/cs-text-originals');
});
